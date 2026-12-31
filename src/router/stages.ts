/** The Stages of the chain: what each does, and how it ended. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { git, gitAsk, gitOk } from "../outbox/git.ts";
import { type GitHubClient, GitHubError } from "../outbox/github.ts";
import type { JobOutbox } from "../outbox/index.ts";
import { readMarker } from "../outbox/marker.ts";
import { neutraliseCommit } from "../outbox/neutralise.ts";
import type { Policy } from "../settings/policy.ts";
import type { RepoConfig } from "../settings/repo-config.ts";
import type { Agent } from "../worker/agent.ts";
import { checkBranch } from "../worker/check.ts";
import { createWorktree } from "../worker/orca.ts";
import { outputTail } from "../worker/output.ts";
import { runStage } from "../worker/run-stage.ts";
import type { OutboundText, Question } from "../worker/stage-result.ts";
import { type baseBranches, baseRef } from "./base.ts";
import { brief, type Failure, type Issue } from "./brief.ts";
import { type JobState, jobDir, type StageName } from "./state.ts";
import { takeOut } from "./takeout.ts";

export interface StageContext {
  configDir: string;
  policy: Policy;
  config: RepoConfig;
  /** The Repo config as the base branch has it now. */
  readConfig: () => Promise<RepoConfig>;
  github: GitHubClient;
  base: ReturnType<typeof baseBranches>;
  outbox: JobOutbox;
  issue: Issue;
  agent: Agent;
  orcaBin: string;
  workerPollMs: number | undefined;
  scriptLauncher: string | undefined;
  signal: AbortSignal;
  log: (line: string) => void;
}

export type Ended =
  | {
      kind: "done";
      report: string;
      summary?: string;
      next?: StageName;
      texts?: OutboundText[];
      redrafted?: true;
    }
  /** The Worker ended "blocked" and asked the owner for something. */
  | {
      kind: "ask";
      question?: Question;
      texts?: OutboundText[];
      blocked?: string;
      redrafted?: true;
    }
  /** The Job cannot go on, and another attempt would not help. */
  | { kind: "stop"; why: string; public?: string; detail?: string; workflow?: string[] }
  /**
   * Another attempt may help. `why` goes to GitHub, `detail` stays here, and `output` is a file
   * that holds more.
   */
  | { kind: "failed"; why: string; detail?: string; output?: string }
  /**
   * The Job's code did not pass, or could not be fixed. Counted over all rounds. With a `report`
   * a fix Worker is next; without one the Stage runs again.
   */
  | { kind: "rejected"; why: string; detail?: string; output?: string; report?: string }
  | { kind: "limit" }
  | { kind: "interrupted" };

