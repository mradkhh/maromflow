/**
 * Watch: looks at a Job's pull request once each poll, collects all that is open, and sets the Job
 * to what that takes. It runs no Worker itself.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeDrafts, unedited } from "../gate/drafts.ts";
import { plain } from "../gate/text.ts";
import { gitAsk, gitOk } from "../outbox/git.ts";
import { advanceBranch, openRepo } from "../worker/clone.ts";
import { splitText } from "../worker/split.ts";
import { baseRef } from "./base.ts";
import { explain, isRateLimit, isTokenError, isTransient } from "./errors.ts";
import { dropFolders } from "./folders.ts";
import { closeGate, openGate, sayWaiting } from "./gate.ts";
import { closeNotice, openNotice } from "./notice.ts";
import { publicText, type StageContext, worktreeOf } from "./stages.ts";
import { type Gate, type JobState, jobDir, type StageName, saveJob } from "./state.ts";
import { checkLog, type FailedCheck, readCi } from "./watch-ci.ts";
import { readComments } from "./watch-items.ts";
import { mergeBase } from "./watch-merge.ts";
import { moveHead } from "./watch-push.ts";
import type { Item, WatchState } from "./watch-state.ts";

export type WatchContext = Pick<
  StageContext,
  "configDir" | "policy" | "config" | "github" | "base" | "outbox" | "orcaBin" | "log" | "now"
>;

/** How long CI may take before the owner is asked to look. */
const LATE_MS = 24 * 60 * 60_000;

/** At most as many logs as a fix Worker can work through. */
const MAX_LOGS = 10;

type Pull = {
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  /** Null while GitHub has not worked it out. */
  mergeable: boolean | null;
  mergeable_state: string;
  head: { sha: string };
  base: { ref: string };
};

const readPull = ({ github }: Pick<StageContext, "github">, number: number) =>
  github.poll<Pull>(`${github.repoPath}/pulls/${number}`);

/** Whether the Job is in Watch with nothing to do but to be looked at. */
export const isIdle = (job: JobState) =>
  job.stage === "watch" &&
  !job.report &&
  !job.outgoing?.length &&
  !job.pending &&
  !job.blocked &&
  !job.redraft &&
  !job.creating;

/** Sets the Job to work on, with fresh counts for the Stage. */
function toStage(job: JobState, stage: StageName): void {
  job.stage = stage;
  job.attempt = job.runs?.[stage] ?? 0;
  job.failures = 0;
  delete job.notBefore;
}

async function stop(
  context: WatchContext,
  job: JobState,
  why: string,
  more: { detail?: string; noNote?: true } = {},
): Promise<void> {
  const { configDir, policy, log } = context;
  await closeNotice(context, job);
  delete job.watch?.quiet;
  toStage(job, "watch");
  const gate = openGate(configDir, job, {
    ...more,
    why,
    title: job.watch?.title ?? "",
    worktree: await worktreeOf(policy.checkout, job.branch),
    checkout: policy.checkout,
  });
  sayWaiting(job, gate, why, (text) => publicText(text, context));
  log(`#${job.issue}: Watch stops at a Gate`);
}

/** The drafts of a Gate, each with the text that was written to it. */
const written = (gate: Gate) =>
  gate.kind === "outbound-text"
    ? gate.texts.map(({ file, text }) => ({ file, text }))
    : gate.kind === "ticket-split"
      ? [{ file: gate.file, text: splitText(gate.tickets) }]
      : [];

/**
 * Ends the Job. What it must still put away is saved with it, and put away after: a Router that is
 * killed in between does the rest at its next start. Nothing of the worktree or branch is touched.
 */
async function finishJob(
  context: WatchContext,
  job: JobState,
  status: "done" | "stopped",
  report?: { stage: string; text: string },
): Promise<void> {
  const open = [job.gate, job.hold?.gate].filter((gate) => gate !== undefined);
  job.status = status;
  // Of a dropped Job, what the owner has edited stays: nothing of it was sent.
  const drafts = open
    .flatMap(written)
    .filter(({ file, text }) => status === "done" || unedited(file, text))
    .map(({ file }) => file);
  job.ending = { ...(job.gate && { gate: job.gate }), drafts };
  delete job.gate;
  delete job.hold;
  delete job.report;
  delete job.pending;
  delete job.outgoing;
  delete job.creating;
  delete job.blocked;
  delete job.redraft;
  if (report) job.unsent = [...(job.unsent ?? []), { ...report, attempt: 1 }];
  saveJob(context.configDir, job);
  await tidy(context, job);
}

