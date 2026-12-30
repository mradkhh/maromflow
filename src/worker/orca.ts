import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

interface Reply {
  ok: boolean;
  result?: {
    terminal?: { handle?: string; exitCause?: unknown };
    terminals?: { handle: string; title?: string }[];
  };
  error?: { code?: string; message?: string };
}

/** The error codes with which Orca says that a terminal no longer exists. */
const GONE = ["terminal_handle_stale", "terminal_gone", "terminal_not_found"];

export function orcaTerminals(bin: string) {
  async function call(args: string[]): Promise<Reply> {
    const options = { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 };
    const output = await run(bin, ["terminal", ...args, "--json"], options).catch(
      (error: { stdout?: string; message: string }) => {
        // A refusal exits non-zero and still prints its reply.
        if (error.stdout?.startsWith("{")) return { stdout: error.stdout };
        throw new Error(`orca terminal ${args[0]} failed: ${error.message}`);
      },
    );
    return JSON.parse(output.stdout) as Reply;
  }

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

    /** Closes the terminals with this title, for one whose handle never came. */
    async closeTitled(worktree: string, title: string): Promise<void> {
      const reply = await call(["list", "--worktree", worktree]);
      for (const terminal of reply.result?.terminals ?? []) {
        if (terminal.title === title) await close(terminal.handle);
      }
    },
  };
}
