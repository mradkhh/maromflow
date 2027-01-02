/** Sends the comments a Job waits to have sent: those a Gate approved, and those that need none. */
import { type JobOutbox, UnresolvedThread } from "../outbox/index.ts";
import { explain, isRateLimit, isTokenError, isTransient } from "./errors.ts";
import { type JobState, type Outgoing, saveJob } from "./state.ts";

/** Says who wrote a comment that nobody read before it was posted. */
const UNREAD = "*A Worker of maromflow wrote this comment.*";

/**
 * Tries each once. An outage or a limit is thrown. What GitHub or the Outbox refuses for good stays
 * pending, to be asked about again. Each is sent once: the Outbox looks on GitHub first.
 */
export async function sendOutgoing(
  { configDir, outbox, signal }: { configDir: string; outbox: JobOutbox; signal: AbortSignal },
  job: JobState,
): Promise<string[]> {
  const reasons: string[] = [];
  for (const item of [...(job.outgoing ?? [])]) {
    // A stop lets the write under way finish, and no next one start.
    if (signal.aborted) break;
    const { target, text, stage, attempt, allowed } = item;
    let refused: string | undefined;
    try {
      const { item: answered, approved } = item;
      if (answered) {
        await outbox.answer(
          { stage, attempt, item: answered, text },
          approved ? { send: "answer", key: answered.key, text } : undefined,
        );
      } else if (allowed)
        await outbox.stageReport({ stage, attempt, text: `${UNREAD}\n\n${text}` });
      else {
        await outbox.comment(
          { stage, attempt, issue: target, text },
          { send: "comment", issue: target, text },
        );
      }
    } catch (error) {
      // The reply is out: what is left is to resolve, which is no reason to say it was not sent.
      const cause = error instanceof UnresolvedThread ? error.cause : error;
      if (isRateLimit(cause) || isTokenError(cause) || isTransient(cause)) throw cause;
      if (error instanceof UnresolvedThread) throw error;
      refused = explain(error);
      reasons.push(`The comment on #${target} was not sent: ${refused}`);
    }
    job.outgoing = job.outgoing?.filter((other) => other !== item) ?? [];
    if (refused !== undefined) askAgain(job, item, refused);
    saveJob(configDir, job);
  }
  return reasons;
}

/** Puts a refused text among those whose Gate opens next. */
function askAgain(job: JobState, item: Outgoing, refused: string): void {
  const { from, attempt, target, text, reason, replyTo } = item;
  const answered = item.item;
  const asked = {
    target,
    text,
    reason,
    ...(replyTo !== undefined && { replyTo }),
    ...(answered && { item: answered }),
    refused,
  };
  const pending = job.pending ?? { stage: from, attempt };
  job.pending = { ...pending, texts: [...(pending.texts ?? []), asked] };
}
