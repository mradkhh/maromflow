import { GitHubError } from "../outbox/github.ts";

/** A longer wait than this is not one GitHub means. */
const MAX_ASKED_MS = 24 * 60 * 60_000;

/** Seconds that GitHub asked to be left alone, as milliseconds from `now`. */
export function askedWait(error: unknown, now: number): number {
  if (!(error instanceof GitHubError)) return 0;
  const reset = error.rateLimit?.remaining === 0 ? error.rateLimit.reset * 1000 - now : 0;
  const asked = error.retryAfter === undefined ? reset : error.retryAfter * 1000;
  return asked > 0 && asked <= MAX_ASKED_MS ? asked : 0;
}

/** A limit on everything this App sends, so not a matter of one Job. */
export function isRateLimit(error: unknown): boolean {
  if (!(error instanceof GitHubError)) return false;
  if (error.status === 429) return true;
  return (
    error.status === 403 &&
    (error.retryAfter !== undefined ||
      error.rateLimit?.remaining === 0 ||
      /rate limit|abuse/i.test(error.message))
  );
}

/** No installation token: the App or its installation is wrong, for every Job alike. */
export function isTokenError(error: unknown): boolean {
  return error instanceof GitHubError && error.message.includes("/access_tokens ");
}

/** An outage or a rate limit: waiting may help. */
export function isTransient(error: unknown): boolean {
  if (error instanceof GitHubError) {
    return error.status >= 500 || error.status === 408 || isRateLimit(error);
  }
  const { name, message } = error as Error;
  if (name === "TimeoutError" || (name === "TypeError" && message === "fetch failed")) return true;
  // What git says when it cannot reach GitHub. A 4xx other than 429 is a refusal, not an outage.
  if (/returned error: 4(?!29)\d\d/.test(message)) return false;
  return /unable to access|returned error: (429|5\d\d)|the remote end hung up|git timed out/i.test(
    message,
  );
}

/** For the log: a network error says why only in its cause. */
export function explain(error: unknown): string {
  const { message, cause } = error as Error;
  return cause instanceof Error ? `${message} (${cause.message})` : message;
}
