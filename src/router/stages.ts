/** The three Stages of this chain: what each does, and how it ended. */
import { homedir } from "node:os";
import { basename } from "node:path";
import { git, gitAsk, gitOk } from "../outbox/git.ts";
import type { GitHubClient } from "../outbox/github.ts";
import type { JobOutbox } from "../outbox/index.ts";
import { readMarker } from "../outbox/marker.ts";
import { neutraliseCommit } from "../outbox/neutralise.ts";
import type { Policy } from "../settings/policy.ts";
import type { RepoConfig } from "../settings/repo-config.ts";
import type { Agent } from "../worker/agent.ts";
import { createWorktree } from "../worker/orca.ts";
import { runStage } from "../worker/run-stage.ts";
import { type baseBranches, baseRef } from "./base.ts";
import { buildBrief, type Issue } from "./brief.ts";
import { type JobState, jobDir, type StageName } from "./state.ts";

export interface StageContext {
  configDir: string;
  policy: Policy;
  config: RepoConfig;
  github: GitHubClient;
  base: ReturnType<typeof baseBranches>;
  outbox: JobOutbox;
  issue: Issue;
  agent: Agent;
  orcaBin: string;
  workerPollMs: number | undefined;
  signal: AbortSignal;
  log: (line: string) => void;
}

export type Ended =
  | { kind: "done"; report: string; summary?: string }
  /** The Job cannot go on, and another attempt would not help. */
  | { kind: "stop"; why: string }
  /** Another attempt may help. `why` goes to GitHub, `detail` stays here. */
  | { kind: "failed"; why: string; detail?: string }
  | { kind: "limit" }
  | { kind: "interrupted" };

/** Text for GitHub, without the folders of this machine. */
export function publicText(text: string, { configDir, policy }: StageContext): string {
  return text
    .replaceAll(configDir, "<maromflow>")
    .replaceAll(policy.checkout, "<checkout>")
    .replaceAll(homedir(), "~");
}

async function worktrees(checkout: string): Promise<{ path: string; branch?: string }[]> {
  const list = await gitOk(["-C", checkout, "worktree", "list", "--porcelain", "-z"]);
  const found: { path: string; branch?: string }[] = [];
  for (const line of list.split("\0")) {
    if (line.startsWith("worktree ")) found.push({ path: line.slice("worktree ".length) });
    const last = found.at(-1);
    if (line.startsWith("branch refs/heads/") && last) {
      last.branch = line.slice("branch refs/heads/".length);
    }
  }
  return found;
}

/** The folder of the worktree that has `branch` checked out. */
async function worktreeOf(checkout: string, branch: string): Promise<string | undefined> {
  return (await worktrees(checkout)).find((worktree) => worktree.branch === branch)?.path;
}

/**
 * Has Orca make the worktree. Orca numbers a name that is taken: that is not the Job's worktree,
 * and another attempt would leave one more.
 */
async function newWorktree(
  context: StageContext,
  job: JobState,
  base: string,
): Promise<Ended | undefined> {
  const { checkout, repository } = context.policy;
  const name = `maromflow-${repository.split("/")[1]}-${job.issue}`;
  const before = new Set((await worktrees(checkout)).map((worktree) => worktree.path));
  let failure: unknown;
  try {
    await createWorktree(context.orcaBin, { repo: checkout, name, branch: job.branch, base });
  } catch (error) {
    // The answer may be lost after the worktree was made.
    failure = error;
  }
  const after = await worktrees(checkout);
  if (!after.some((worktree) => worktree.branch === job.branch)) {
    // Others may make worktrees at the same time: only one with this Job's name counts.
    const other = after.find(
      (worktree) =>
        !before.has(worktree.path) &&
        (basename(worktree.path).startsWith(name) || worktree.branch?.startsWith(job.branch)),
    );
    if (other) {
      context.log(`#${job.issue}: Orca made ${other.path} on ${other.branch}; delete it yourself`);
      return {
        kind: "stop",
        why:
          `Orca made the worktree \`${basename(other.path)}\` on the branch ` +
          `\`${other.branch}\`, not on \`${job.branch}\`: a name was taken. ` +
          "maromflow deleted nothing.",
      };
    }
  }
  if (failure) throw failure;
  if (!after.some((worktree) => worktree.branch === job.branch)) {
    return { kind: "failed", why: `Orca made no worktree on the branch \`${job.branch}\`.` };
  }
  return undefined;
}

