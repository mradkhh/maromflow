/**
 * Watches the Worker of a Stage until the Stage has ended. A Worker is alive as long as processes
 * with its Stage's mark are: its terminal is how it is typed to, and what Orca says of it counts
 * only as far as Orca can know.
 */
import { join } from "node:path";
import { orcaRuntime, orcaTerminals } from "./orca.ts";
import { stageAlive } from "./process-tree.ts";
import { type Session, saveSession } from "./session.ts";
import type { ResultKind } from "./stage-result.ts";
import { MAX_STATUS_BYTES, STATUS_FILE } from "./usage.ts";
import { readStageResult, readWorkerFile } from "./worker-file.ts";

export type FailureReason =
  | "launch"
  | "no-result"
  | "terminal-closed"
  | "time-limit"
  /** maromflow was told to stop, or the Worker was lost: no failure of the Stage. */
  | "interrupted"
  /** The clone or its commits cannot be taken onto the Job's branch. */
  | "import"
  /** A Worker that may not change the branch committed. */
  | "committed"
  /** Something on the host did not work: git, Orca, the disk. */
  | "error";

/** `unseen`: nobody watched the Worker as it ended, so not all that it did is known. */
export type End =
  | { status: "done"; unseen?: true }
  | { status: "failed"; reason: FailureReason; detail: string; unseen?: true }
  | { status: "limit-hit" };

export const failed = (reason: FailureReason, detail: string) =>
  ({ status: "failed", reason, detail }) as const;

export const interrupted = () => failed("interrupted", "maromflow was told to stop");

/** What the Worker writes, in its Stage's folder. */
export const outFiles = (stageDir: string) => ({
  result: join(stageDir, "out", "result.json"),
  events: join(stageDir, "out", "events"),
  status: join(stageDir, "out", STATUS_FILE),
});

export interface Watching {
  stageDir: string;
  session: Session;
  /** Of the terminal; none when it is to be found by its title. */
  handle?: string | undefined;
  /** What the result must hold beside the usual. */
  kind: ResultKind | undefined;
  /** Whether a `limit` event is a limit hit; else it is a turn that ended in an error. */
  limits: boolean;
  orcaBin: string;
  pollMs: number;
  signal?: AbortSignal | undefined;
  onStatus?: ((text: string) => void) | undefined;
}

function events(stageDir: string): string[] {
  return (readWorkerFile(outFiles(stageDir).events, 64 * 1024) ?? "").split("\n");
}

const limitHit = (watching: Watching, seen: string[]) => watching.limits && seen.includes("limit");

/** How a Worker that is gone, and was not watched as it went, has ended. */
export function endOfGone(watching: Watching, why: string): End {
  try {
    if (limitHit(watching, events(watching.stageDir))) return { status: "limit-hit" };
  } catch {}
  const read = readStageResult(outFiles(watching.stageDir).result, watching.kind);
  const end = "result" in read ? ({ status: "done" } as const) : failed("interrupted", why);
  return { ...end, unseen: true };
}

/** Waits for the end of the Stage, and closes the terminal. */
export async function watchWorker(watching: Watching): Promise<End> {
  const { stageDir, session, signal } = watching;
  const orca = orcaTerminals(watching.orcaBin);
  const files = outFiles(stageDir);
  let { handle } = watching;
  const find = () => orca.titled(session.tab, session.title);

  let status: string | null = null;
  const readStatus = () => {
    let found: string | null = null;
    // A status line that cannot be read is no failure of the Stage.
    try {
      found = readWorkerFile(files.status, MAX_STATUS_BYTES);
    } catch {}
    if (found === null || found === status) return;
    status = found;
    watching.onStatus?.(found);
  };
  try {
    for (;;) {
      if (signal?.aborted) return interrupted();
      handle ??= await find();
      // Asked first, so that events written just before the end are not missed.
      const terminal = handle === undefined ? "unreachable" : await orca.state(handle);
      const processes = stageAlive(stageDir);
      readStatus();
      // The stop may have come while Orca answered, and closed the terminal itself.
      if (signal?.aborted) return interrupted();
      let seen: string[];
      try {
        seen = events(stageDir);
      } catch (error) {
        return failed("no-result", `the events file: ${(error as Error).message}`);
      }
      if (limitHit(watching, seen)) return { status: "limit-hit" };
      const ends = ["turn-end", "turn-error", ...(watching.limits ? [] : ["limit"])];
      const turns = seen.filter((line) => ends.includes(line)).length;
      if (turns > (session.turns ?? 0)) {
        const read = readStageResult(files.result, watching.kind);
        if ("result" in read) return { status: "done" };
        if (session.reminded) return failed("no-result", read.problem);
        const reminder =
          `The Stage result at ${files.result} is not there or not valid: ${read.problem}. ` +
          "Write it now, then stop.";
        // Not taken while Orca is away: the turn is looked at again.
        if (handle !== undefined && (await orca.send(handle, reminder))) {
          Object.assign(session, { turns, reminded: true });
          saveSession(stageDir, session);
        }
      }
      const running = seen.includes("started");
      // The launcher ends the Worker at the deadline too, and its terminal closes with it.
      if (Date.now() >= session.deadline)
        return failed("time-limit", "the Stage time limit passed");
      const late = Date.now() > session.launchDeadline;
      // Once the agent has started, only its processes say that it lives: not a tab that is open.
      const alive = processes || (!running && terminal === "open");
      // A new terminal has no marked process yet.
      if (terminal === "closed" || (!alive && (running || late))) {
        const runtime = await orcaRuntime(watching.orcaBin);
        // An Orca that does not answer, or another one than the terminal was opened in.
        const orcas = runtime === undefined || runtime !== session.runtime;
        if (orcas && !alive) return endOfGone(watching, "the Worker ended with Orca");
        if (!orcas) {
          const read = readStageResult(files.result, watching.kind);
          if (turns > 0 && "result" in read) return { status: "done" };
          return running
            ? failed("terminal-closed", "the terminal closed before a Stage result")
            : failed("launch", "the terminal closed before the agent started");
        }
        // Its processes live, so it is watched on: under a new handle, if Orca has one.
        handle = await find();
        if (handle !== undefined && runtime !== undefined) {
          session.runtime = runtime;
          saveSession(stageDir, session);
        }
      }
      if (!running && late) {
        return failed("launch", "the agent did not start: is a dialog waiting in the terminal?");
      }
      await new Promise((resolve) => setTimeout(resolve, watching.pollMs));
    }
  } finally {
    readStatus();
    // A terminal that cannot be closed is no reason to lose the Stage: its processes are killed.
    const open = handle ?? (await find().catch(() => undefined));
    if (open !== undefined) await orca.close(open).catch(() => {});
  }
}
