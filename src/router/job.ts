/**
 * Takes one Job as far as it can go now: what its last Stage left to send, then, if it may, one
 * Stage and what that one leaves.
 */
import { randomUUID } from "node:crypto";
import { kindName } from "../gate/text.ts";
import { OutboxRefusal, UnresolvedThread, UnseenTicket } from "../outbox/index.ts";
import { orcaRunning } from "../worker/orca.ts";
import { ask, openPendingGate } from "./ask.ts";
import type { Clock } from "./clock.ts";
import { explain, isRateLimit, isTokenError, isTransient } from "./errors.ts";
import { dropFolders } from "./folders.ts";
import { noteTried, openGate, type Stopped, sayWaiting } from "./gate.ts";
import { type Outcome, record } from "./ledger.ts";
import { sendOutgoing } from "./outgoing.ts";
import { type Ended, publicText, STAGES, type StageContext, worktreeOf } from "./stages.ts";
import { type Gate, type JobState, saveJob } from "./state.ts";
import { numbered } from "./tickets.ts";
// One Job's work may meet an outage this often while polling still works, before the Job stops at a
// Gate. With the growing waits that is some eight hours.
import { MAX_OUTAGE_WAIT_MS, MAX_OUTAGES } from "./unsent.ts";
import { endJob, isIdle, watchPull } from "./watch.ts";

/** How often a ticket that is not seen is looked for again before the owner is asked. */
const MAX_LOOKS = 3;

export interface Turn {
  /** Whether a Stage may be run. Without it only what needs no Stage is done. */
  run: boolean;
  /** GitHub has asked to be left alone: nothing is sent now. */
  held: () => boolean;
  /** Pauses the subscription. True when a limit window reads nearly full. */
  limitHit: () => boolean;
  /** The Ledger cannot be written; the Job goes on without its entry. */
  ledgerFailed: (error: unknown) => void;
  /** Whether the Stage's model is on a server of this machine that does not answer. */
  serverDown: () => Promise<boolean>;
}

/**
 * With `given.resume` the Stage whose Worker an earlier run started is taken up first, whatever the
 * Job waits for meanwhile: the Worker must not be left on its own.
 *
 * "finished": the Job needs no Stage now: it is done or stopped, or waits for the owner. "ready":
 * it needs one. "wait": it goes on at a later poll.
 */