/** Closes the Gate and the notice of a Job that is over, and deletes its drafts and folders. */
export async function tidy(context: WatchContext, job: JobState): Promise<void> {
  const { configDir, orcaBin, policy } = context;
  if (!job.ending) return;
  const { gate, drafts } = job.ending;
  if (gate) await closeGate(orcaBin, configDir, policy.checkout, job.issue, gate);
  await closeNotice(context, job);
  await removeDrafts(drafts);
  await dropFolders(context, job);
  delete job.ending;
  saveJob(configDir, job);
}

/** The Job is over: its pull request is merged or closed. `head`: as it was then. */
export async function endJob(
  context: WatchContext,
  job: JobState,
  how: "merged" | "closed",
  head?: string,
): Promise<void> {
  const watch = job.watch as WatchState;
  context.github.forget(watch.head);
  watch.ended = how;
  // Only a merge lets the worktree and the branch go.
  if (how === "merged") job.cleanup = { head: head ?? watch.head };
  const text = `**maromflow** Watch: the pull request was ${how}. The Job is over.`;
  await finishJob(context, job, "done", { stage: "watch.end", text });
  context.log(`#${job.issue}: the pull request is ${how}; the Job is done`);
}

/**
 * The issue is closed, or gone. A merge closes it too, so the pull request is asked first. Of a
 * Job that is dropped the worktree and the branch stay.
 */
export async function dropJob(context: WatchContext, job: JobState, gone: boolean): Promise<void> {
  if (job.watch) {
    const pull = await readPull(context, job.watch.pull);
    if (pull.state === "closed") {
      return endJob(context, job, pull.merged ? "merged" : "closed", pull.head.sha);
    }
  }
  const text = "**maromflow** The issue is closed. The Job is dropped; its branch stays.";
  // Nothing can be written on an issue that is deleted or moved away.
  await finishJob(context, job, "stopped", gone ? undefined : { stage: "drop.end", text });
  context.log(`#${job.issue}: the issue is ${gone ? "gone" : "closed"}; the Job is dropped`);
}

/** Tells a running Stage when the pull request is merged or closed. */
export async function watchPull(context: StageContext, job: JobState) {
  const { pull } = job.watch as WatchState;
  const stopped = new AbortController();
  let how: { how: "merged" | "closed"; head: string } | undefined;
  const ask = async () => {
    const found = await readPull(context, pull);
    if (found.state !== "closed") return;
    how = { how: found.merged ? "merged" : "closed", head: found.head.sha };
    stopped.abort();
  };
  // What fails here is met by the Stage itself, or by the next poll.
  await ask().catch(() => {});
  const timer = setInterval(() => ask().catch(() => {}), context.policy.pollMs);
  return { signal: stopped.signal, ended: () => how, stop: () => clearInterval(timer) };
}

/** One look at the pull request. `listed`: the issue is open with the entry label. */
export async function look(context: WatchContext, job: JobState, listed: boolean): Promise<void> {
  const watch = job.watch as WatchState;
  const { configDir, policy } = context;
  // A look that changes nothing writes nothing: it is made every poll, for days.
  const before = JSON.stringify(job);
  try {
    const pull = await readPull(context, watch.pull);
    if (pull.state === "closed") {
      const how = pull.merged ? "merged" : "closed";
      return await endJob(context, job, how, pull.head.sha);
    }
    // Without its label, or at a Gate, nothing of the Job runs.
    if (!listed || job.gate || job.hold || !isIdle(job)) return;
    await act(context, job, watch, pull);
    delete watch.errors;
  } catch (error) {
    // About GitHub as a whole: the next poll tries again, and nothing is counted.
    if (isRateLimit(error) || isTokenError(error) || isTransient(error)) throw error;
    watch.errors = (watch.errors ?? 0) + 1;
    context.log(`#${job.issue}: Watch: ${explain(error)}`);
    if (watch.errors >= policy.attempts && !job.gate && job.status === "open") {
      delete watch.errors;
      await stop(context, job, "maromflow could not watch the pull request.", {
        detail: explain(error),
        noNote: true,
      });
    }
  }
  if (JSON.stringify(job) !== before) saveJob(configDir, job);
}

