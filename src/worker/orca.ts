import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

interface Reply {
  ok: boolean;
  result?: {
    terminal?: { handle?: string; exitCause?: unknown };
    terminals?: { handle: string; title?: string; verdict?: string }[];
    app?: { running?: boolean };
    runtime?: { reachable?: boolean };
  };
  error?: { code?: string; message?: string };
}

/** The error codes with which Orca says that a terminal no longer exists. */
const GONE = ["terminal_handle_stale", "terminal_gone", "terminal_not_found"];

async function orca(bin: string, args: string[], timeout = 30_000): Promise<Reply> {
  const options = { timeout, maxBuffer: 4 * 1024 * 1024 };
  const output = await run(bin, [...args, "--json"], options).catch(
    (error: { stdout?: string; message: string }) => {
      // A refusal exits non-zero and still prints its reply.
      if (error.stdout?.startsWith("{")) return { stdout: error.stdout };
      throw new Error(`orca ${args.slice(0, 2).join(" ")} failed: ${error.message}`);
    },
  );
  return JSON.parse(output.stdout) as Reply;
}

/** Whether Orca is open and answers. */
export async function orcaRunning(bin: string): Promise<boolean> {
  const reply = await orca(bin, ["status"]).catch(() => undefined);
  const result = reply?.ok ? reply.result : undefined;
  return result?.app?.running === true && result.runtime?.reachable === true;
}

/**
 * A new Orca worktree on a new branch from `base`. No setup command of the repository runs: it
 * would run on the host, outside the sandbox.
 */
export async function createWorktree(
  bin: string,
  worktree: { repo: string; name: string; branch: string; base: string },
): Promise<void> {
  const reply = await orca(
    bin,
    [
      "worktree",
      "create",
      "--repo",
      `path:${worktree.repo}`,
      "--name",
      worktree.name,
      "--branch",
      worktree.branch,
      "--base-branch",
      worktree.base,
      "--setup",
      "skip",
      "--no-parent",
    ],
    5 * 60_000,
  );
  if (!reply.ok) {
    throw new Error(`Orca made no worktree: ${reply.error?.message ?? reply.error?.code}`);
  }
}

/**
 * Removes a worktree from disk and from Orca. Without `--force` git refuses one with changed or
 * untracked files; without `--delete-branch` the branch stays. No hook of the repository runs. Orca
 * stops the terminals of the worktree as it removes it.
 */
export async function removeWorktree(bin: string, path: string): Promise<void> {
  const reply = await orca(bin, ["worktree", "rm", "--worktree", `path:${path}`], 5 * 60_000);
  if (!reply.ok) {
    throw new Error(`Orca removed no worktree: ${reply.error?.message ?? reply.error?.code}`);
  }
}

export function orcaTerminals(bin: string) {
  const call = (args: string[]) => orca(bin, ["terminal", ...args]);

  async function close(handle: string): Promise<void> {
    const reply = await call(["close", "--terminal", handle, "--tab"]);
    if (!reply.ok && !GONE.includes(reply.error?.code ?? "")) {
      await call(["close", "--terminal", handle]);
    }
  }

  return {
    async create(worktree: string, title: string, command: string): Promise<string> {
      const reply = await call([
        "create",
        "--worktree",
        worktree,
        "--title",
        title,
        "--command",
        command,
      ]);
      const handle = reply.result?.terminal?.handle;
      if (!handle) throw new Error(`Orca opened no terminal: ${reply.error?.message}`);
      return handle;
    },

    /** True only when Orca says so: an unreachable Orca is not a closed terminal. */
    async isClosed(handle: string): Promise<boolean> {
      const reply = await call(["show", "--terminal", handle]).catch(() => undefined);
      if (!reply) return false;
      if (!reply.ok) return GONE.includes(reply.error?.code ?? "");
      const terminal = reply.result?.terminal;
      return terminal?.exitCause !== undefined;
    },

    async send(handle: string, text: string): Promise<void> {
      await call(["send", "--terminal", handle, "--text", text, "--enter"]);
    },

    close,

    /** The terminals of a worktree that have not ended. */
    async live(worktree: string): Promise<{ handle: string; title: string }[]> {
      const reply = await call(["list", "--worktree", worktree]);
      const terminals = reply.result?.terminals;
      if (!reply.ok || !terminals) {
        throw new Error(`Orca lists no terminals: ${reply.error?.message ?? reply.error?.code}`);
      }
      return terminals
        .filter(({ verdict }) => verdict !== "exited")
        .map(({ handle, title = "" }) => ({ handle, title }));
    },

    /** Closes the terminals with this title, for one whose handle never came. */
    async closeTitled(worktree: string, title: string): Promise<void> {
      const reply = await call(["list", "--worktree", worktree]);
      for (const terminal of reply.result?.terminals ?? []) {
        if (terminal.title === title) await close(terminal.handle);
      }
    },
  };
}