/** Text for GitHub, without the folders of this machine. */
export function publicText(
  text: string,
  { configDir, policy }: Pick<StageContext, "configDir" | "policy">,
): string {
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
export async function worktreeOf(checkout: string, branch: string): Promise<string | undefined> {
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
  if (context.config.install !== undefined) {
    // Shows a broken install before a Worker is paid for, and fills the cache.
    const { install } = context.config;
    const checked = await check(context, job, { fill: true, install });
    if (checked.ended === "interrupted") return { kind: "interrupted" };
    if (checked.failed) {
      const { how, output } = checked.failed;
      const why = `The install command ${how}.`;
      return { kind: "failed", why, detail: `see ${output}`, output };
    }
  }
  // A worktree of an earlier attempt may start at an older commit of the base.
  const start = (await gitOk(["-C", checkout, "merge-base", head, ref])).trim();
  return {
    kind: "done",
    report: `Branch \`${job.branch}\` from \`${job.base}\` at \`${start.slice(0, 7)}\`.`,
  };
}

type Comment = { id: number; body?: string; user: { login: string; type: string } | null };

/** What installing keeps of a Job. Only Prepare, which runs code of the base only, fills it. */
const cache = (context: StageContext, job: JobState) =>
  join(jobDir(context.configDir, job.issue), "cache");

/** What no script and no Worker may read. */
const secrets = ({ configDir, policy }: StageContext) => [configDir, policy.app.keyFile];

/** Runs the commands on the Job's branch in a fresh clone. */
async function check(
  context: StageContext,
  job: JobState,
  commands: { fill?: boolean; install?: string; verify?: string; localPorts?: number[] },
) {
  const { policy, config, scriptLauncher } = context;
  const worktree = await worktreeOf(policy.checkout, job.branch);
  if (worktree === undefined) throw new Error(`the worktree of ${job.branch} is gone`);
  const checked = await checkBranch({
    ...commands,
    jobDir: jobDir(context.configDir, job.issue),
    worktree,
    branch: job.branch,
    baseBranch: baseRef(job.base),
    cache: cache(context, job),
    hidden: [policy.tokenFile, ...secrets(context)],
    allowedHosts: config.allowedHosts,
    timeLimitMs: policy.scriptTimeLimitMs,
    signal: context.signal,
    ...(scriptLauncher !== undefined && { launcher: scriptLauncher }),
  });
  if (checked.ended === "checked" && checked.notDeleted) {
    context.log(`#${job.issue}: could not delete ${checked.notDeleted}`);
  }
  return checked;
}

async function stageBrief(context: StageContext, job: JobState, failure?: Failure) {
  const { github, issue, policy } = context;
  const bot = await github.botLogin();
  const comments = await github.list<Comment>(
    `${github.repoPath}/issues/${job.issue}/comments?per_page=100`,
  );
  const report = comments.findLast((comment) => {
    const marker = comment.user?.login === bot ? readMarker(comment.body) : undefined;
    // Not a Gate's report or an answer's record, whose names have a dot.
    const stage = marker?.kind === "report" && !marker.stage.includes(".");
    return stage && marker.job === String(job.issue);
  });
  // The owner's only: anyone can comment.
  const owners = comments
    .filter(
      (comment) =>
        comment.user?.type === "User" &&
        comment.user.login.toLowerCase() === policy.owner.toLowerCase(),
    )
    .map(({ id, user, body }) => ({ id, author: user?.login ?? "", body: body ?? "" }));
  const owner = job.note && { note: job.note, fix: job.stage === "fix" };
  return brief(issue, owners, report?.body, context.config, {
    ...(failure && { failure }),
    ...(owner && { owner }),
    ...(job.redraft && { redraft: job.redraft }),
    ...(job.decisions && { decisions: job.decisions }),
  });
}

/** Runs the Worker of Build or of Fix, and says how it ended. */
async function work(
  context: StageContext,
  job: JobState,
  choice: Policy["build"],
  failure?: Failure,
): Promise<Ended> {
  const { policy, config, log, scriptLauncher } = context;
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
    brief: await stageBrief(context, job, failure),
    model: choice.model,
    ...(choice.effort !== undefined && { effort: choice.effort }),
    ...(config.install !== undefined && {
      install: {
        command: config.install,
        cache: cache(context, job),
        timeLimitMs: policy.scriptTimeLimitMs,
        ...(scriptLauncher !== undefined && { launcher: scriptLauncher }),
      },
    }),
    tokenFile: policy.tokenFile,
    timeLimitMs: policy.stageTimeLimitMs,
    allowedHosts: config.allowedHosts,
    hidden: secrets(context),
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
    if (outcome.reason === "interrupted") return { kind: "interrupted" };
    // A fix Worker that fails counts against the Job's code, unless the host did not work.
    const kind = failure && outcome.reason !== "error" ? "rejected" : "failed";
    const why = `The Worker failed: ${outcome.reason}.`;
    return { kind, why, detail: outcome.detail };
  }
  const { status, summary, question } = outcome.result;
  const texts = outcome.result.texts?.map((asked) => ({
    ...asked,
    text: publicText(asked.text, context),
  }));
  // A redraft is over once the Worker has ended with texts. A question keeps it, and a failure.
  const redraft = job.redraft;
  const redrafted = redraft && { redrafted: true as const };
  if (status === "blocked") {
    if (texts) {
      delete job.redraft;
      return { kind: "ask", texts, blocked: summary, ...redrafted };
    }
    if (question) return { kind: "ask", question: publicQuestion(question, context) };
    // The summary of a redraft may tell of what the owner said: only the Gate shows it.
    const hidden = redraft && { public: "The Worker that was to redraft the texts is blocked." };
    return { kind: "stop", why: `The Worker is blocked.\n\n${summary}`, ...hidden };
  }
  if (redraft && !texts) return { kind: "failed", why: "The Worker redrafted no text." };
  // With the workflow changes taken out there may be nothing left to do, and a redraft needs none.
  if (outcome.commits.length === 0 && !job.note?.tookOut && !redraft) {
    const why = "The Worker ended without a commit.";
    return { kind: failure ? "rejected" : "failed", why };
  }
  delete job.redraft;
  if (redraft?.blocked !== undefined) {
    return { kind: "ask", ...(texts && { texts }), blocked: redraft.blocked, ...redrafted };
  }
  delete job.note;
  const asked = texts && { texts };
  // Its summary may tell of the texts the owner sent back, so it is not published.
  if (redraft) return { kind: "done", report: "The texts were redrafted.", ...asked, ...redrafted };
  const report = `${summary}\n\nCommits: ${outcome.commits.length}`;
  return { kind: "done", summary, report, ...asked };
}