async function act(
  context: WatchContext,
  job: JobState,
  watch: WatchState,
  pull: Pull,
): Promise<void> {
  const { policy, github, base } = context;
  const { checkout } = policy;
  const isAncestor = (ancestor: string, of: string) =>
    gitAsk(["-C", checkout, "merge-base", "--is-ancestor", ancestor, of]);
  /** To work: what the notice says no longer holds. */
  const work = async (stage: StageName) => {
    await closeNotice(context, job);
    delete watch.green;
    toStage(job, stage);
  };
  const short = (sha: string) => `\`${sha.slice(0, 7)}\``;

  if (pull.base.ref !== job.base) {
    const why =
      `The pull request now goes into another branch than \`${job.base}\`. ` +
      "Set its base back, then answer `retry`.";
    return stop(context, job, why, { noNote: true });
  }
  const worktree = await worktreeOf(checkout, job.branch);
  if (worktree === undefined) {
    const why = `The worktree of the branch \`${job.branch}\` is gone.`;
    return stop(context, job, why, { noNote: true });
  }

  // The branch: what others pushed is taken in when it only adds to what maromflow has.
  const remote = await base.fetchBranch(job.branch);
  const tip = (await gitOk(["-C", checkout, "rev-parse", `refs/heads/${job.branch}`])).trim();
  if (remote !== watch.head) {
    const onTop = await isAncestor(watch.head, remote);
    const arrived = onTop && (await isAncestor(remote, tip));
    if (!arrived && !(onTop && (await isAncestor(tip, remote)))) {
      const why =
        `The branch \`${job.branch}\` on GitHub is at commit ${short(remote)}, which does not ` +
        `follow ${short(tip)} of the Job: it was rewritten, or both have new commits. maromflow ` +
        "never force-pushes. Bring the two together in the Job's worktree, or set the branch on " +
        "GitHub back, then answer `retry`.";
      return stop(context, job, why, { noNote: true });
    }
    if (!arrived) {
      // Only who may write to the repository can push to it.
      await advanceBranch(await openRepo(worktree, job.branch, baseRef(job.base)), remote);
      // The counts stay: a bot that pushes after each fix would else make the loop endless.
      delete watch.quiet;
    }
    moveHead(context, watch, remote);
    if (!arrived) return work("verify");
  }
  // Commits that are not pushed, or a commit that has not passed Verify.
  if (tip !== watch.head || job.verified !== tip) {
    if (await isAncestor(watch.head, tip)) return work("verify");
    const why =
      `The branch \`${job.branch}\` in the Job's worktree no longer holds the commit ` +
      `${short(watch.head)} that is on GitHub. Put it back, then answer \`retry\`.`;
    return stop(context, job, why, { noNote: true });
  }
  // GitHub has not seen the push yet.
  if (pull.head.sha !== watch.head) return;

  const found = await readCi(github, watch.head, job.base);
  // Checks can appear some time after a push.
  const early = found.none && context.now() - watch.since < policy.ciWaitMs;
  // The base: merged on a conflict, or when GitHub says that a branch must be up to date. The
  // latter only once CI has ended, or a busy base would never let it end.
  const behind = pull.mergeable_state === "behind";
  let conflict: string | undefined;
  let conflictFiles: string[] = [];
  let merged = false;
  if (pull.mergeable === false || (behind && !found.pending && !early)) {
    const head = await base.fetchBranch(job.base);
    if (!(await isAncestor(head, tip))) {
      const files = await mergeBase({
        checkout,
        worktree,
        branch: job.branch,
        base: baseRef(job.base),
        message: `Merge branch '${job.base}' into ${job.branch}`,
      });
      if (files) [conflict, conflictFiles] = [head, files];
      else merged = true;
    }
  }

  const ci = merged ? undefined : found;
  const { items, ignored } = await readComments(context, watch);
  watch.ignored = ignored;
  const done = ci && !ci.pending;
  // All green: what failed before is fixed.
  if (done && ci.failed.length === 0) {
    watch.tried = watch.tried.filter((key) => !key.startsWith("check:"));
  }
  // A failed check waits for the others, so that one fix Worker gets them all.
  if (items.length > 0 || conflict !== undefined || (done && ci.failed.length > 0)) {
    await closeNotice(context, job);
    const open = { items, checks: ci?.failed ?? [], conflict, conflictFiles };
    return startRound(context, job, watch, open);
  }
  if (merged) {
    // The notice that follows says nothing new.
    if (watch.notice) watch.quiet = true;
    return work("verify");
  }
  if (!ci || ci.pending || ci.failed.length > 0) {
    delete watch.green;
    if (ci?.failed.length) await closeNotice(context, job);
    if (ci?.pending && !watch.late && context.now() - watch.since > LATE_MS) {
      watch.late = true;
      const why =
        `CI has not ended a day after the commit was pushed. Waiting for: ${ci.waiting.join("; ")}. ` +
        "Look at it on GitHub, then answer `retry`: maromflow goes on waiting, and does not ask " +
        "again for this commit.";
      return stop(context, job, why, { noNote: true });
    }
    return;
  }
  if (ci.stuck.length > 0) {
    const why =
      `CI ended in a way that no Worker can fix: ${ci.stuck.join("; ")}. Run the check again or ` +
      "approve it on GitHub, then answer `retry`.";
    return stop(context, job, why, { noNote: true });
  }
  if (pull.mergeable !== true || behind || early) return;
  // Some appear only when others have ended, so green counts when it is seen twice.
  if (watch.green !== ci.seen) {
    watch.green = ci.seen;
    return;
  }

  delete watch.failures;
  watch.tried = [];
  job.verifyFailures = 0;
  if (pull.draft) {
    // Turned back into a draft by the owner: it is left so, and no notice says it is ready.
    if (watch.marked) return closeNotice(context, job);
    await context.outbox.markReady();
    watch.marked = true;
    return;
  }
  watch.marked = true;
  if (await openNotice(context, job)) {
    context.log(`#${job.issue}: the pull request is merge-ready`);
  }
}

