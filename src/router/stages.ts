/** The Stages of the chain: what each does, and how it ended. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { git, gitAsk, gitOk } from "../outbox/git.ts";
import { type GitHubClient, GitHubError } from "../outbox/github.ts";
import type { JobOutbox } from "../outbox/index.ts";
import { readMarker } from "../outbox/marker.ts";
import { neutraliseCommit } from "../outbox/neutralise.ts";
import type { AgentName, Choice, Policy } from "../settings/policy.ts";
import { type RepoConfig, WORKER_STAGES, type WorkerStage } from "../settings/repo-config.ts";
import type { Agent } from "../worker/agent.ts";
import { checkBranch } from "../worker/check.ts";
import { createWorktree } from "../worker/orca.ts";
import { outputTail } from "../worker/output.ts";
import { resumeStage, runStage, type StageOutcome } from "../worker/run-stage.ts";
import type { SplitTicket } from "../worker/split.ts";
import type { OutboundText, Question, StageResult } from "../worker/stage-result.ts";
import { type baseBranches, baseRef } from "./base.ts";
import {
  type BriefTicket,
  type BriefTickets,
  type BriefWatch,
  brief,
  type Failure,
  type Issue,
  type Skill,
} from "./brief.ts";
import { findingsText, publicFindings } from "./findings.ts";
import { readSkill } from "./skill.ts";
import {
  type JobState,
  jobDir,
  type RunningAttempt,
  readJob,
  type Spec,
  type StageName,
  saveJob,
} from "./state.ts";
import { takeOut } from "./takeout.ts";
import { numbered, readTickets, type SubIssue, subIssues, type Tickets } from "./tickets.ts";
import { checkRisk, update } from "./watch-push.ts";
import type { Round } from "./watch-state.ts";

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
  agents: { claude: Agent; "claude-local"?: Agent };
  /** The folder of a Stage whose Worker an earlier run of maromflow started: it is taken up. */
  resume?: string;
  /** What the Worker of this Stage is run as; none for a script. */
  choice?: Chosen | Stop;
  /** Takes turns with the other Stages for what changes the main checkout's worktrees. */
  worktrees: <T>(work: () => Promise<T>) => Promise<T>;
  /** The Worker is about to start. */
  onWorker: (worker: NonNullable<RunningAttempt["worker"]>) => void;
  /** What the Worker's status line says of the subscription's limits. */
  onStatus: (text: string) => void;
  orcaBin: string;
  workerPollMs: number | undefined;
  scriptLauncher: string | undefined;
  signal: AbortSignal;
  log: (line: string) => void;
  /** The time, as the Router's clock has it. */
  now: () => number;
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
      split?: SplitTicket[];
      texts?: OutboundText[];
      blocked?: string;
      redrafted?: true;
    }
  /** The Job cannot go on, and another attempt would not help. */
  | {
      kind: "stop";
      why: string;
      public?: string;
      detail?: string;
      workflow?: string[];
      /** A Worker said that it cannot go on. */
      blocked?: true;
    }
  /**
   * Another attempt may help. `why` goes to GitHub, `detail` stays here, and `output` is a file
   * that holds more.
   */
  | { kind: "failed"; why: string; detail?: string; output?: string }
  /**
   * The Job's code did not pass, or could not be fixed. Counted for its `loop` over all rounds.
   * With a `report` a fix Worker is next; without one the Stage runs again.
   */
  | {
      kind: "rejected";
      loop: "verify" | "review" | "watch";
      /** A Review gave it: it is kept also when Orca or the Router is going away. */
      verdict?: true;
      why: string;
      /** What the issue says when the Job stops at a Gate over it. */
      public?: string;
      detail?: string;
      output?: string;
      report?: string;
      texts?: OutboundText[];
      redrafted?: true;
    }
  | { kind: "limit" }
  /** `unseen`: nobody saw when its Worker ended. */
  | { kind: "interrupted"; unseen?: true };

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

