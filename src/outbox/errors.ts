export type RefusalReason =
  | "base-branch"
  | "workflow-files"
  | "diverged"
  | "needs-gate"
  | "foreign-pull-request"
  | "no-pull-request"
  | "unknown-thread"
  | "no-branch"
  | "shallow-repo"
  | "wrong-base"
  | "missing-marker"
  | "different-text"
  | "unsafe-key";

/** The Outbox decided not to send something. Nothing left the machine. */
export class OutboxRefusal extends Error {
  readonly reason: RefusalReason;
  /** The offending paths when `reason` is `workflow-files`. */
  readonly files: string[];

  constructor(reason: RefusalReason, message: string, files: string[] = []) {
    super(message);
    this.name = "OutboxRefusal";
    this.reason = reason;
    this.files = files;
  }
}

/**
 * An issue was sent to GitHub, no answer came, and GitHub does not show it. Sending it again could
 * make it twice.
 */
export class UnseenTicket extends Error {
  /** Its place in the approved list, from 0. */
  readonly index: number;

  constructor(index: number) {
    super(`ticket ${index + 1} was sent to GitHub and is not seen there`);
    this.name = "UnseenTicket";
    this.index = index;
  }
}

/** The reply was posted, and then its thread could not be resolved. `cause` says why. */
export class UnresolvedThread extends Error {
  constructor(url: string, cause: unknown) {
    super(
      `The reply was posted on ${url}, but its thread could not be resolved: ` +
        `${(cause as Error).message}`,
      { cause },
    );
    this.name = "UnresolvedThread";
  }
}