const publicQuestion = (asked: Question, context: StageContext): Question => ({
  question: publicText(asked.question, context),
  options: asked.options.map((option) => publicText(option, context)),
  recommended: asked.recommended,
  why: publicText(asked.why, context),
});

const build = (context: StageContext, job: JobState) => work(context, job, context.policy.build);

/** How much of a command's output the fix Worker is given. */
const OUTPUT_FOR_FIX = 32 * 1024;

async function fix(context: StageContext, job: JobState): Promise<Ended> {
  // Only texts are asked of it; a failure on record is for the Verify that follows.
  if (job.redraft) return work(context, job, context.policy.fix);
  if (!job.failed && !job.note) {
    return { kind: "done", report: "No failure is on record.", next: "verify" };
  }
  if (job.note?.takeOut) await takeOutWorkflows(context, job, job.note.takeOut);
  let failure: Failure | undefined;
  if (job.failed) {
    const { command, how, output } = job.failed;
    let text = "(it is no longer there)";
    try {
      text = outputTail(readFileSync(output, "utf8"), OUTPUT_FOR_FIX);
    } catch {}
    failure = { command, how, output: text };
  }
  const why = failure ? "after a failed check" : "at the owner's request";
  const ended = await work(context, job, context.policy.fix, failure);
  // The description of the pull request starts with Build's, which is no longer the whole truth.
  if (ended.kind === "done" && ended.summary !== undefined) {
    ended.summary = `${job.summary ?? ""}\n\n**Changed ${why}:** ${ended.summary}`;
  }
  return ended;
}

/** Unless GitHub already has the branch: the owner has then pushed it, and it stays as it is. */
async function takeOutWorkflows(context: StageContext, job: JobState, files: string[]) {
  const { github, policy, configDir } = context;
  const worktree = await worktreeOf(policy.checkout, job.branch);
  if (worktree === undefined || !job.note) return;
  const branch = job.branch.split("/").map(encodeURIComponent).join("/");
  try {
    await github.request("GET", `${github.repoPath}/git/ref/heads/${branch}`);
    delete job.note.takeOut;
    return;
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 404)) throw error;
  }
  const base = baseRef(job.base);
  const dir = jobDir(configDir, job.issue);
  await takeOut({ worktree, branch: job.branch, base, files, jobDir: dir, issue: job.issue });
  delete job.note.takeOut;
  job.note.tookOut = files;
}

async function verify(context: StageContext, job: JobState): Promise<Ended> {
  const { install, verify: command, localPorts } = context.config;
  if (install === undefined && command === undefined) {
    job.verified = await tip(context, job);
    return { kind: "done", report: "No verify command." };
  }
  const checked = await check(context, job, {
    ...(install !== undefined && { install }),
    ...(command !== undefined && { verify: command, localPorts }),
  });
  if (checked.ended === "interrupted") return { kind: "interrupted" };
  if (checked.failed) {
    job.failed = checked.failed;
    const { step, how, output } = checked.failed;
    // The output stays here: it can hold what must not be public.
    const why = `The ${step} command ${how}.`;
    return { kind: "rejected", why, detail: `see ${output}`, output, report: why };
  }
  job.verified = checked.commit;
  delete job.failed;
  const commit = `\`${checked.commit.slice(0, 7)}\``;
  return {
    kind: "done",
    report: command === undefined ? "No verify command." : `Commit ${commit} passed.`,
  };
}

const tip = async (context: StageContext, job: JobState) =>
  (await gitOk(["-C", context.policy.checkout, "rev-parse", `refs/heads/${job.branch}`])).trim();

async function publish(context: StageContext, job: JobState): Promise<Ended> {
  if (job.verified === undefined || (await tip(context, job)) !== job.verified) {
    const report = "The branch is not at a commit that passed Verify, so Verify runs again.";
    return { kind: "done", report, next: "verify" };
  }
  await context.outbox.push(job.verified);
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
  build: { title: "Build", run: build, next: "verify" },
  verify: { title: "Verify", run: verify, next: "publish" },
  fix: { title: "Fix", run: fix, next: "verify" },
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
