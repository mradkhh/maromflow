/** The three Stages of this chain: what each does, and how it ended. */
import { homedir } from "node:os";
import { git, gitAsk, gitOk } from "../outbox/git.ts";
import type { GitHubClient } from "../outbox/github.ts";
import type { JobOutbox } from "../outbox/index.ts";
import { readMarker } from "../outbox/marker.ts";
import { neutralise } from "../outbox/neutralise.ts";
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

/** The folder of the worktree that has `branch` checked out. */
async function worktreeOf(checkout: string, branch: string): Promise<string | undefined> {
  const list = await gitOk(["-C", checkout, "worktree", "list", "--porcelain", "-z"]);
  let path: string | undefined;
  for (const line of list.split("\0")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    if (line === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

/** Makes the Job's branch and worktree. What an earlier attempt made is used again. */
async function prepare(context: StageContext, job: JobState): Promise<Ended> {
  const { checkout } = context.policy;
  const head = await context.base.fetchBranch(job.base);
  if ((await worktreeOf(checkout, job.branch)) === undefined) {
    const ref = `refs/heads/${job.branch}`;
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
    await createWorktree(context.orcaBin, {
      repo: checkout,
      name: `maromflow-${job.issue}`,
      branch: job.branch,
      base: head,
    });
    if ((await worktreeOf(checkout, job.branch)) === undefined) {
      return { kind: "failed", why: `Orca made no worktree on the branch \`${job.branch}\`.` };
    }
  }
  return {
    kind: "done",
    report: `Branch \`${job.branch}\` from \`${job.base}\` at \`${head.slice(0, 7)}\`.`,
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
    commitMessage: (message) => neutralise(publicText(message, context), policy.repository),
    agent: context.agent,
    orcaBin: context.orcaBin,
    ...(context.workerPollMs !== undefined && { pollMs: context.workerPollMs }),
    signal: context.signal,
  });
  if (outcome.notDeleted) log(`#${job.issue}: could not delete ${outcome.notDeleted}`);
  if (outcome.status === "limit-hit") return { kind: "limit" };
  if (outcome.status === "failed") {
    if (outcome.ref) log(`#${job.issue}: its commits are kept at ${outcome.ref}`);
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