/** Makes the Job's branch and worktree. What an earlier attempt made is used again. */
async function prepare(context: StageContext, job: JobState): Promise<Ended> {
  const { checkout } = context.policy;
  const shallow = await gitOk(["-C", checkout, "rev-parse", "--is-shallow-repository"]);
  if (shallow.trim() === "true") {
    return {
      kind: "stop",
      why: "The checkout is a shallow clone, which cannot be published from. Run `git fetch --unshallow`.",
    };
  }
  const head = await context.base.fetchBranch(job.base);
  const ref = `refs/heads/${job.branch}`;
  if ((await worktreeOf(checkout, job.branch)) === undefined) {
    const at = await git(["-C", checkout, "rev-parse", "--verify", "--quiet", ref]);
    if (at.code === 0) {
      // Left by an attempt that stopped midway. Orca would give a new branch another name.
      const tip = at.stdout.trim();
      if (!(await gitAsk(["-C", checkout, "merge-base", "--is-ancestor", tip, head]))) {
        return {
          kind: "stop",
          why: `The branch \`${job.branch}\` already holds commits and has no worktree.`,
        };
      }
      await gitOk(["-C", checkout, "update-ref", "-d", ref, tip]);
    }
    const ended = await newWorktree(context, job, head);
    if (ended) return ended;
  }
  // A worktree of an earlier attempt may start at an older commit of the base.
  const start = (await gitOk(["-C", checkout, "merge-base", head, ref])).trim();
  return {
    kind: "done",
    report: `Branch \`${job.branch}\` from \`${job.base}\` at \`${start.slice(0, 7)}\`.`,
  };
}

type Comment = { body?: string; user: { login: string; type: string } | null };

async function brief(context: StageContext, job: JobState) {
  const { github, issue, policy } = context;
  const bot = await github.botLogin();
  const comments = await github.list<Comment>(
    `${github.repoPath}/issues/${job.issue}/comments?per_page=100`,
  );
  const report = comments.findLast((comment) => {
    const marker = comment.user?.login === bot ? readMarker(comment.body) : undefined;
    return marker?.kind === "report" && marker.job === String(job.issue);
  });
  // The owner's only: anyone can comment.
  const owners = comments
    .filter(
      (comment) =>
        comment.user?.type === "User" &&
        comment.user.login.toLowerCase() === policy.owner.toLowerCase(),
    )
    .map((comment) => comment.body ?? "");
  return buildBrief(issue, owners, report?.body);
}

async function build(context: StageContext, job: JobState): Promise<Ended> {
  const { policy, config, log } = context;
  const worktree = await worktreeOf(policy.checkout, job.branch);
  if (worktree === undefined) {
    return { kind: "stop", why: `The worktree of the branch \`${job.branch}\` is gone.` };
  }
  await context.base.fetchBranch(job.base);
  const outcome = await runStage({
    jobDir: jobDir(context.configDir, job.issue),
    worktree,
    branch: job.branch,
    baseBranch: baseRef(job.base),
    brief: await brief(context, job),
    model: policy.build.model,
    ...(policy.build.effort !== undefined && { effort: policy.build.effort }),
    tokenFile: policy.tokenFile,
    timeLimitMs: policy.stageTimeLimitMs,
    allowedHosts: config.allowedHosts,
    hidden: [context.configDir, policy.app.keyFile],
    commitMessage: (message) => neutraliseCommit(publicText(message, context)),
    agent: context.agent,
    orcaBin: context.orcaBin,
    ...(context.workerPollMs !== undefined && { pollMs: context.workerPollMs }),
    signal: context.signal,
  });
  if (outcome.notDeleted) log(`#${job.issue}: could not delete ${outcome.notDeleted}`);
  if (outcome.status !== "done" && outcome.ref) {
    log(`#${job.issue}: its commits are kept at ${outcome.ref}`);
  }
  if (outcome.status === "limit-hit") return { kind: "limit" };
  if (outcome.status === "failed") {
    if (outcome.files) log(`#${job.issue}: its files are kept in ${outcome.files}`);
    return outcome.reason === "interrupted"
      ? { kind: "interrupted" }
      : { kind: "failed", why: `The Worker failed: ${outcome.reason}.`, detail: outcome.detail };
  }
  const { status, summary } = outcome.result;
  if (status === "blocked") return { kind: "stop", why: `The Worker is blocked.\n\n${summary}` };
  if (outcome.commits.length === 0) {
    return { kind: "failed", why: "The Worker ended without a commit." };
  }
  return { kind: "done", summary, report: `${summary}\n\nCommits: ${outcome.commits.length}` };
}

async function publish(context: StageContext, job: JobState): Promise<Ended> {
  await context.outbox.push();
  const pull = await context.outbox.openDraftPullRequest({
    stage: "publish",
    attempt: job.attempt,
    // GitHub's limit for a title is 256, and neutralising adds characters.
    title: context.issue.title.slice(0, 200),
    body: publicText(job.summary ?? "", context),
    closes: [job.issue],
  });
  return { kind: "done", report: `Draft pull request: ${pull.url}` };
}

export const STAGES: Record<
  StageName,
  {
    title: string;
    run: (context: StageContext, job: JobState) => Promise<Ended>;
    next: StageName | "done";
  }
> = {
  prepare: { title: "Prepare", run: prepare, next: "build" },
  build: { title: "Build", run: build, next: "publish" },
  publish: { title: "Publish", run: publish, next: "done" },
};

/** A branch name that is safe whatever the title holds. */
export function branchName(issue: Issue): string {
  const slug = issue.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-|-$/g, "");
  return `maromflow/${issue.number}${slug && `-${slug}`}`;
}
