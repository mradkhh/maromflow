/** Takes one Job as far as it can go now: Stage, then its report, then the next Stage. */
import { OutboxRefusal } from "../outbox/index.ts";
import { orcaRunning } from "../worker/orca.ts";
import type { Clock } from "./clock.ts";
import { isTransient } from "./errors.ts";
import { type Ended, publicText, STAGES, type StageContext } from "./stages.ts";
import { type JobState, saveJob } from "./state.ts";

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

  while (!signal.aborted) {
    if (job.report) {
      await sendReport(context, job, job.report);
      save();
      continue;
    }
    if (job.status !== "open") return "finished";
    if (job.notBefore !== undefined && clock.now() < job.notBefore) return "wait";
    // A Stage starts only while Orca is open. The Router logs that.
    if (!(await orcaRunning(context.orcaBin))) return "wait";

    const stage = STAGES[job.stage];
    job.attempt += 1;
    delete job.notBefore;
    save();
    log(`#${job.issue}: ${stage.title}, attempt ${job.attempt}`);
    let ended: Ended;
    try {
      ended = await stage.run(context, job);
    } catch (error) {
      if (isTransient(error)) throw error;
      const { message } = error as Error;
      ended =
        error instanceof OutboxRefusal
          ? { kind: "stop", why: message }
          : { kind: "failed", why: "maromflow met an error.", detail: message };
    }
    if (ended.kind === "failed") {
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
        if (ended.summary !== undefined) job.summary = ended.summary;
        job.report = {
          text: `**maromflow** ${stage.title}: done\n\n${ended.report}`,
          next: stage.next,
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
  try {
    await context.outbox.stageReport({ stage, attempt, text: report.text });
  } catch (error) {
    if (!(error instanceof OutboxRefusal)) throw error;
    context.log(`#${job.issue}: the Stage report was refused: ${error.message}`);
    job.status = "stopped";
    delete job.report;
    return;
  }
  delete job.report;
  if (report.next === "done" || report.next === "stopped") {
    job.status = report.next;
    context.log(`#${job.issue}: the Job is ${report.next}`);
    return;
  }
  job.stage = report.next;
  job.attempt = 0;
  job.failures = 0;
  job.limitHits = 0;
}