export async function worktrees(checkout: string): Promise<{ path: string; branch?: string }[]> {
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
export async function newWorktree(
  context: Pick<StageContext, "policy" | "orcaBin" | "log">,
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
  // One at a time: what Orca made is told by what is new in the list.
  const made = await context.worktrees(async (): Promise<Ended | undefined> => {
    if ((await worktreeOf(checkout, job.branch)) !== undefined) {
      // Only one that maromflow asked for, or of a branch that is proven to be the Job's.
      if (job.asked || job.proven) return undefined;
      return {
        kind: "stop",
        why:
          `The branch \`${job.branch}\` is checked out in a folder that maromflow did not make. ` +
          "Remove that worktree, or move your work off the branch, then answer `retry`.",
      };
    }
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
    // Saved first: a worktree that is there afterwards is the Job's, also if the answer is lost.
    job.asked = true;
    saveJob(context.configDir, job);
    return newWorktree(context, job, head);
  });
  if (made) return made;
  if (job.asked) {
    const worktree = await worktreeOf(checkout, job.branch);
    if (worktree !== undefined) job.worktree = worktree;
  }
  // Shows a missing skill before a Worker is paid for. A split's is looked for below.
  for (const stage of WORKER_STAGES.filter((stage) => stage !== "split")) {
    const read = await skillOf(context, stage);
    if (read && "kind" in read) return read;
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
  const branch = `Branch \`${job.branch}\` from \`${job.base}\` at \`${start.slice(0, 7)}\`.`;
  const kind = await kindOf(context, job);
  if (kind === "ticket") return { kind: "done", report: branch };
  if (kind === "split") {
    const read = await skillOf(context, "split");
    if (read && "kind" in read) return read;
    // From here on the Job is a spec: nothing of it is published before a ticket is built.
    job.spec = { tickets: [], built: [] };
    return { kind: "done", report: `${branch}\n\nThe spec has no tickets yet.`, next: "split" };
  }
  const taken = await takeTickets(context, job);
  return "kind" in taken ? taken : { kind: "done", report: `${branch}\n\n${taken.report}` };
}

/** A spec with tickets, a spec that is to be split, or a standalone ticket. */
async function kindOf(context: StageContext, job: JobState): Promise<"spec" | "split" | "ticket"> {
  const { github, config } = context;
  const found = await github.request<{
    labels?: { name: string }[];
    sub_issues_summary?: { total: number };
  }>("GET", `${github.repoPath}/issues/${job.issue}`);
  if (found.sub_issues_summary?.total) return "spec";
  const label = config.specLabel?.toLowerCase();
  const labelled = found.labels?.some(({ name }) => name.toLowerCase() === label);
  return labelled ? "split" : "ticket";
}

type Stop = Extract<Ended, { kind: "stop" }>;

/** A ticket that a Job of its own works on, or has published, would be built twice. */
function builtTwice(context: StageContext, tickets: SubIssue[]): Stop | undefined {
  for (const { number } of tickets) {
    const own = readJob(context.configDir, number);
    if (!own || own.status === "stopped") continue;
    const what = own.status === "done" || own.watch ? "has its pull request" : "is under way";
    return {
      kind: "stop",
      why:
        `The ticket #${number} has a Job of its own, which ${what}, so it is not built here ` +
        "too. Stop that Job or close the ticket, then answer `retry`.",
    };
  }
  return undefined;
}

/** Takes the sub-issues the spec has now as the Job's tickets, none of them built. */
async function takeTickets(
  context: StageContext,
  job: JobState,
): Promise<Stop | { report: string }> {
  const read = await readTickets(context.github, job.issue, []);
  if ("problem" in read) return { kind: "stop", why: read.problem };
  const order = read.order.map((ticket) => ticket.number);
  if (order.length === 0) {
    return { kind: "stop", why: "The spec has sub-issues, and none of them is open." };
  }
  const twice = builtTwice(context, read.order);
  if (twice) return twice;
  job.spec = { tickets: order, built: [] };
  const closed = read.all.filter((ticket) => ticket.state === "closed");
  const skipped =
    closed.length === 0
      ? ""
      : `\nSkipped, as closed: ${numbered(closed.map((ticket) => ticket.number))}.`;
  const report = `Tickets, in the order they are built: ${numbered(order)}.${skipped}`;
  return { report };
}

/** The tickets with commits on the branch that are not built. */
const unfinished = ({ partial = [], built }: Spec) =>
  partial.filter((number) => !built.includes(number));

/**
 * The tickets as GitHub has them now, unless that cannot be built or differs from what the Job
 * knows. The Job then takes the new tickets and stops, so that "retry" goes on with them.
 */
async function currentTickets(context: StageContext, job: JobState): Promise<Stop | Tickets> {
  const spec = job.spec as Spec;
  const read = await readTickets(context.github, job.issue, spec.built);
  if ("problem" in read) return { kind: "stop", why: read.problem };
  const twice = builtTwice(context, read.order);
  if (twice) return twice;
  const there = read.all.map((ticket) => ticket.number);
  const built = spec.built.filter((number) => there.includes(number));
  const now = [...built, ...read.order.map((ticket) => ticket.number)];
  const added = now.filter((number) => !spec.tickets.includes(number));
  const gone = spec.tickets.filter((number) => !now.includes(number));
  spec.tickets = now;
  if (added.length === 0 && gone.length === 0) {
    if (now.length > 0) return read;
    return { kind: "stop", why: "The spec has no ticket left to build." };
  }
  const kept = gone.filter((number) => spec.built.includes(number));
  const parts = [
    ...(added.length > 0 ? [`added: ${numbered(added)}`] : []),
    ...(gone.length > 0 ? [`closed or no longer a sub-issue: ${numbered(gone)}`] : []),
  ];
  const partial = gone.filter((number) => unfinished(spec).includes(number));
  const note =
    (kept.length === 0
      ? ""
      : ` The work for ${numbered(kept)} stays on the branch; the pull request will not close it.`) +
    (partial.length === 0 ? "" : ` The branch holds unfinished commits for ${numbered(partial)}.`);
  // A note for a ticket that is gone has no Worker left to go to.
  if (job.note?.ticket !== undefined && gone.includes(job.note.ticket)) job.note.had = true;
  const why =
    `The tickets of the spec changed, ${parts.join("; ")}.${note} ` +
    "Answer `retry` to go on with the tickets as they are now.";
  return { kind: "stop", why };
}

/** Proposes the tickets of a spec that has none. Nothing of it reaches the branch. */
async function split(context: StageContext, job: JobState): Promise<Ended> {
  // The owner may have made tickets meanwhile.
  if (context.resume === undefined && (await subIssues(context.github, job.issue)).length > 0) {
    const taken = await takeTickets(context, job);
    return "kind" in taken ? taken : { kind: "done", report: taken.report };
  }
  const ran = await runWorker(context, job, "split", { review: "split" });
  if ("ended" in ran) return ran.ended;
  const { ended } = asked(context, job, ran.result);
  if (ended) {
    // Its summary may tell of what the owner said when he sent the tickets back.
    const hidden = ended.kind === "stop" && job.redo;
    return hidden ? { ...ended, public: "The split Worker is blocked." } : ended;
  }
  delete job.redo;
  if (job.note) job.note.had = true;
  return {
    kind: "ask",
    split: (ran.result.split ?? []).map(({ title, body, blockedBy }) => ({
      title: publicText(title, context),
      body: publicText(body, context),
      blockedBy,
    })),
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

/** The skill the Repo config names for `stage`; a Stage that cannot read it stops the Job. */
async function skillOf(
  context: StageContext,
  stage: WorkerStage,
): Promise<Skill | Extract<Ended, { kind: "stop" }> | undefined> {
  const { config, policy } = context;
  const path = config.skills[stage];
  if (path === undefined) return undefined;
  await context.base.fetchBranch(config.baseBranch);
  const ref = baseRef(config.baseBranch);
  const commit = (await gitOk(["-C", policy.checkout, "rev-parse", ref])).trim();
  const read = await readSkill(policy.checkout, commit, path);
  if ("problem" in read) {
    return {
      kind: "stop",
      why:
        `The Repo config on \`${config.baseBranch}\` names the skill \`${path}\` for ` +
        `\`${stage}\`, which ${read.problem} there.`,
    };
  }
  return { title: STAGES[stage].title, content: read.content, commit };
}

type Instructions = {
  failure?: Failure;
  review?: { base: string };
  skill?: Skill;
  split?: true;
  tickets?: BriefTickets;
  watch?: BriefWatch;
};

/**
 * The tickets a Worker of a spec is told about, each with the owner's comments; of a Build of
 * another ticket, a built one is only named. `listed`: the sub-issues as the Stage has read them.
 */
async function ticketsOf(
  context: StageContext,
  job: JobState,
  current: number | undefined,
  listed: SubIssue[] | undefined,
): Promise<BriefTickets | Stop | undefined> {
  const { spec } = job;
  if (!spec) return undefined;
  const all = listed ?? (await subIssues(context.github, job.issue));
  const built: BriefTicket[] = [];
  let own: BriefTicket | undefined;
  for (const number of spec.tickets) {
    const found = all.find((ticket) => ticket.number === number);
    const done = spec.built.includes(number);
    if (!found || !(done || number === current)) continue;
    const { title, body } = found;
    const short = current !== undefined && number !== current;
    const comments = short ? [] : await ownerComments(context, number);
    const ticket = { number, title, body, comments };
    if (number === current) own = ticket;
    else built.push(ticket);
  }
  if (current !== undefined && !own) {
    return { kind: "stop", why: `The ticket #${current} is no longer a sub-issue of the spec.` };
  }
  const later = spec.tickets.filter((number) => number !== current && !spec.built.includes(number));
  const left = current === undefined ? unfinished(spec) : [];
  return { built, later, unfinished: left, ...(own && { current: own }) };
}

/** The owner's only: anyone can comment. */
const owned = (comments: Comment[], owner: string) =>
  comments
    .filter(
      (comment) =>
        comment.user?.type === "User" && comment.user.login.toLowerCase() === owner.toLowerCase(),
    )
    .map(({ id, user, body }) => ({ id, author: user?.login ?? "", body: body ?? "" }));

const commentsOf = ({ github }: StageContext, issue: number) =>
  github.list<Comment>(`${github.repoPath}/issues/${issue}/comments?per_page=100`);

const ownerComments = async (context: StageContext, issue: number) =>
  owned(await commentsOf(context, issue), context.policy.owner);

async function stageBrief(context: StageContext, job: JobState, given: Instructions) {
  const { github, issue, policy } = context;
  const bot = await github.botLogin();
  const comments = await commentsOf(context, job.issue);
  const report = comments.findLast((comment) => {
    const marker = comment.user?.login === bot ? readMarker(comment.body) : undefined;
    // Not a Gate's report or an answer's record, whose names have a dot.
    const stage = marker?.kind === "report" && !marker.stage.includes(".");
    return stage && marker.job === String(job.issue);
  });
  const owners = owned(comments, policy.owner);
  // A note given at one ticket's Build is no instruction to the Worker of another, or to a Fix.
  const { note } = job;
  const theirs =
    note?.ticket === undefined ||
    job.stage === "review" ||
    (job.stage === "build" && job.spec?.current?.number === note.ticket);
  const owner = note && theirs ? { note, fix: job.stage === "fix" } : undefined;
  return brief(issue, owners, report?.body, context.config, {
    ...given,
    ...(job.stage === "fix" && job.findings && { findings: job.findings }),
    ...(owner && { owner }),
    ...(job.redraft && { redraft: job.redraft }),
    ...(job.redo && { redo: job.redo }),
    ...(job.decisions && { decisions: job.decisions }),
  });
}

export type Chosen = Choice & { escalated?: true };

/** The Stages that a Worker does. */
export const isWorkerStage = (stage: StageName): stage is WorkerStage =>
  (WORKER_STAGES as readonly string[]).includes(stage);

/**
 * What the Worker of `stage` is run as. An Override label of the issue, as the poll that starts the
 * Stage read it, goes before the Policy and before Escalation.
 */
export function choose(
  policy: Policy,
  job: JobState,
  stage: WorkerStage,
  labels: string[],
): Chosen | Stop {
  const found = labels.flatMap((name) => {
    const choice = policy.overrides.get(name.toLowerCase());
    return choice ? [{ name, choice }] : [];
  });
  const [first, ...others] = found;
  if (first) {
    const same = ({ choice }: (typeof found)[number]) =>
      choice.model === first.choice.model &&
      choice.effort === first.choice.effort &&
      choice.agent === first.choice.agent;
    if (others.every(same)) return first.choice;
    const names = found.map(({ name }) => `\`${name}\``).join(", ");
    return {
      kind: "stop",
      why: `The issue has Override labels that disagree: ${names}. Leave one of them.`,
    };
  }
  const { escalation } = policy;
  const other = job.findings ? job.reviewFailures : job.watch?.round && job.watch.failures;
  const failures = (job.failed ? job.verifyFailures : other) ?? 0;
  // A redraft is no attempt of the loop.
  if (stage === "fix" && !job.redraft && escalation && failures >= escalation.after) {
    const { after: _, ...choice } = escalation;
    return { ...choice, escalated: true };
  }
  return policy[stage];
}

type Worked = Extract<Ended, { kind: "failed" | "rejected" | "stop" | "limit" | "interrupted" }>;

/** What a Worker is run with that also takes it up again. */
function workerOptions(context: StageContext, job: JobState, stage: WorkerStage, review?: Asked) {
  const round = stage === "fix" && !job.redraft ? job.watch?.round : undefined;
  return {
    ...(round && { items: round.items.map(({ id }) => id) }),
    ...(review && { review }),
    commitMessage: (message: string) => neutraliseCommit(publicText(message, context)),
    onStatus: context.onStatus,
    orcaBin: context.orcaBin,
    ...(context.workerPollMs !== undefined && { pollMs: context.workerPollMs }),
    signal: context.signal,
  };
}

type Asked = "findings" | "texts" | "split";

type Given = {
  failure?: Failure;
  review?: Asked;
  /** The ticket that a Build is of. */
  ticket?: number;
  /** The sub-issues as the Stage has read them. */
  listed?: SubIssue[];
};

function program(context: StageContext, agent: AgentName): Agent {
  // Never another agent in its place: the subscription's token would go with it.
  const program = context.agents[agent];
  if (!program) throw new Error(`there is no agent ${agent}`);
  return program;
}

async function startWorker(
  context: StageContext,
  job: JobState,
  stage: WorkerStage,
  given: Given,
): Promise<StageOutcome | { ended: Worked }> {
  const { policy, config, log, scriptLauncher } = context;
  const worktree = await worktreeOf(policy.checkout, job.branch);
  if (worktree === undefined) {
    return {
      ended: { kind: "stop", why: `The worktree of the branch \`${job.branch}\` is gone.` },
    };
  }
  await context.base.fetchBranch(job.base);
  const choice = context.choice;
  if (!choice) throw new Error(`no model was chosen for ${stage}`);
  if ("kind" in choice) return { ended: choice };
  if (choice.escalated) {
    log(`#${job.issue}: Escalation: the fix Worker is run as ${choice.model}`);
  }
  const agent = choice.agent ?? "claude";
  const run = program(context, agent);
  // A redraft is not the work of the Stage, so no skill of the Stage is needed for it.
  const skill = job.redraft ? undefined : await skillOf(context, stage);
  if (skill && "kind" in skill) return { ended: skill };
  const { failure, ticket } = given;
  let review: Instructions["review"];
  if (given.review && given.review !== "split") {
    const base = baseRef(job.base);
    const branch = `refs/heads/${job.branch}`;
    const found = await gitOk(["-C", policy.checkout, "merge-base", base, branch]);
    review = { base: found.trim() };
  }
  const round = stage === "fix" && !job.redraft ? job.watch?.round : undefined;
  const tickets =
    stage === "split" ? undefined : await ticketsOf(context, job, ticket, given.listed);
  if (tickets && "kind" in tickets) return { ended: tickets };
  return runStage({
    ...workerOptions(context, job, stage, given.review),
    jobDir: jobDir(context.configDir, job.issue),
    worktree,
    branch: job.branch,
    baseBranch: baseRef(job.base),
    brief: await stageBrief(context, job, {
      ...(failure && { failure }),
      ...(review && { review }),
      ...(skill && { skill }),
      ...(given.review === "split" && { split: true as const }),
      ...(tickets && { tickets }),
      ...(round && { watch: watchBrief(job, round) }),
    }),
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
    agent: run,
    onStart: (stageDir) =>
      context.onWorker({
        agent,
        model: choice.model,
        ...(choice.escalated && { escalated: true }),
        stageDir,
      }),
  });
}

/** Runs one Worker. What it did not end as "done" or "blocked" is how the Stage ended. */
async function runWorker(
  context: StageContext,
  job: JobState,
  stage: WorkerStage,
  given: Given = {},
): Promise<
  { ended: Worked } | { result: StageResult; commits: string[]; start: string; unseen?: true }
> {
  const { log } = context;
  const { failure } = given;
  const round = stage === "fix" && !job.redraft ? job.watch?.round : undefined;
  const { resume } = context;
  const outcome =
    resume === undefined
      ? await startWorker(context, job, stage, given)
      : await resumeStage(
          {
            ...workerOptions(context, job, stage, given.review),
            agent: program(context, job.running?.worker?.agent ?? "claude"),
          },
          resume,
        );
  if ("ended" in outcome) return outcome;
  if (outcome.notDeleted) log(`#${job.issue}: could not delete ${outcome.notDeleted}`);
  if (outcome.status !== "done" && outcome.ref) {
    log(`#${job.issue}: its commits are kept at ${outcome.ref}`);
  }
  if (outcome.status === "limit-hit") return { ended: { kind: "limit" } };
  if (outcome.status === "failed") {
    if (outcome.files) log(`#${job.issue}: its files are kept in ${outcome.files}`);
    if (outcome.reason === "interrupted") {
      const { unseen } = outcome;
      return { ended: { kind: "interrupted", ...(unseen && { unseen }) } };
    }
    const why = `The Worker failed: ${outcome.reason}.`;
    const { detail } = outcome;
    // A fix Worker that fails counts against its loop, unless it could not run at all, or it was
    // only to redraft texts.
    const ran = outcome.reason !== "error" && outcome.reason !== "launch";
    const fixing = stage === "fix" && !job.redraft && (failure || job.findings || round) && ran;
    if (!fixing) return { ended: { kind: "failed", why, detail } };
    const loop = failure ? "verify" : job.findings ? "review" : "watch";
    return { ended: { kind: "rejected", loop, why, detail } };
  }
  const { result, commits, start, unseen } = outcome;
  return { result, commits, start, ...(unseen && { unseen }) };
}

/** The round as the fix Worker reads it, with the logs that were saved for it. */
function watchBrief(job: JobState, round: Round): BriefWatch {
  const logs = round.checks.map(({ name, log }) => {
    let text = "(the log is no longer there)";
    try {
      text = readFileSync(log, "utf8");
    } catch {}
    return { name, text };
  });
  const redo = round.items.flatMap((item) => {
    const back = job.watch?.redo?.[item.key];
    return back ? [{ id: item.id, ...back }] : [];
  });
  const { items, conflict, markers } = round;
  return { items, logs, redo, conflict, markers };
}

/**
 * What a Worker asks for, which every Stage with one treats alike: its texts and its question. A
 * result, when "blocked", is how the Stage ended.
 */
function asked(context: StageContext, job: JobState, result: StageResult) {
  const { status, summary, question } = result;
  const texts = result.texts?.map((text) => ({
    ...text,
    text: publicText(text.text, context),
  }));
  // A redraft is over once the Worker has ended with texts. A question keeps it, and a failure.
  const redraft = job.redraft;
  const redrafted = redraft && { redrafted: true as const };
  const ended = ((): Ended | undefined => {
    if (status === "blocked") {
      if (texts) {
        delete job.redraft;
        return { kind: "ask", texts, blocked: summary, ...redrafted };
      }
      if (question) return { kind: "ask", question: publicQuestion(question, context) };
      // The summary of a redraft may tell of what the owner said: only the Gate shows it.
      const hidden = redraft && { public: "The Worker that was to redraft the texts is blocked." };
      return {
        kind: "stop",
        why: `The Worker is blocked.\n\n${summary}`,
        blocked: true,
        ...hidden,
      };
    }
    if (redraft && !texts) return { kind: "failed", why: "The Worker redrafted no text." };
    return undefined;
  })();
  return { ended, texts, redraft, redrafted };
}

/** Runs the Worker of Build or of Fix, and says how it ended. */
async function work(
  context: StageContext,
  job: JobState,
  stage: "build" | "fix",
  failure?: Failure,
  /** Of a Build of a spec. */
  ticket?: number,
  listed?: SubIssue[],
): Promise<Ended> {
  const ran = await runWorker(context, job, stage, {
    ...(failure && { failure }),
    ...(ticket !== undefined && { ticket }),
    ...(listed && { listed }),
  });
  if ("ended" in ran) return ran.ended;
  const { result, commits } = ran;
  const { summary } = result;
  // Until the ticket is built, these are unfinished work on the branch.
  if (job.spec && ticket !== undefined && commits.length > 0) {
    job.spec.partial = [...new Set([...(job.spec.partial ?? []), ticket])];
  }
  const { ended, texts, redraft, redrafted } = asked(context, job, result);
  if (ended) {
    // The next fix Worker still has its work to do, past what this one committed before it asked.
    if (stage === "fix" && commits.length > 0) job.rejectedAt = await tip(context, job);
    return ended;
  }
  // Once, a fix Worker with the owner's note may find nothing to change: the note may dismiss what
  // did not pass, or what there was to do is done already.
  const dismissed = stage === "fix" && job.note !== undefined && !job.note.had;
  const unchanged = commits.length === 0;
  // In Watch an answer can take no commit, and whatever is left as it was is counted there.
  const round = stage === "fix" && !redraft && !failure ? job.watch?.round : undefined;
  if (unchanged && !dismissed && !redraft && !round) {
    // Of a Worker whose end nobody saw it is not known why: the Stage just runs again.
    if (ran.unseen) return { kind: "interrupted", unseen: true };
    const why = "The Worker ended without a commit.";
    if (stage !== "fix" || !(failure || job.findings)) return { kind: "failed", why };
    return { kind: "rejected", loop: failure ? "verify" : "review", why };
  }
  delete job.redraft;
  const { watch } = job;
  if (stage === "fix" && !redraft && watch?.round) {
    watch.round.worked = true;
    const said = (result.answers ?? []).map(({ item, reply }) => [item, reply]);
    watch.answers = { ...watch.answers, ...Object.fromEntries(said) };
  }
  if (redraft?.blocked !== undefined) {
    return { kind: "ask", ...(texts && { texts }), blocked: redraft.blocked, ...redrafted };
  }
  // The next Review says whether the findings are fixed.
  if (stage === "fix" && !redraft) delete job.findings;
  const tookOut = job.note?.tookOut;
  const noted = job.note?.ticket === undefined || job.note.ticket === ticket;
  if (job.note && !redraft && noted) job.note.had = true;
  const sent = texts && { texts };
  // Its summary may tell of the texts the owner sent back, so it is not published.
  if (redraft) return { kind: "done", report: "The texts were redrafted.", ...sent, ...redrafted };
  const report = `${summary}\n\nCommits: ${commits.length}`;
  if (ticket === undefined) {
    // A Worker that changed nothing adds nothing to the description of the pull request.
    return { kind: "done", ...((!unchanged || tookOut) && { summary }), report, ...sent };
  }
  const spec = job.spec as Spec;
  spec.built.push(ticket);
  spec.partial = (spec.partial ?? []).filter((number) => number !== ticket);
  const left = spec.tickets.filter((number) => !spec.built.includes(number));
  const progress =
    `Ticket #${ticket} is built. Built: ${numbered(spec.built)}. ` +
    (left.length === 0 ? "No ticket is left." : `Next: #${left[0]}.`);
  const added = `${job.summary ?? ""}\n\n**Ticket #${ticket}:** ${summary}`.trim();
  return { kind: "done", summary: added, report: `${progress}\n\n${report}`, ...sent };
}

/** A fresh Worker reads the whole change of the Job. Only of a commit that passed Verify. */
async function review(context: StageContext, job: JobState): Promise<Ended> {
  const redrafting = job.redraft !== undefined;
  // A Worker that is taken up was started after these checks.
  const fresh = !redrafting && context.resume === undefined;
  if (fresh && (job.verified === undefined || (await tip(context, job)) !== job.verified)) {
    const report = "The branch is not at a commit that passed Verify, so Verify runs again.";
    return { kind: "done", report, next: "verify" };
  }
  // A Review of a spec is of all its tickets.
  let listed: SubIssue[] | undefined;
  if (fresh && job.spec) {
    const tickets = await currentTickets(context, job);
    if ("kind" in tickets) return tickets;
    if (tickets.order.length > 0) {
      return { kind: "done", report: "A ticket is not built yet.", next: "build" };
    }
    listed = tickets.all;
  }
  // What an earlier round found is not what this Review finds.
  if (!redrafting) delete job.findings;
  const ran = await runWorker(context, job, "review", {
    review: redrafting ? "texts" : "findings",
    ...(listed && { listed }),
  });
  if ("ended" in ran) return ran.ended;
  const { result, start } = ran;
  const { ended, texts, redraft, redrafted } = asked(context, job, result);
  if (ended) return ended;
  const sent = texts && { texts };
  if (redraft) {
    delete job.redraft;
    if (redraft.blocked !== undefined) {
      return { kind: "ask", ...sent, blocked: redraft.blocked, ...redrafted };
    }
    // The Review that asked for the texts is done: what it found still holds.
    const next = job.findings ? "fix" : job.reviewed === undefined ? "review" : "publish";
    return { kind: "done", report: "The texts were redrafted.", next, ...sent, ...redrafted };
  }
  // Published here and given to the fix Worker: without the folders of this machine.
  const findings = (result.findings ?? []).map(({ problem, file, line }) => ({
    problem: publicText(problem, context),
    ...(file !== undefined && { file: publicText(file, context) }),
    ...(line !== undefined && { line }),
  }));
  const commit = `\`${start.slice(0, 7)}\``;
  // The verdict ends what the owner's note was for, and any failure of Verify before it.
  delete job.note;
  delete job.failed;
  if (findings.length === 0) {
    job.reviewed = start;
    return { kind: "done", report: `No open findings on commit ${commit}.`, ...sent };
  }
  delete job.reviewed;
  job.findings = findings;
  job.rejectedAt = start;
  const count = findings.length === 1 ? "1 open finding" : `${findings.length} open findings`;
  const why = `The Review has ${count} on commit ${commit}.`;
  const list = publicFindings(findings, context.policy.repository);
  return {
    kind: "rejected",
    loop: "review",
    verdict: true,
    why,
    public: `${why}\n\n${list}`,
    detail: findingsText(findings),
    report: `${why}\n\n${list}`,
    ...sent,
  };
}

const publicQuestion = (asked: Question, context: StageContext): Question => ({
  question: publicText(asked.question, context),
  options: asked.options.map((option) => publicText(option, context)),
  recommended: asked.recommended,
  why: publicText(asked.why, context),
});

/** A spec stays in Build until every ticket is built. */
const afterBuild = ({ spec }: JobState): StageName =>
  spec?.tickets.some((number) => !spec.built.includes(number)) ? "build" : "verify";

/** One Worker for the ticket that is next, or for the whole issue when it is no spec. */
async function build(context: StageContext, job: JobState): Promise<Ended> {
  const ended = await buildTicket(context, job);
  return ended.kind === "done" ? { ...ended, next: ended.next ?? afterBuild(job) } : ended;
}

async function buildTicket(context: StageContext, job: JobState): Promise<Ended> {
  const { spec } = job;
  // A redraft is about texts, of whatever ticket asked for them.
  if (!spec || job.redraft) return work(context, job, "build");
  // Of a Worker that is taken up, the ticket is the one it was given.
  if (context.resume !== undefined && spec.current) {
    const { number } = spec.current;
    return ofTicket(await work(context, job, "build", undefined, number), number);
  }
  // Until one is chosen, a Gate is about no ticket.
  delete spec.current;
  const tickets = await currentTickets(context, job);
  if ("kind" in tickets) return tickets;
  const next = tickets.order[0];
  if (!next) return { kind: "done", report: "Every ticket is built." };
  const { number, title } = next;
  spec.current = { number, title };
  const ended = await work(context, job, "build", undefined, number, tickets.all);
  return ofTicket(ended, number);
}

/** Says of which ticket a Build did not end well. */
function ofTicket(ended: Ended, ticket: number): Ended {
  if (ended.kind !== "failed" && ended.kind !== "stop") return ended;
  const head = `Ticket #${ticket}. `;
  const hidden =
    ended.kind === "stop" && ended.public !== undefined ? { public: head + ended.public } : {};
  return { ...ended, why: head + ended.why, ...hidden };
}

/** How much of a command's output the fix Worker is given. */
const OUTPUT_FOR_FIX = 32 * 1024;

async function fix(context: StageContext, job: JobState): Promise<Ended> {
  // Only texts are asked of it; a failure on record is for the Verify that follows.
  if (job.redraft) return work(context, job, "fix");
  const noteWaits = job.note !== undefined && !job.note.had;
  const { watch } = job;
  // What is to be done was settled before a Worker that is taken up was started.
  if (context.resume === undefined) {
    const round = watch?.round && !watch.round.worked;
    if (!job.failed && !job.findings && !noteWaits && !round) {
      return { kind: "done", report: "No failure is on record.", next: "verify" };
    }
    // A fix Worker's commits can be on the branch although maromflow stopped before it saved that.
    if (!noteWaits && (await movedOn(context, job))) {
      delete job.findings;
      const report = "The branch has commits after the one that did not pass, so Verify runs.";
      return { kind: "done", report, next: "verify" };
    }
    if (job.note?.takeOut) await takeOutWorkflows(context, job, job.note.takeOut);
  }
  let failure: Failure | undefined;
  if (job.failed) {
    const { command, how, output } = job.failed;
    let text = "(it is no longer there)";
    try {
      text = outputTail(readFileSync(output, "utf8"), OUTPUT_FOR_FIX);
    } catch {}
    failure = { command, how, output: text };
  }
  const why = failure
    ? "after a failed check"
    : job.findings
      ? "after the Review"
      : watch?.round
        ? "in Watch"
        : "at the owner's request";
  const ended = await work(context, job, "fix", failure);
  // The description of the pull request starts with Build's, which is no longer the whole truth.
  if (ended.kind === "done" && ended.summary !== undefined) {
    ended.summary = `${job.summary ?? ""}\n\n**Changed ${why}:** ${ended.summary}`;
  }
  return ended;
}

/** Whether the branch is past the commit that last did not pass. */
async function movedOn(context: StageContext, job: JobState): Promise<boolean> {
  const { rejectedAt } = job;
  if (rejectedAt === undefined) return false;
  const now = await tip(context, job);
  const args = ["-C", context.policy.checkout, "merge-base", "--is-ancestor", rejectedAt, now];
  return now !== rejectedAt && (await gitAsk(args));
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
  const ended = await runVerify(context, job);
  // Of a Job in Watch only Verify stands before the push: its Review is over.
  // A fix is more than a merge of the base, so its notice rings again.
  if (ended.kind === "rejected") delete job.watch?.quiet;
  return ended.kind === "done" && job.watch ? { ...ended, next: "publish" } : ended;
}

async function runVerify(context: StageContext, job: JobState): Promise<Ended> {
  const { install, verify: command, localPorts } = context.config;
  if (install === undefined && command === undefined) {
    job.verified = await tip(context, job);
    delete job.failed;
    return { kind: "done", report: "No verify command." };
  }
  const checked = await check(context, job, {
    ...(install !== undefined && { install }),
    ...(command !== undefined && { verify: command, localPorts }),
  });
  if (checked.ended === "interrupted") return { kind: "interrupted" };
  if (checked.failed) {
    job.failed = checked.failed;
    job.rejectedAt = checked.commit;
    const { step, how, output } = checked.failed;
    // The output stays here: it can hold what must not be public.
    const why = `The ${step} command ${how}.`;
    return { kind: "rejected", loop: "verify", why, detail: `see ${output}`, output, report: why };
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
  if (job.watch) return update(context, job);
  if (job.verified === undefined || (await tip(context, job)) !== job.verified) {
    const report = "The branch is not at a commit that passed Verify, so Verify runs again.";
    return { kind: "done", report, next: "verify" };
  }
  if (job.reviewed !== job.verified) {
    return { kind: "done", report: "The commit has no Review yet.", next: "review" };
  }
  const { spec } = job;
  // Whatever led here: a spec of which nothing is built is never published.
  if (spec && spec.built.length === 0 && spec.tickets.every((n) => spec.built.includes(n))) {
    return { kind: "stop", why: "The Job is a spec, and no ticket of it is built." };
  }
  if (spec) {
    const tickets = await currentTickets(context, job);
    if ("kind" in tickets) return tickets;
    if (tickets.order.length > 0) {
      return { kind: "done", report: "A ticket is not built yet.", next: "build" };
    }
  }
  await context.outbox.push(job.verified, context.signal);
  // A push sends nothing when the branch on GitHub is ahead of the commit.
  const { github } = context;
  const path = job.branch.split("/").map(encodeURIComponent).join("/");
  const found = await github.request<{ object: { sha: string } }>(
    "GET",
    `${github.repoPath}/git/ref/heads/${path}`,
  );
  if (found.object.sha !== job.verified) {
    const [there, here] = [found.object.sha, job.verified].map((sha) => `\`${sha.slice(0, 7)}\``);
    return {
      kind: "stop",
      why:
        `The branch \`${job.branch}\` on GitHub is at commit ${there}, not at ${here}, which ` +
        "passed Verify and the Review. It holds commits that maromflow has not checked, and " +
        "maromflow takes none of them in and never force-pushes. Set the branch on GitHub back " +
        `to ${here}, or merge those commits into the branch in the Job's worktree so that they ` +
        "are verified and reviewed. Then answer `retry`.",
    };
  }
  const request = {
    stage: "publish",
    attempt: job.attempt,
    // GitHub's limit for a title is 256, and neutralising adds characters.
    title: context.issue.title.slice(0, 200),
    body: publicText(`${job.summary ?? ""}${unfinishedNote(job)}`, context),
    // Every ticket that is built and still a ticket of the spec.
    closes: [job.issue, ...(job.spec?.built ?? []).filter((n) => job.spec?.tickets.includes(n))],
  };
  const pull = await context.outbox.openDraftPullRequest(request, context.signal);
  const watch = {
    pull: pull.number,
    url: pull.url,
    title: context.issue.title.slice(0, 200),
    head: job.verified,
    since: context.now(),
    handled: {},
    tried: [],
  };
  // A pull request that is closed already is the Router's to see at the next look.
  const risk = pull.state === "open" ? await checkRisk(context, job, watch) : "";
  // Only now: a stop before this has Publish run anew, which finds the pull request.
  job.watch = watch;
  return { kind: "done", report: `Draft pull request: ${pull.url}${risk}` };
}

/** Says in the pull request what its branch holds of tickets that it does not close. */
function unfinishedNote({ spec }: JobState): string {
  const left = spec ? unfinished(spec) : [];
  if (left.length === 0) return "";
  return (
    `\n\n**Unfinished:** the branch holds commits for ${numbered(left)}, which left the spec ` +
    "before its Build was done."
  );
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
  split: { title: "Split", run: split, next: "build" },
  build: { title: "Build", run: build, next: "verify" },
  verify: { title: "Verify", run: verify, next: "review" },
  review: { title: "Review", run: review, next: "publish" },
  fix: { title: "Fix", run: fix, next: "verify" },
  publish: { title: "Publish", run: publish, next: "watch" },
  // The Router looks at the pull request itself, once each poll; no Stage runs.
  watch: {
    title: "Watch",
    run: async () => ({ kind: "done", report: "Nothing to do.", next: "watch" }),
    next: "watch",
  },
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
