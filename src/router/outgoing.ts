/** Sends the comments a Job waits to have sent: those a Gate approved, and those that need none. */
import type { JobOutbox } from "../outbox/index.ts";
import { explain, isRateLimit, isTokenError, isTransient } from "./errors.ts";
import { type JobState, saveJob } from "./state.ts";

/**
 * Tries each once. What GitHub or the Outbox refuses stays in the Job, and is returned as reasons;
 * an outage or a limit is thrown. Each is sent once: the Outbox looks on GitHub first.
 */
export async function sendOutgoing(
  { configDir, outbox }: { configDir: string; outbox: JobOutbox },
  job: JobState,
): Promise<string[]> {
  const refused: string[] = [];
  for (const item of [...(job.outgoing ?? [])]) {
    const { target, text, stage, attempt, allowed } = item;
    try {
      if (allowed) await outbox.stageReport({ stage, attempt, text });
      else {
        await outbox.comment(
          { stage, attempt, issue: target, text },
          { send: "comment", issue: target, text },
        );
      }
    } catch (error) {
      if (isRateLimit(error) || isTokenError(error) || isTransient(error)) throw error;
      refused.push(`The comment on #${target} was not sent: ${explain(error)}`);
      continue;
    }
    job.outgoing = job.outgoing?.filter((other) => other !== item) ?? [];
    saveJob(configDir, job);
  }
  return refused;
}
