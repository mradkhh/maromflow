import { GitHubError } from "../outbox/github.ts";

/** Seconds that GitHub asked to be left alone, as milliseconds from `now`. */
export function askedWait(error: unknown, now: number): number {
  if (!(error instanceof GitHubError)) return 0;
  if (error.retryAfter !== undefined) return error.retryAfter * 1000;
  return error.rateLimit?.remaining === 0 ? error.rateLimit.reset * 1000 - now : 0;
}

/** An outage or a rate limit: waiting helps, and it is no failure of the Job. */
export function isTransient(error: unknown): boolean {
  if (error instanceof GitHubError) {
    const limited = error.retryAfter !== undefined || error.rateLimit?.remaining === 0;
    return (
      error.status >= 500 ||
      error.status === 408 ||
      error.status === 429 ||
      (error.status === 403 && limited)
    );
  }
  const { name, message } = error as Error;
  if (name === "TimeoutError" || (name === "TypeError" && message === "fetch failed")) return true;
  // What git says when it cannot reach GitHub.
  return /unable to access|returned error: (429|5\d\d)|the remote end hung up|git timed out/i.test(
    message,
  );
}
