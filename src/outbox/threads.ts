/** Review threads as GitHub's GraphQL has them, and who may be listened to in them. */
import type { GitHubClient } from "./github.ts";

export interface ApiAuthor {
  login: string;
  /** "User" or "Bot"; GraphQL calls it `__typename`. */
  type: string;
}

export interface ThreadComment {
  id: number;
  body: string;
  association: string;
  author: ApiAuthor | undefined;
}

export interface Thread {
  id: string;
  path: string;
  line: number | undefined;
  resolved: boolean;
  /** The comment that started it; a reply goes to it. */
  root: { id: number; author: ApiAuthor | undefined };
  /** The last hundred, oldest first. */
  comments: ThreadComment[];
}

/** The associations under which GitHub may have given someone write access. */
const WRITERS = ["OWNER", "MEMBER", "COLLABORATOR"];

export const isOwner = (author: ApiAuthor | undefined, owner: string) =>
  author?.type === "User" && author.login.toLowerCase() === owner.toLowerCase();

/**
 * Whether the comment may be one of someone with write access. Only the permission of the user says
 * whether it is: a member of an organisation or a collaborator may only read.
 */
export const mayWrite = (author: ApiAuthor | undefined, association: string) =>
  author?.type === "User" && WRITERS.includes(association);

const THREADS = `query Threads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved path line
          root: comments(first: 1) { nodes { databaseId author { __typename login } } }
          comments(last: 100) {
            nodes { databaseId body authorAssociation author { __typename login } }
          }
        }
      }
    }
  }
}`;

type Author = { __typename: string; login: string } | null;
type Page = {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: {
          id: string;
          isResolved: boolean;
          path: string;
          line: number | null;
          root: { nodes: { databaseId: number; author: Author }[] };
          comments: {
            nodes: {
              databaseId: number;
              body: string;
              authorAssociation: string;
              author: Author;
            }[];
          };
        }[];
      };
    };
  };
};

const authorOf = (author: Author) =>
  author ? { login: author.login, type: author.__typename } : undefined;

export async function readThreads(
  github: GitHubClient,
  owner: string,
  name: string,
  number: number,
): Promise<Thread[]> {
  const threads: Thread[] = [];
  let after: string | null = null;
  do {
    const page: Page = await github.graphql<Page>(THREADS, { owner, name, number, after });
    const { nodes, pageInfo } = page.repository.pullRequest.reviewThreads;
    for (const node of nodes) {
      const root = node.root.nodes[0];
      threads.push({
        id: node.id,
        path: node.path,
        line: node.line ?? undefined,
        resolved: node.isResolved,
        root: { id: root?.databaseId ?? 0, author: authorOf(root?.author ?? null) },
        comments: node.comments.nodes.map((comment) => ({
          id: comment.databaseId,
          body: comment.body,
          association: comment.authorAssociation,
          author: authorOf(comment.author),
        })),
      });
    }
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after !== null);
  return threads;
}