export async function advanceJob(
  given: Omit<StageContext, "onWorker">,
  job: JobState,
  clock: Clock,
  turn: Turn,
): Promise<"finished" | "ready" | "wait"> {
  const context: StageContext = {
    ...given,
    onWorker: (worker) => {
      if (job.running) job.running.worker = worker;
      saveJob(given.configDir, job);
    },
  };
  const { configDir, policy, signal, log } = context;
  const save = () => saveJob(configDir, job);
  const waiting = (gate: Gate, why: string) => {
    sayWaiting(job, gate, why, (text) => publicText(text, context));
    log(`#${job.issue}: ${STAGES[gate.stage].title} stops at a Gate`);
  };
  /** Where the Job would end by itself, it waits for the owner instead. */
  const stop = async (stopped: Omit<Stopped, "title" | "worktree" | "checkout">) => {
    const worktree = await worktreeOf(policy.checkout, job.branch).catch(() => undefined);
    const gate = openGate(configDir, job, {
      ...stopped,
      title: context.issue.title,
      worktree,
      checkout: policy.checkout,
      // Once the branch is on GitHub, taking changes off it would take a force push.
      ...(job.watch && stopped.workflow && { noNote: true as const }),
    });
    waiting(gate, stopped.public ?? stopped.why);
  };

  /** Waits longer after each outage. False when there were too many. */
  const backOff = (error: unknown): boolean => {
    job.outages = (job.outages ?? 0) + 1;
    log(`#${job.issue}: ${explain(error)}; outage ${job.outages} of ${MAX_OUTAGES}`);
    if (job.outages >= MAX_OUTAGES) return false;
    const wait = Math.min(policy.pollMs * 2 ** (job.outages - 1), MAX_OUTAGE_WAIT_MS);
    job.notBefore = clock.now() + wait;
    save();
    return true;
  };
  /** A rate limit or a refused token is about every Job: the Router waits, and counts nothing. */
  const passOn = (error: unknown) => {
    if (isRateLimit(error) || isTokenError(error)) throw error;
  };
  /**
   * The Ledger entry of the attempt that has ended. The Job is not saved here: what the Stage
   * changed is saved with the end of the attempt, or a stop in between would lose it.
   */
  const finish = (outcome: Outcome, unseen?: boolean) => {
    const { running } = job;
    if (!running) return;
    const now = clock.now();
    // What the Stage did is worth more than its entry: it must not run again for want of one.
    try {
      const duration = unseen ? undefined : now - running.startedAt;
      record(configDir, job.issue, running, outcome, duration, now);
    } catch (error) {
      turn.ledgerFailed(error);
    }
    delete job.running;
  };
  /** An attempt that no stop of the Router counts, saved at once. */
  const killed = (unseen?: boolean) => {
    finish("killed", unseen);
    save();
  };

  let ran = false;
  let resuming = context.resume !== undefined && job.running !== undefined;
  while (resuming || !signal.aborted) {
    if (!resuming) {
      if (job.status !== "open" || job.gate || job.hold) return "finished";
      if (turn.held()) return "wait";
      if (job.notBefore !== undefined && clock.now() < job.notBefore) return "wait";
    }
    if (!resuming && job.report) {
      try {
        await sendReport(context, job, job.report);
      } catch (error) {
        passOn(error);
        if (isTransient(error) && backOff(error)) return "wait";
        // It cannot be sent. The report stays, and is sent again after a "retry".
        log(`#${job.issue}: the Stage report cannot be sent: ${explain(error)}`);
        const why = "The Stage report cannot be sent to GitHub.";
        noteTried(job, `${STAGES[job.stage].title} ${job.attempt}: ${why}`);
        await stop({ why, detail: explain(error) });
      }
      save();
      continue;
    }
    if (!resuming && job.creating) {
      const { creating } = job;
      try {
        await createTickets(context, job, creating);
        job.outages = 0;
      } catch (error) {
        passOn(error);
        if (isTransient(error) && backOff(error)) return "wait";
        let why = "maromflow could not create the tickets on GitHub.";
        // Nothing is undone, and "retry" goes on from what GitHub has.
        let then = "Answer `retry` to go on: what is there is not created again.";
        if (error instanceof UnseenTicket) {
          creating.looks = (creating.looks ?? 0) + 1;
          log(`#${job.issue}: ${error.message}; look ${creating.looks} of ${MAX_LOOKS}`);
          if (creating.looks <= MAX_LOOKS) {
            job.notBefore = clock.now() + policy.pollMs * 2 ** (creating.looks - 1);
            save();
            return "wait";
          }
          const { title } = creating.tickets[error.index] ?? { title: "" };
          why =
            `maromflow sent ticket ${error.index + 1}, "${title}", to GitHub, got no answer, and ` +
            "does not see it there. It may exist all the same.";
          then =
            "Look for it in the repository. If it is there, add it to this spec as a sub-issue. " +
            "Then answer `retry`: maromflow looks once more, and creates what it does not find.";
          creating.trying = false;
          creating.unsure = true;
          delete creating.looks;
        }
        noteTried(job, `${STAGES[job.stage].title} ${job.attempt}: ${why}`);
        await stop({ why: `${why}\n\n${then}`, detail: explain(error), noNote: true });
      }
      save();
      continue;
    }
    if (!resuming && job.outgoing?.length) {
      try {
        // A refused text is pending again: its Gate opens next.
        for (const why of await sendOutgoing(context, job)) noteTried(job, why);
        job.outages = 0;
      } catch (error) {
        passOn(error);
        if (isTransient(error) && backOff(error)) return "wait";
        // Whether it arrived is not known, so it is kept as it is, and sent again after a "retry".
        const why =
          error instanceof UnresolvedThread
            ? `${error.message}\n\nResolve it on GitHub, then answer \`retry\`.`
            : `GitHub kept failing: ${explain(error)}`;
        noteTried(job, why);
        await stop({ why, detail: why });
      }
      save();
      continue;
    }
    if (!resuming && job.pending) {
      try {
        await openPendingGate(context, job);
        job.outages = 0;
        const gate = job.gate as Gate | undefined;
        if (gate) waiting(gate, `Kind: ${kindName(gate)}.`);
      } catch (error) {
        passOn(error);
        if (isTransient(error) && backOff(error)) return "wait";
        // It stays pending, and its Gate is opened again after a "retry".
        const why = "maromflow could not open the Gate for what the Worker asked.";
        await stop({ why, detail: explain(error) });
      }
      save();
      continue;
    }
    if (!resuming && job.blocked) {
      const { summary, redrafted } = job.blocked;
      delete job.blocked;
      const why = "The Worker is blocked.";
      await stop({ why: `${why}\n\n${summary}`, ...(redrafted && { public: why }) });
      save();
      continue;
    }
    if (!resuming) {
      // Watch is no work: the Router looks at the pull request once each poll.
      if (isIdle(job)) return "finished";
      // Back to the poll after a Stage: answers are taken, the free slot goes to whom it is due.
      if (ran || !turn.run) return "ready";
      // A Stage starts only while Orca is open. The Router logs that.
      if (!(await orcaRunning(context.orcaBin))) return "wait";
    }

    // As the base branch has it now. A wrong one is the Router's to report, not the Stage's.
    context.config = await context.readConfig();
    // No Stage starts once it is to stop: looked at again right before its work, below.
    if (!resuming && signal.aborted) return "wait";
    const stage = STAGES[job.stage];
    if (!resuming) {
      job.attempt += 1;
      job.runs = { ...job.runs, [job.stage]: job.attempt };
      delete job.notBefore;
      save();
    }
    const again = resuming ? ", which an earlier run started" : "";
    log(`#${job.issue}: ${stage.title}, attempt ${job.attempt}${again}`);
    ran = true;
    let ended: Ended;
    // A pull request that is merged or closed ends the Job, and its Worker with it.
    const closed = job.watch && (await watchPull(context, job));
    const early = closed?.ended();
    // A Worker that is taken up is ended by its Stage.
    if (early && !resuming) {
      await endJob(context, job, early.how, early.head);
      return "finished";
    }
    const taken = resuming;
    resuming = false;
    if (!taken) {
      // Saved before the Stage starts, so that no stop of the Router loses the attempt.
      const { attempt } = job;
      job.running = { id: randomUUID(), stage: job.stage, attempt, startedAt: clock.now() };
      save();
      if (signal.aborted) {
        closed?.stop();
        killed();
        return "wait";
      }
    }
    const { resume: _, ...fresh } = context;
    const stageContext = taken ? context : fresh;
    try {
      ended = await stage.run(
        closed
          ? { ...stageContext, signal: AbortSignal.any([signal, closed.signal]) }
          : stageContext,
        job,
      );
    } catch (error) {
      if (isRateLimit(error) || isTokenError(error)) {
        killed();
        throw error;
      }
      const { message } = error as Error;
      if (isTransient(error)) {
        if (backOff(error)) {
          finish("failed");
          save();
          return "wait";
        }
        // The report of the stop gets tries of its own.
        job.outages = 0;
        ended = { kind: "stop", why: "GitHub kept failing. maromflow's log has the details." };
      } else {
        ended =
          error instanceof OutboxRefusal
            ? {
                kind: "stop",
                why: message,
                ...(error.reason === "workflow-files" && { workflow: error.files }),
              }
            : { kind: "failed", why: "maromflow met an error.", detail: explain(error) };
      }
    } finally {
      closed?.stop();
    }
    const how = closed?.ended();
    if (how) {
      killed();
      await endJob(context, job, how.how, how.head);
      return "finished";
    }
    const verdict = ended.kind === "rejected" && ended.verdict;
    if (ended.kind === "rejected" && verdict) {
      log(`#${job.issue}: ${stage.title}: ${ended.why}`);
    } else if (ended.kind === "failed" || ended.kind === "rejected") {
      // A signal to the whole process group also ends the commands a Stage runs.
      if (signal.aborted) {
        killed();
        return "wait";
      }
      log(`#${job.issue}: ${stage.title} failed: ${ended.detail ?? ended.why}`);
      // Orca closing under a Stage is not the Stage's failure, nor is a model server that went.
      if (!(await orcaRunning(context.orcaBin)) || (await turn.serverDown())) {
        killed();
        return "wait";
      }
    }
    finish(outcomeOf(ended), ended.kind === "interrupted" && ended.unseen);
    if (ended.kind !== "limit" && ended.kind !== "interrupted") delete job.limitHits;

    if (ended.kind !== "interrupted") {
      const outcome =
        ended.kind === "done"
          ? "done"
          : ended.kind === "ask"
            ? "asked you"
            : ended.kind === "limit"
              ? "usage limit"
              : ended.why;
      noteTried(job, `${stage.title} ${job.attempt}: ${outcome}`);
    }
    const asking = () => ({ stage: job.stage, attempt: job.attempt });
    switch (ended.kind) {
      case "interrupted":
        save();
        // An attempt that was lost with an earlier Router starts again at once.
        return taken && !signal.aborted ? "ready" : "wait";
      case "done":
        job.outages = 0;
        if (ended.summary !== undefined) job.summary = ended.summary;
        job.report = {
          text: `**maromflow** ${stage.title}: done\n\n${ended.report}`,
          next: ended.next ?? stage.next,
        };
        if (ended.texts) {
          const { texts, redrafted } = ended;
          ask(context, job, { ...asking(), texts, ...(redrafted && { redrafted }) });
        }
        break;
      case "ask":
        job.outages = 0;
        job.failures = 0;
        ask(context, job, {
          ...asking(),
          ...(ended.question && { question: ended.question }),
          ...(ended.split && { split: ended.split }),
          ...(ended.texts && { texts: ended.texts }),
          ...(ended.blocked !== undefined && { blocked: ended.blocked }),
          ...(ended.redrafted && { redrafted: ended.redrafted }),
        });
        break;
      case "stop":
        await stop(ended);
        break;
      case "failed":
        job.failures += 1;
        if (job.failures < policy.attempts) {
          save();
          return "wait";
        }
        await stop({
          ...ended,
          why: `${ended.why}\n\nFailed attempts: ${job.failures}. maromflow's log has the details.`,
        });
        break;
      case "rejected": {
        const counter = ended.loop === "verify" ? "verifyFailures" : "reviewFailures";
        const { watch } = job;
        const count = (ended.loop === "watch" ? (watch?.failures ?? 0) : (job[counter] ?? 0)) + 1;
        if (ended.loop !== "watch") job[counter] = count;
        else if (watch) watch.failures = count;
        // With Escalation: the failures before it, one attempt on its model, and the Gate.
        const limit = policy.escalation ? policy.escalation.after + 1 : policy.attempts;
        if (ended.texts) {
          const { texts, redrafted } = ended;
          ask(context, job, { ...asking(), texts, ...(redrafted && { redrafted }) });
        }
        if (count >= limit) {
          const tail = `\n\nFailed attempts: ${count}. maromflow's log has the details.`;
          const said = ended.public === undefined ? {} : { public: `${ended.public}${tail}` };
          const fromStart = ended.verdict && { fromStart: true as const };
          await stop({ ...ended, why: `${ended.why}${tail}`, ...said, ...fromStart });
          break;
        }
        if (ended.report === undefined) {
          save();
          return "wait";
        }
        job.report = {
          text:
            `**maromflow** ${stage.title}: failed\n\n${ended.report}\n\n` +
            `Failed attempt ${count} of ${limit}.`,
          next: "fix",
        };
        break;
      }
      case "limit":
        // No failure: the Stage starts again once the Pace stop that this makes is over.
        if (!turn.limitHit()) job.limitHits = (job.limitHits ?? 0) + 1;
        // Only hits that no window explains may go on for ever, so only they end at a Gate.
        if ((job.limitHits ?? 0) >= policy.limitRetries) {
          const why =
            `The Worker hit a usage limit ${job.limitHits} times in a row, while no limit window ` +
            "read as nearly full. Check your subscription, then answer `retry`.";
          await stop({ why, noNote: true });
          break;
        }
        log(`#${job.issue}: the Worker hit a usage limit; the Stage starts again later`);
        save();
        return "wait";
    }
    if (job.report) job.report.text = publicText(job.report.text, context);
    save();
  }
  return "wait";
}

