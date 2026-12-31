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
