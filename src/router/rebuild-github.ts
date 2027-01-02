/** What the App left on GitHub of a Job: its reports, its pull request and its answers. */
import { type GitHubClient, GitHubError } from "../outbox/github.ts";
import { type Marker, readMarker } from "../outbox/marker.ts";
import { isOwner, readThreads } from "../outbox/threads.ts";
import type { Policy } from "../settings/policy.ts";
import { STAGES } from "./stages.ts";
import type { StageName } from "./state.ts";

type Reading = { github: GitHubClient; policy: Policy };

type Comment = { id: number; node_id: string; body?: string; user: { login: string } | null };

export type Pull = {
  number: number;
  html_url: string;
  state: "open" | "closed";
  draft: boolean;
  body: string | null;
  head: { sha: string; ref: string };
  user: { login: string } | null;
};

/** A comment or description that this App marked as this Job's. */
export type Written = Marker & { body: string; comment?: Comment };

const marked = (bot: string, job: number, author: string | undefined, body?: string | null) => {
  const marker = author === bot ? readMarker(body) : undefined;
  return marker?.job === String(job) ? marker : undefined;
};

/** The report of a Stage after its header, which only maromflow writes there. */
export const after = (body: string, head: string) => {
  const text = body.replaceAll("\u200B", "").replace(/^<!--.*?-->\n\n/, "");
  return text.startsWith(head) ? text.slice(head.length).trimStart() : undefined;
};

/** What the report says, when it is the one of the Stage that got through. */
export const done = (report: Written, stage: StageName) =>
  report.stage === stage
    ? after(report.body, `**maromflow** ${STAGES[stage].title}: done`)
    : undefined;

/** The Job's branch, of a Prepare report. */
export const branchIn = (report: Written) =>
  done(report, "prepare")?.match(/^Branch `([^`]+)`/)?.[1];

/** The tickets that these Build reports say are built. */
export function builtIn(reports: Written[]): number[] {
  const said = reports.flatMap(
    (report) => done(report, "build")?.match(/^Ticket #\d+ is built\. Built: ([#\d, ]+)\./)?.[1],
  );
  return [...new Set(said.flatMap((list) => list?.match(/\d+/g) ?? []).map(Number))];
}

export async function writtenOn(
  github: GitHubClient,
  issue: number,
  path: string,
): Promise<Written[]> {
  const bot = await github.botLogin();
  const comments = await github.list<Comment>(`${github.repoPath}${path}?per_page=100`);
  return comments.flatMap((comment) => {
    const marker = marked(bot, issue, comment.user?.login, comment.body);
    return marker ? [{ ...marker, body: comment.body ?? "", comment }] : [];
  });
}

/**
 * The pull requests of the Job, open ones first: those the App opened from one of `branches` with
 * its marker, and those of the App that a Publish report of `proof` names.
 */
export async function pullsOf(
  { github, policy }: Reading,
  number: number,
  branches: string[],
  proof: Written[],
): Promise<Pull[]> {
  const bot = await github.botLogin();
  const [owner] = policy.repository.split("/");
  const found = new Map<number, Pull>();
  for (const branch of branches) {
    const query = new URLSearchParams({
      state: "all",
      head: `${owner}:${branch}`,
      per_page: "100",
    });
    for (const pull of await github.list<Pull>(`${github.repoPath}/pulls?${query}`)) {
      if (marked(bot, number, pull.user?.login, pull.body)?.kind !== "pr") continue;
      found.set(pull.number, pull);
    }
  }
  const named = proof.flatMap(
    (report) => done(report, "publish")?.match(/\/pull\/(\d+)/)?.[1] ?? [],
  );
  for (const said of new Set(named.map(Number))) {
    if (found.has(said)) continue;
    try {
      const pull = await github.request<Pull>("GET", `${github.repoPath}/pulls/${said}`);
      if (pull.user?.login === bot) found.set(said, pull);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
    }
  }
  return [...found.values()].sort(
    (a, b) => Number(b.state === "open") - Number(a.state === "open") || b.number - a.number,
  );
}

/** Whether GitHub says that the pull request was ready for review once. */
export async function wasReady({ github }: Reading, pull: number): Promise<boolean> {
  const events = await github.list<{ event: string }>(
    `${github.repoPath}/issues/${pull}/events?per_page=100`,
  );
  return events.some(({ event }) => event === "ready_for_review" || event === "convert_to_draft");
}

/** Attempt numbers go on above every one a marker has, so that no write meets an old one. */
export function runsOf(written: Written[]): Partial<Record<StageName, number>> {
  const runs: Partial<Record<string, number>> = {};
  for (const { kind, stage, attempt } of written) {
    if (kind === "ticket") continue;
    const base = stage.split(".")[0] as string;
    if (Object.hasOwn(STAGES, base)) runs[base] = Math.max(attempt, runs[base] ?? 0);
  }
  return runs;
}

export interface Answered {
  /** What maromflow has answered on the pull request, which asks for nothing again. */
  handled: Record<string, number>;
  /** The owner's threads that maromflow answered last and did not resolve. */
  resolve: string[];
  /** The files of other such threads, which only a Gate could have had resolved. */
  open: string[];
}

export async function answeredOn(
  { github, policy }: Reading,
  pull: number,
  written: Written[],
): Promise<Answered> {
  const answered: Answered = { handled: {}, resolve: [], open: [] };
  const of = (stage: string) => stage.match(/^watch\.(thread|comment|review)-(\d+)$/);
  for (const { stage } of written) {
    const [, kind, upTo] = of(stage) ?? [];
    if (kind && kind !== "thread") answered.handled[`${kind}:${upTo}`] = Number(upTo);
  }
  if (!written.some(({ stage }) => of(stage)?.[1] === "thread")) return answered;
  const bot = await github.botLogin();
  const [owner = "", name = ""] = policy.repository.split("/");
  for (const thread of await readThreads(github, owner, name, pull)) {
    let last = false;
    for (const { author, body } of thread.comments) {
      const own = author?.type === "Bot" && `${author.login.replace("[bot]", "")}[bot]` === bot;
      const upTo = own ? of(readMarker(body)?.stage ?? "")?.[2] : undefined;
      if (upTo) answered.handled[`thread:${thread.id}`] = Number(upTo);
      last = upTo !== undefined;
    }
    if (!last || thread.resolved) continue;
    if (isOwner(thread.root.author, policy.owner)) answered.resolve.push(thread.id);
    else answered.open.push(thread.path);
  }
  return answered;
}
