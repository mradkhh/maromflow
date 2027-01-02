/**
 * A labelled issue without local state is asked about on GitHub before it counts as new. What the
 * App wrote there, the Job's branch and its pull request say what there was of a Job; it is rebuilt
 * from them, and where they leave a doubt it goes on earlier in the chain, never later.
 */
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { git, gitAsk, gitOk } from "../outbox/git.ts";
import type { GitHubClient } from "../outbox/github.ts";
import { type Marker, readMarker } from "../outbox/marker.ts";
import { changedByOthers, readThreads } from "../outbox/threads.ts";
import type { Policy } from "../settings/policy.ts";
import type { RepoConfig } from "../settings/repo-config.ts";
import { killStagesIn } from "../worker/process-tree.ts";
import { endLeftovers } from "../worker/script.ts";
import type { baseBranches } from "./base.ts";
import type { Issue } from "./brief.ts";
import { openGate, sayWaiting } from "./gate.ts";
import { readLedger } from "./ledger.ts";
import { branchName, newWorktree, publicText, STAGES, worktreeOf } from "./stages.ts";
import type { JobState, StageName } from "./state.ts";
import { numbered, readTickets } from "./tickets.ts";

export interface Rebuilding {
  configDir: string;
  policy: Policy;
  config: RepoConfig;
  github: GitHubClient;
  base: ReturnType<typeof baseBranches>;
  worktrees: <T>(work: () => Promise<T>) => Promise<T>;
  orcaBin: string;
  now: () => number;
  log: (line: string) => void;
}

type Found = Issue & { sub_issues_summary?: { total: number } };

type Comment = { id: number; node_id: string; body?: string; user: { login: string } | null };

type Pull = {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at?: string | null;
  merged?: boolean;
  draft: boolean;
  body: string | null;
  head: { sha: string; ref: string };
  user: { login: string } | null;
};

/** A comment or description that this App marked as this Job's. */
type Written = Marker & { body: string; comment?: Comment };

const marked = (bot: string, job: number, author: string | undefined, body?: string | null) => {
  const marker = author === bot ? readMarker(body) : undefined;
  return marker?.job === String(job) ? marker : undefined;
};

/** The report of a Stage after its header, which only maromflow writes there. */
const after = (body: string, head: string) => {
  const text = body.replaceAll("\u200B", "").replace(/^<!--.*?-->\n\n/, "");
  return text.startsWith(head) ? text.slice(head.length).trimStart() : undefined;
};

const done = (report: Written, stage: StageName) =>
  report.stage === stage
    ? after(report.body, `**maromflow** ${STAGES[stage].title}: done`)
    : undefined;

async function writtenOn(github: GitHubClient, issue: number, path: string): Promise<Written[]> {
  const bot = await github.botLogin();
  const comments = await github.list<Comment>(`${github.repoPath}${path}?per_page=100`);
  return comments.flatMap((comment) => {
    const marker = marked(bot, issue, comment.user?.login, comment.body);
    return marker ? [{ ...marker, body: comment.body ?? "", comment }] : [];
  });
}

const tipOf = async (checkout: string, ref: string) => {
  const found = await git(["-C", checkout, "rev-parse", "--verify", "--quiet", ref]);
  return found.code === 0 ? found.stdout.trim() : undefined;
};