async function startRound(
  context: WatchContext,
  job: JobState,
  watch: WatchState,
  open: {
    items: Item[];
    checks: FailedCheck[];
    conflict: string | undefined;
    conflictFiles: string[];
  },
): Promise<void> {
  const { configDir, policy, github } = context;
  const { items, conflict } = open;
  const checks = open.checks.slice(0, MAX_LOGS);
  const named = (item: Item) => `${item.key}@${item.upTo}`;
  const keys = [
    ...checks.map(({ name }) => `check:${name}`),
    ...(conflict === undefined ? [] : [`conflict:${conflict}`]),
  ];
  // What the owner says anew starts the count afresh.
  const fresh = items.some((item) => item.fromOwner && !watch.tried.includes(named(item)));
  if (fresh) {
    delete watch.failures;
    watch.tried = [];
  }
  // An answer that the owner sent back is no failure.
  // It is exempt for one round: a Worker that never answers it would else run for ever.
  const exempt = (item: Item) =>
    watch.redo?.[item.key]?.exempted === undefined && watch.redo?.[item.key] !== undefined;
  const answerable = items.filter((item) => !exempt(item)).map(named);
  if ([...keys, ...answerable].some((key) => watch.tried.includes(key))) {
    watch.failures = (watch.failures ?? 0) + 1;
  }
  watch.tried = [...new Set([...watch.tried, ...keys, ...answerable])];
  for (const item of items) {
    const back = watch.redo?.[item.key];
    if (back) back.exempted = true;
  }
  const cut = items.filter((item) => item.cut).map((item) => item.key);
  if (cut.length > 0) watch.cut = [...new Set([...(watch.cut ?? []), ...cut])];
  delete watch.quiet;

  const folder = join(jobDir(configDir, job.issue), "watch");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const logs = [];
  for (const [index, check] of checks.entries()) {
    const log = join(folder, `ci-${index + 1}.log`);
    writeFileSync(log, await checkLog(github, check), { mode: 0o600 });
    logs.push({ name: check.name, log });
  }
  const { conflictFiles } = open;
  watch.round = {
    items,
    checks: logs,
    ...(conflict !== undefined && { conflict, conflictFiles }),
  };
  delete watch.answers;
  delete watch.landing;
  delete watch.green;
  delete job.rejectedAt;
  delete job.failed;
  delete job.findings;
  if (job.note?.had) delete job.note;

  const failures = watch.failures ?? 0;
  const limit = policy.escalation ? policy.escalation.after + 1 : policy.attempts;
  if (failures >= limit) {
    const left = [
      ...checks.map(({ name }) => `the check ${plain(name, 100)} fails`),
      ...(conflict === undefined ? [] : ["the base branch does not merge"]),
      ...(items.length > 0 ? [`${items.length} comments are open`] : []),
    ];
    const why = `The Watch loop failed ${failures} times: ${left.join("; ")}.`;
    return stop(context, job, why);
  }
  context.log(`#${job.issue}: Watch: a fix Worker is to deal with what is open`);
  toStage(job, "fix");
}
