/** The push of a round of Watch: the verified commit, the risk label and the answers. */
import { gitAsk, gitOk, git as gitRun } from "../outbox/git.ts";
import { baseRef } from "./base.ts";
import { matchesPath } from "./risk.ts";
import { type Ended, publicText, type StageContext } from "./stages.ts";
import type { JobState, Outgoing } from "./state.ts";
import type { Item, Round, WatchState } from "./watch-state.ts";

const MAX_RISK_FILES = 50;

/** Labels a risky change, and says for the Stage report what came of it. */
export async function checkRisk(
  context: StageContext,
  job: JobState,
  watch: WatchState,
): Promise<string> {
  const { config, policy, outbox } = context;
  const { risk } = config;
  delete watch.risk;
  delete watch.ruled;
  if (!risk) return "";
  watch.ruled = true;
  await context.base.fetchBranch(job.base);
  // Against where the branch left the base, so that what a merge brought is not the Job's change.
  const range = `${baseRef(job.base)}...${watch.head}`;
  const diff = ["diff", "--name-only", "--no-renames", "-z", range];
  const changed = (await gitOk(["-C", policy.checkout, ...diff])).split("\0").filter(Boolean);
  const files = changed.filter((file) => risk.paths.some((pattern) => matchesPath(pattern, file)));
  if (files.length === 0) return "";
  // Not once it is to stop: the next Publish sets it.
  const { missing } = await outbox.labelPullRequest(risk.label, context.signal);
  watch.risk = {
    label: risk.label,
    files: files.slice(0, MAX_RISK_FILES),
    ...(missing && { missing }),
  };
  return missing
    ? `\n\nRisky change. The repository has no label \`${risk.label}\`, so none was set.`
    : `\n\nRisky change: labelled \`${risk.label}\`.`;
}

/** Where GitHub's branch is now; what was known of the commit before holds no more. */
export function moveHead(
  { github, now }: Pick<StageContext, "github" | "now">,
  watch: WatchState,
  head: string,
): void {
  // The answers kept for the old commit are not asked for again.
  github.forget(watch.head);
  watch.head = head;
  watch.since = now();
  delete watch.green;
  delete watch.late;
}

const MARKER = /^(<{7}|>{7}|\|{7})( |$)/gm;

/**
 * The conflicting files of the round that hold more lines of conflict markers at `commit` than
 * on either side of the merge, as a file may hold such lines by itself.
 */
async function markers(
  { policy }: StageContext,
  watch: WatchState,
  commit: string,
): Promise<string[]> {
  const { conflict, conflictFiles = [] } = watch.round ?? {};
  const count = async (at: string, file: string) => {
    const read = await gitRun(["-C", policy.checkout, "cat-file", "blob", `${at}:${file}`]);
    return read.code === 0 ? (read.stdout.match(MARKER)?.length ?? 0) : 0;
  };
  if (conflict === undefined) return [];
  const found = [];
  for (const file of conflictFiles) {
    const now = await count(commit, file);
    if (now === 0) continue;
    const before = Math.max(await count(conflict, file), await count(watch.head, file));
    if (now > before) found.push(file);
  }
  return found;
}

/** Queues what the fix Worker answered: the owner's at once, the rest for a Gate. */
function queueAnswers(context: StageContext, job: JobState, watch: WatchState): number {
  const { items = [] } = watch.round ?? {};
  const answered = items.filter(({ id }) => watch.answers?.[id] !== undefined);
  const owners: Outgoing[] = [];
  const others: (Pick<Outgoing, "target" | "text" | "reason"> & { item: Item })[] = [];
  for (const item of answered) {
    const text = publicText(watch.answers?.[item.id] as string, context);
    const about = { target: watch.pull, text, reason: "An answer to a comment.", item };
    // Sent back once, it is read again before it goes, whoever it answers.
    if (item.owners && !watch.redo?.[item.key]) {
      const stage = `watch.${item.kind}-${item.upTo}`;
      owners.push({ ...about, from: "publish", stage, attempt: 1 });
      watch.handled[item.key] = item.upTo;
    } else {
      others.push(about);
    }
  }
  job.outgoing = [...(job.outgoing ?? []), ...owners];
  if (others.length > 0) job.pending = { stage: "publish", attempt: job.attempt, texts: others };
  return answered.length;
}

/** What Publish is for a Job that has its pull request. */
export async function update(context: StageContext, job: JobState): Promise<Ended> {
  const watch = job.watch as WatchState;
  const { policy, outbox } = context;
  const git = ["-C", policy.checkout];
  const tip = (await gitOk([...git, "rev-parse", `refs/heads/${job.branch}`])).trim();
  const { verified } = job;
  if (verified === undefined || tip !== verified) {
    const report = "The branch is not at a commit that passed Verify, so Verify runs again.";
    return { kind: "done", report, next: "verify" };
  }
  const marked = await markers(context, watch, verified);
  if (marked.length > 0) {
    const round = watch.round as Round;
    round.markers = marked;
    delete round.worked;
    delete job.rejectedAt;
    const names = marked.map((file) => `\`${publicText(file, context)}\``).join(", ");
    const why = `Conflict markers are still in ${names}.`;
    return { kind: "rejected", loop: "watch", why, report: `${why} Nothing was pushed.` };
  }
  const remote = await context.base.fetchBranch(job.branch);
  if (!(await gitAsk([...git, "merge-base", "--is-ancestor", remote, verified]))) {
    const report = "The branch on GitHub has commits that this one lacks, so nothing was pushed.";
    return { kind: "done", report, next: "watch" };
  }
  await outbox.push(verified, context.signal);
  // Said by what this push was for, so that it reads the same when the Router sends it again.
  const news = watch.head !== verified;
  if (news) moveHead(context, watch, verified);
  const risk = await checkRisk(context, job, watch);
  const count = queueAnswers(context, job, watch);
  delete watch.round;
  delete watch.answers;
  // A note is for the work of one round; without a Review nothing else ends it.
  if (job.note?.had) delete job.note;
  const pushed = news ? `Pushed commit \`${verified.slice(0, 7)}\`.` : "Nothing new to push.";
  const answers = count > 0 ? ` Answers to comments: ${count}.` : "";
  return { kind: "done", report: `${pushed}${answers}${risk}`, next: "watch" };
}
