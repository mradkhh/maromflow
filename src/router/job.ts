/** Takes one Job as far as it can go now: Stage, then its report, then the next Stage. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { OutboxRefusal } from "../outbox/index.ts";
import { removeTree } from "../worker/clone.ts";
import { orcaRunning } from "../worker/orca.ts";
import type { Clock } from "./clock.ts";
import { explain, isRateLimit, isTokenError, isTransient } from "./errors.ts";
import { type Ended, publicText, STAGES, type StageContext } from "./stages.ts";
import { type JobState, jobDir, saveJob } from "./state.ts";

/**
 * How often one Job's work may meet an outage while polling still works, before the Job stops.
 * With the growing waits that is some eight hours.
 */
const MAX_OUTAGES = 12;
const MAX_OUTAGE_WAIT_MS = 60 * 60_000;

/** "finished": the Job is done or stopped. "wait": it goes on at a later poll. */
export async function advanceJob(
  context: StageContext,
  job: JobState,
  clock: Clock,
): Promise<"finished" | "wait"> {
  const { configDir, policy, signal, log } = context;
  const save = () => saveJob(configDir, job);
  const stop = (why: string) => {
    const { title } = STAGES[job.stage];
    job.report = { text: `**maromflow** ${title}: the Job is stopped\n\n${why}`, next: "stopped" };
    log(`#${job.issue}: ${title} stops the Job`);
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

  while (!signal.aborted) {
    if (job.status !== "open") return "finished";
    if (job.notBefore !== undefined && clock.now() < job.notBefore) return "wait";
    if (job.report) {
      try {
        await sendReport(context, job, job.report);
      } catch (error) {
        passOn(error);
        if (isTransient(error) && backOff(error)) return "wait";
        // It cannot be sent, and the Jobs behind this one must not wait for it.
        log(
          `#${job.issue}: the Stage report cannot be sent: ${explain(error)}; the Job is stopped`,
        );
        job.status = "stopped";
        delete job.report;
        await dropFolders(context, job);
      }
      save();
      continue;
    }
    // A Stage starts only while Orca is open. The Router logs that.
    if (!(await orcaRunning(context.orcaBin))) return "wait";

    // As the base branch has it now. A wrong one is the Router's to report, not the Stage's.
    context.config = await context.readConfig();
    const stage = STAGES[job.stage];
    job.attempt += 1;
    job.runs = { ...job.runs, [job.stage]: job.attempt };
    delete job.notBefore;
    save();
    log(`#${job.issue}: ${stage.title}, attempt ${job.attempt}`);
    let ended: Ended;
    try {
      ended = await stage.run(context, job);
    } catch (error) {
      passOn(error);
      const { message } = error as Error;
      if (isTransient(error)) {
        if (backOff(error)) return "wait";
        // The report of the stop gets tries of its own.
        job.outages = 0;
        ended = { kind: "stop", why: "GitHub kept failing. maromflow's log has the details." };
      } else {
        ended =
          error instanceof OutboxRefusal
            ? { kind: "stop", why: message }
            : { kind: "failed", why: "maromflow met an error.", detail: explain(error) };
      }
    }
    if (ended.kind === "failed" || ended.kind === "rejected") {
      // A signal to the whole process group also ends the commands a Stage runs.
      if (signal.aborted) return "wait";
      log(`#${job.issue}: ${stage.title} failed: ${ended.detail ?? ended.why}`);
      // Orca closing under a Stage is not the Stage's failure.
      if (!(await orcaRunning(context.orcaBin))) return "wait";
    }

    switch (ended.kind) {
      case "interrupted":
        return "wait";
      case "done":
        job.outages = 0;
        if (ended.summary !== undefined) job.summary = ended.summary;
        job.report = {
          text: `**maromflow** ${stage.title}: done\n\n${ended.report}`,
          next: ended.next ?? stage.next,
        };
        break;
      case "stop":
        stop(ended.why);
        break;
      case "failed":
        job.failures += 1;
        if (job.failures < policy.attempts) {
          save();
          return "wait";
        }
        stop(`${ended.why}\n\nFailed attempts: ${job.failures}. maromflow's log has the details.`);
        break;
      case "rejected": {
        job.verifyFailures = (job.verifyFailures ?? 0) + 1;
        const count = job.verifyFailures;
        if (count >= policy.attempts) {
          stop(`${ended.why}\n\nFailed attempts: ${count}. maromflow's log has the details.`);
          break;
        }
        if (ended.report === undefined) {
          save();
          return "wait";
        }
        job.report = {
          text:
            `**maromflow** ${stage.title}: failed\n\n${ended.report}\n\n` +
            `Failed attempt ${count} of ${policy.attempts}.`,
          next: "fix",
        };
        break;
      }
      case "limit":
        job.limitHits += 1;
        if (job.limitHits <= policy.limitRetries) {
          job.notBefore = clock.now() + policy.limitWaitMs;
          log(`#${job.issue}: usage limit; waiting ${policy.limitWaitMs / 60_000} minutes`);
          save();
          return "wait";
        }
        stop(`The Worker hit a usage limit ${job.limitHits} times.`);
        break;
    }
    if (job.report) job.report.text = publicText(job.report.text, context);
    save();
  }
  return "wait";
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
  job.stage = report.next;
  job.attempt = job.runs?.[report.next] ?? 0;
  job.failures = 0;
  job.limitHits = 0;
}

/** Deletes what a finished Job needs no more, and what a killed maromflow left of its Stages. */
async function dropFolders({ configDir, log }: StageContext, job: JobState): Promise<void> {
  const folder = jobDir(configDir, job.issue);
  const stages = join(folder, "stages");
  const names = existsSync(stages) ? readdirSync(stages) : [];
  const left = names.flatMap((name) =>
    ["clone", "home", "tmp"].map((part) => join(stages, name, part)),
  );
  for (const path of [join(folder, "cache"), ...left]) {
    await removeTree(path).catch((error: Error) => log(`#${job.issue}: ${path}: ${error.message}`));
  }
}