/** The branches of GitHub and of the checkout that are named as this issue's Job names them. */
async function branchesOf({ github, policy }: Rebuilding, number: number) {
  const prefix = `maromflow/${number}`;
  const ours = (name: string) => name === prefix || name.startsWith(`${prefix}-`);
  const refs = await github.list<{ ref: string }>(
    `${github.repoPath}/git/matching-refs/heads/${prefix}`,
  );
  const remote = refs.map(({ ref }) => ref.slice("refs/heads/".length)).filter(ours);
  const format = "--format=%(refname)";
  const patterns = [`refs/heads/${prefix}*`, `refs/maromflow/rebuild/${number}/${prefix}*`];
  const listed = await gitOk(["-C", policy.checkout, "for-each-ref", format, ...patterns]);
  const local = listed
    .split("\n")
    .map((ref) => ref.replace(/^refs\/(heads|maromflow\/rebuild\/\d+)\//, ""))
    .filter(ours);
  return { remote, local };
}

/** The pull requests this App opened for the Job, open ones first. */
async function pullsOf(
  { github, policy }: Rebuilding,
  number: number,
  branches: string[],
  reports: Written[],
): Promise<Pull[]> {
  const bot = await github.botLogin();
  const [owner] = policy.repository.split("/");
  const found = new Map<number, Pull>();
  const take = (pull: Pull) => {
    if (marked(bot, number, pull.user?.login, pull.body)?.kind === "pr") {
      found.set(pull.number, pull);
    }
  };
  for (const branch of branches) {
    const query = new URLSearchParams({
      state: "all",
      head: `${owner}:${branch}`,
      per_page: "100",
    });
    (await github.list<Pull>(`${github.repoPath}/pulls?${query}`)).forEach(take);
  }
  if (found.size === 0) {
    const said = reports.map((report) => done(report, "publish")?.match(/\/pull\/(\d+)/)?.[1]);
    const last = said.findLast((pull) => pull !== undefined);
    if (last) take(await github.request<Pull>("GET", `${github.repoPath}/pulls/${last}`));
  }
  return [...found.values()].sort(
    (a, b) => Number(b.state === "open") - Number(a.state === "open") || b.number - a.number,
  );
}

/** Attempt numbers go on above every one a marker has, so that no write meets an old one. */
function runsOf(written: Written[]): Partial<Record<StageName, number>> {
  const runs: Partial<Record<string, number>> = {};
  for (const { kind, stage, attempt } of written) {
    if (kind === "ticket") continue;
    const base = stage.split(".")[0] as string;
    if (Object.hasOwn(STAGES, base)) runs[base] = Math.max(attempt, runs[base] ?? 0);
  }
  return runs;
}

/** What maromflow has answered on the pull request, which asks for nothing again. */
async function handledOn(
  { github, policy }: Rebuilding,
  pull: number,
  written: Written[],
): Promise<Record<string, number>> {
  const handled: Record<string, number> = {};
  const answered = (stage: string) => stage.match(/^watch\.(thread|comment|review)-(\d+)$/);
  for (const { stage } of written) {
    const [, kind, upTo] = answered(stage) ?? [];
    if (kind && kind !== "thread") handled[`${kind}:${upTo}`] = Number(upTo);
  }
  if (!written.some(({ stage }) => answered(stage)?.[1] === "thread")) return handled;
  const bot = await github.botLogin();
  const [owner = "", name = ""] = policy.repository.split("/");
  for (const thread of await readThreads(github, owner, name, pull)) {
    for (const { author, body } of thread.comments) {
      if (author?.type !== "Bot" || `${author.login.replace("[bot]", "")}[bot]` !== bot) continue;
      const upTo = answered(readMarker(body)?.stage ?? "")?.[2];
      if (upTo) handled[`thread:${thread.id}`] = Number(upTo);
    }
  }
  return handled;
}

/**
 * Makes sure the Job's branch has a worktree, at `tip`. A branch that is there without one is moved
 * aside while Orca makes both, and `tip` is kept under a ref of maromflow's own until it has.
 */
async function worktreeAt(context: Rebuilding, job: JobState, tip: string): Promise<void> {
  const { policy, worktrees } = context;
  const { checkout } = policy;
  await worktrees(async () => {
    if ((await worktreeOf(checkout, job.branch)) !== undefined) return;
    const ref = `refs/heads/${job.branch}`;
    const aside = `refs/maromflow/rebuild/${job.issue}/${job.branch}`;
    await gitOk(["-C", checkout, "update-ref", aside, tip]);
    if ((await tipOf(checkout, ref)) !== undefined) {
      await gitOk(["-C", checkout, "update-ref", "-d", ref, tip]);
    }
    const problem = await newWorktree(context, job, tip);
    if (problem) {
      const why = "why" in problem ? problem.why : "Orca made no worktree";
      throw new Error(`${why} Its commits are kept at ${aside}`);
    }
    await gitOk(["-C", checkout, "update-ref", "-d", aside]);
    job.asked = true;
    const made = await worktreeOf(checkout, job.branch);
    if (made !== undefined) job.worktree = made;
  });
}

/** The Job of an issue that GitHub has traces of; undefined when there are none. */
export async function rebuild(context: Rebuilding, issue: Found): Promise<JobState | undefined> {
  const { configDir, policy, config, github, base, log } = context;
  const { checkout } = policy;
  const { number } = issue;
  const reports = await writtenOn(github, number, `/issues/${number}/comments`);
  const { remote, local } = await branchesOf(context, number);
  const branchIn = (report: Written) => done(report, "prepare")?.match(/^Branch `([^`]+)`/)?.[1];
  const names = new Set([
    ...reports.flatMap((report) => branchIn(report) ?? []),
    ...remote,
    ...local,
    branchName(issue),
  ]);
  const pulls = await pullsOf(context, number, [...names], reports);
  const pull = pulls[0];
  if (reports.length === 0 && !pull && remote.length === 0 && local.length === 0) return undefined;

  // A Worker can still run although the Job's folder is gone.
  const stages = join(realpathSync(configDir), "jobs", String(number), "stages");
  if (existsSync(stages)) await endLeftovers(stages);
  else await killStagesIn(stages);

  // What was edited since is no proof of how far the Job got.
  const edited = await changedByOthers(
    github,
    reports.flatMap(({ comment }) => (comment ? [comment.node_id] : [])),
  );
  const proof = reports.filter(({ comment }) => !edited.has(comment?.id ?? 0));
  const onPull = pull
    ? [
        ...(await writtenOn(github, number, `/issues/${pull.number}/comments`)),
        ...(await writtenOn(github, number, `/pulls/${pull.number}/comments`)),
      ]
    : [];
  const marker = readMarker(pull?.body);
  const runs = runsOf([
    ...reports,
    ...onPull,
    ...(marker ? [{ ...marker, body: pull?.body ?? "" }] : []),
  ]);
  const branch =
    pull?.head.ref ??
    proof.flatMap((report) => branchIn(report) ?? []).at(-1) ??
    local[0] ??
    remote[0] ??
    branchName(issue);
  const job: JobState = {
    issue: number,
    title: issue.title.slice(0, 200),
    branch,
    base: config.baseBranch,
    status: "open",
    stage: "prepare",
    attempt: 0,
    runs,
    failures: 0,
  };
  const at = (stage: StageName) => {
    job.stage = stage;
    job.attempt = runs[stage] ?? 0;
  };
  const has = readLedger(configDir).entries.some((entry) => entry.job === number);
  const lost =
    `Lost: ${has ? "" : "the Ledger's entries, "}failure counts, a Gate that had no answer, ` +
    "approved texts that were not sent, and what you said at a Gate, such as a note or a decision.";
  const rebuilt = (what: string) => {
    job.rebuilt = `Rebuilt from GitHub: ${what}. ${lost}`;
    log(`#${number}: ${job.rebuilt}`);
    return job;
  };

  // What ends a Job counts also when it was edited: to leave it ended is the safe side.
  const stopped = reports.some(
    (report) =>
      report.stage === "drop.end" ||
      (report.stage.includes(".answer-") &&
        after(report.body, "**maromflow** Gate: the owner answered stop.") !== undefined),
  );
  if (pull?.state === "closed" || reports.some((report) => report.stage === "watch.end")) {
    job.status = "done";
    at("watch");
    return rebuilt("its pull request is merged or closed, so the Job has ended");
  }
  if (stopped) {
    job.status = "stopped";
    return rebuilt("the Job was stopped or dropped, and is not started again");
  }

  const head = await base.fetchBranch(config.baseBranch);
  const ref = `refs/heads/${branch}`;
  const there = remote.includes(branch) ? await base.fetchBranch(branch) : undefined;
  const here =
    (await tipOf(checkout, ref)) ??
    (await tipOf(checkout, `refs/maromflow/rebuild/${number}/${branch}`));
  const isAncestor = (one: string, of: string) =>
    gitAsk(["-C", checkout, "merge-base", "--is-ancestor", one, of]);
  const tip = here ?? there;
  const spec = (issue.sub_issues_summary?.total ?? 0) > 0;

  if (pull) {
    await worktreeAt(context, job, tip ?? pull.head.sha);
    const known = tip && (await isAncestor(tip, pull.head.sha)) ? tip : pull.head.sha;
    at("watch");
    job.watch = {
      pull: pull.number,
      url: pull.html_url,
      title: issue.title.slice(0, 200),
      head: known,
      since: context.now(),
      handled: await handledOn(context, pull.number, onPull),
      tried: [],
      ...(!pull.draft && { marked: true as const }),
    };
    if (spec) {
      const closes = [...(pull.body ?? "").matchAll(/^Closes #(\d+)$/gm)]
        .map(([, ticket]) => Number(ticket))
        .filter((ticket) => ticket !== number);
      job.spec = { tickets: closes, built: closes };
    }
    return rebuilt(`its pull request #${pull.number} is watched; Verify runs first`);
  }

  const commits = tip !== undefined && !(await isAncestor(tip, head));
  if (commits) await worktreeAt(context, job, tip);
  const prepared = proof.some((report) => done(report, "prepare") !== undefined);
  const builds = proof.flatMap((report) => done(report, "build") ?? []);

  // Tickets of a split whose creation was not reported as over: how many there were is not known.
  if (prepared && builds.length === 0 && !proof.some((report) => done(report, "split"))) {
    const query = new URLSearchParams({
      state: "all",
      creator: await github.botLogin(),
      per_page: "100",
    });
    const own = await github.list<{ number: number; body: string | null }>(
      `${github.repoPath}/issues?${query}`,
    );
    const made = own.filter((one) => readMarker(one.body)?.kind === "ticket");
    const tickets = made.filter((one) => readMarker(one.body)?.job === String(number));
    if (tickets.length > 0) {
      at("split");
      job.spec = { tickets: [], built: [] };
      const why =
        `maromflow was creating the tickets of this spec, and made ` +
        `${numbered(tickets.map((one) => one.number))}. It no longer knows whether more were to ` +
        "follow. Make each ticket that is to be built a sub-issue of the spec, and close what is " +
        "not, then answer `retry`.";
      const worktree = await worktreeOf(checkout, branch);
      const gate = openGate(configDir, job, {
        why,
        title: issue.title,
        checkout,
        worktree,
        noNote: true,
      });
      sayWaiting(job, gate, why, (text) => publicText(text, context));
      return rebuilt("it waits at a Gate for the tickets of the spec");
    }
  }

  if (!prepared || !commits) {
    at("prepare");
    return rebuilt(
      commits ? "it starts at Prepare" : "it starts at Prepare; no commits of it are left",
    );
  }
  if (!spec) {
    at(builds.length > 0 ? "verify" : "build");
    return rebuilt(`its branch is here, and it goes on at ${STAGES[job.stage].title}`);
  }
  const said = builds.map((report) => report.match(/^Ticket #\d+ is built\. Built: ([#\d, ]+)\./));
  const list = said.flatMap((match) => match?.[1]?.match(/\d+/g) ?? []);
  const built = [...new Set(list.map(Number))];
  const read = await readTickets(github, number, built);
  if ("problem" in read) {
    at("prepare");
    return rebuilt("it starts at Prepare");
  }
  const left = read.order.map((ticket) => ticket.number);
  job.spec = { tickets: [...built, ...left], built };
  at(left.length > 0 ? "build" : "verify");
  return rebuilt(
    `${built.length > 0 ? `the tickets ${numbered(built)} are built, and ` : ""}` +
      `it goes on at ${STAGES[job.stage].title}`,
  );
}
