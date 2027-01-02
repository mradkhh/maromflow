/**
 * The writes of a Job that nothing waits for: a Gate's report, the record of its answer, and the
 * removal of the entry label. Sent in their order.
 */
import type { JobOutbox } from "../outbox/index.ts";
import type { Clock } from "./clock.ts";
import { explain, isRateLimit, isTokenError, isTransient } from "./errors.ts";
import { type JobState, saveJob } from "./state.ts";

/** How often a write may meet an outage before it is given up. */
export const MAX_OUTAGES = 12;
export const MAX_OUTAGE_WAIT_MS = 60 * 60_000;

export interface Sending {
  configDir: string;
  outbox: JobOutbox;
  clock: Clock;
  pollMs: number;
  log: (line: string) => void;
}

export async function sendUnsent(sending: Sending, job: JobState): Promise<void> {
  const { configDir, outbox, clock, pollMs, log } = sending;
  for (let next = job.unsent?.[0]; next; next = job.unsent?.[0]) {
    if (next.notBefore !== undefined && clock.now() < next.notBefore) return;
    try {
      if ("unlabel" in next) await outbox.removeLabel(next.unlabel);
      else if ("resolve" in next) await outbox.resolveThread(next.resolve);
      else await outbox.stageReport(next);
    } catch (error) {
      // About every Job alike: the Router waits, and counts nothing.
      if (isRateLimit(error) || isTokenError(error)) throw error;
      next.tries = (next.tries ?? 0) + 1;
      if (isTransient(error) && next.tries < MAX_OUTAGES) {
        next.notBefore = clock.now() + Math.min(pollMs * 2 ** (next.tries - 1), MAX_OUTAGE_WAIT_MS);
        saveJob(configDir, job);
        return;
      }
      const what =
        "unlabel" in next
          ? "the label cannot be removed"
          : "resolve" in next
            ? "a thread cannot be resolved"
            : "a report cannot be sent";
      log(`#${job.issue}: ${what}: ${explain(error)}`);
    }
    job.unsent?.shift();
    saveJob(configDir, job);
  }
}