function outcomeOf(ended: Ended): Outcome {
  switch (ended.kind) {
    case "done":
      return "done";
    case "ask":
      return "gate";
    case "limit":
      return "limit";
    case "interrupted":
      return "killed";
    case "stop":
      return ended.blocked ? "gate" : "failed";
    default:
      // A Review that found something has done its work.
      return ended.kind === "rejected" && ended.verdict ? "done" : "failed";
  }
}

/** The tickets the owner approved, on GitHub; then the Job goes on to build them. */
async function createTickets(
  context: StageContext,
  job: JobState,
  creating: NonNullable<JobState["creating"]>,
): Promise<void> {
  const { id, attempt, tickets } = creating;
  const stage = `split.${id.slice(0, 8)}`;
  const made = await context.outbox.createTickets(
    { stage, attempt, tickets, made: creating.made ?? [], trying: creating.trying ?? false },
    { send: "tickets", tickets },
    (progress) => {
      Object.assign(creating, progress);
      if (!progress.trying) delete creating.looks;
      saveJob(context.configDir, job);
    },
  );
  job.spec = { tickets: made, built: [] };
  const text = `**maromflow** Split: done\n\nCreated the tickets ${numbered(made)}.`;
  job.report = { text: publicText(text, context), next: "build" };
  delete job.creating;
  // It was for the split, or for the creation; the tickets say what is to be built now.
  delete job.note;
}

/** A Stage is done only once its report is on GitHub, so nothing moves on before this. */
async function sendReport(
  context: StageContext,
  job: JobState,
  report: NonNullable<JobState["report"]>,
): Promise<void> {
  const { stage, attempt } = job;
  await context.outbox.stageReport({ stage, attempt, text: report.text });
  delete job.report;
  job.outages = 0;
  if (report.next === "done" || report.next === "stopped") {
    job.status = report.next;
    await dropFolders(context, job);
    context.log(`#${job.issue}: the Job is ${report.next}`);
    return;
  }
  // Nothing of the Stages that led to the pull request is needed any more, but what they cached.
  if (report.next === "watch") await dropFolders(context, job, true);
  job.stage = report.next;
  job.attempt = job.runs?.[report.next] ?? 0;
  job.failures = 0;
}
