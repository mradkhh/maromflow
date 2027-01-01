/**
 * The tickets of a spec, as GitHub has them: its sub-issues, and what blocks each. Whatever cannot
 * be built as it stands is a problem for the owner, never a guess.
 */
import type { GitHubClient } from "../outbox/github.ts";

export interface SubIssue {
  /** The database id, which the endpoints that link issues take. */
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  repository_url: string;
  sub_issues_summary?: { total: number };
  issue_dependencies_summary?: { blocked_by: number };
}

export interface Tickets {
  /** The sub-issues of this repository, open and closed, in the order GitHub has them. */
  all: SubIssue[];
  /** The open ones that are not built, in the order to build them. */
  order: SubIssue[];
}

export const subIssues = (github: GitHubClient, spec: number) =>
  github.list<SubIssue>(`${github.repoPath}/issues/${spec}/sub_issues?per_page=100`);

const isHere = (github: GitHubClient, issue: SubIssue) =>
  issue.repository_url.toLowerCase().endsWith(github.repoPath.toLowerCase());

/** `repo#12` for an issue of another repository, `#12` for one of this. */
const nameOf = (github: GitHubClient, issue: SubIssue) =>
  isHere(github, issue)
    ? `#${issue.number}`
    : `${issue.repository_url.split("/").slice(-2).join("/")}#${issue.number}`;

/**
 * Reads the tickets of `spec` and puts those that are to be built in order: a ticket comes after
 * the tickets that block it, and otherwise the order of the sub-issues holds. `built` are the
 * tickets that are on the Job's branch already.
 */
export async function readTickets(
  github: GitHubClient,
  spec: number,
  built: number[],
): Promise<Tickets | { problem: string }> {
  const listed = await subIssues(github, spec);
  const name = (issue: SubIssue) => nameOf(github, issue);
  const foreign = listed.find((issue) => issue.state === "open" && !isHere(github, issue));
  if (foreign) {
    return { problem: `The ticket ${name(foreign)} is in another repository, and is not built.` };
  }
  const all = listed.filter((issue) => isHere(github, issue));
  const left = all.filter((issue) => issue.state === "open" && !built.includes(issue.number));
  const nested = left.find((issue) => (issue.sub_issues_summary?.total ?? 0) > 0);
  if (nested) {
    const why = `The ticket ${name(nested)} has sub-issues of its own, which are not built.`;
    return { problem: why };
  }
  const waiting = new Set(left.map(({ id }) => id));
  /** By a ticket's id: the ids of the tickets still to be built that block it. */
  const blockers = new Map<number, number[]>();
  for (const ticket of left) {
    // Only an open blocker counts; without one there is nothing to ask for.
    const open =
      ticket.issue_dependencies_summary?.blocked_by === 0
        ? []
        : await github.list<SubIssue>(
            `${github.repoPath}/issues/${ticket.number}/dependencies/blocked_by?per_page=100`,
          );
    const within: number[] = [];
    for (const blocker of open) {
      // What is built is on the branch, whether or not it is still a ticket of the spec.
      const done = isHere(github, blocker) && built.includes(blocker.number);
      if (blocker.state === "closed" || done) continue;
      if (!waiting.has(blocker.id)) {
        const why =
          `The ticket ${name(ticket)} is blocked by ${name(blocker)}, which is open and is no ` +
          "ticket of this spec.";
        return { problem: why };
      }
      within.push(blocker.id);
    }
    blockers.set(ticket.id, within);
  }
  const order: SubIssue[] = [];
  const placed = new Set<number>();
  while (order.length < left.length) {
    const next = left.find(
      (issue) => !placed.has(issue.id) && blockers.get(issue.id)?.every((id) => placed.has(id)),
    );
    if (!next) {
      const stuck = left.filter((issue) => !placed.has(issue.id)).map(name);
      return { problem: `The tickets ${stuck.join(", ")} block each other in a circle.` };
    }
    order.push(next);
    placed.add(next.id);
  }
  return { all, order };
}

export const numbered = (numbers: number[]) => numbers.map((number) => `#${number}`).join(", ");
