/** Review threads as GitHub's GraphQL has them, and who may be listened to in them. */
import { type GitHubClient, GitHubError } from "./github.ts";

export interface ApiAuthor {
  login: string;
  /** "User" or "Bot"; GraphQL calls it `__typename`. */
  type: string;
}

export interface ThreadComment {
  id: number;
  body: string;
  author: ApiAuthor | undefined;
  /** Someone else than the author changed it last, so its words may not be the author's. */
  changed: boolean;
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
  /** How many there are in all. */
  total: number;
}

export const isOwner = (author: ApiAuthor | undefined, owner: string) =>
  author?.type === "User" && author.login.toLowerCase() === owner.toLowerCase();

/** How long an answer about a user's permission is believed. */
const PERMISSION_MS = 10 * 60_000;

const permissions = new WeakMap<GitHubClient, Map<string, { may: boolean; until: number }>>();

/**
 * Whether the author may write to the repository. Only their permission says it: the association
 * of a comment can show a private member of an organisation as a mere contributor, and a
 * collaborator may only read.
 */
export async function canWrite(
  github: GitHubClient,
  author: ApiAuthor | undefined,
): Promise<boolean> {
  if (author?.type !== "User") return false;
  const known = permissions.get(github) ?? new Map<string, { may: boolean; until: number }>();
  permissions.set(github, known);
  const found = known.get(author.login);
  if (found && found.until > Date.now()) return found.may;
  const path = `${github.repoPath}/collaborators/${encodeURIComponent(author.login)}/permission`;
  let may = false;
  try {
    const { permission } = await github.poll<{ permission: string }>(path);
    may = permission === "admin" || permission === "write";
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 404)) throw error;
  }
  known.set(author.login, { may, until: Date.now() + PERMISSION_MS });
  return may;
}

/** Of the comments and reviews with these node ids, those that someone else changed last. */
export async function changedByOthers(github: GitHubClient, ids: string[]): Promise<Set<number>> {
  const changed = new Set<number>();
  for (let start = 0; start < ids.length; start += 100) {
    const found = await github.graphql<{ nodes: (Edited | null)[] }>(EDITORS, {
      ids: ids.slice(start, start + 100),
    });
    for (const node of found.nodes) {
      if (node && isChanged(node)) changed.add(node.databaseId);
    }
  }
  return changed;
}

type Author = { __typename: string; login: string } | null;
type Edited = { databaseId: number; author: Author; editor: { login: string } | null };

const isChanged = ({ author, editor }: Pick<Edited, "author" | "editor">) =>
  editor !== null && editor.login !== author?.login;

const EDITORS = `query Editors($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on IssueComment { databaseId author { __typename login } editor { login } }
    ... on PullRequestReview { databaseId author { __typename login } editor { login } }
  }
}`;

const THREADS = `query Threads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved path line
          root: comments(first: 1) { nodes { databaseId author { __typename login } } }
          comments(last: 100) {
            totalCount
            nodes { databaseId body author { __typename login } editor { login } }
          }
        }
      }
    }
  }
}`;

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
            totalCount: number;
            nodes: (Edited & { body: string })[];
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
        total: node.comments.totalCount,
        comments: node.comments.nodes.map((comment) => ({
          id: comment.databaseId,
          body: comment.body,
          author: authorOf(comment.author),
          changed: isChanged(comment),
        })),
      });
    }
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after !== null);
  return threads;
}
