import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Set in the environment of the Worker's terminal command, so that every process started for one
 * Stage can be found again, also after its parent is gone.
 */
export const STAGE_MARKER = "MAROMFLOW_STAGE";

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * The parent of a live process, and when it started, which tells it from a later one with the same
 * number. A dead process that waits to be collected is not live.
 */
function statOf(pid: number): { parent: number; start: string } | undefined {
  const stat = read(`/proc/${pid}/stat`);
  // The command name is in brackets and may hold spaces. The state, third field of all, follows it.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [state, parent] = fields;
  const start = fields[19];
  if (!parent || !start || state === "Z" || state === "X") return undefined;
  return { parent: Number(parent), start };
}

export const startTime = (pid: number): string | undefined => statOf(pid)?.start;

/** Kills the process that has this number and this start time. False if it is gone. */
export function killProcess(pid: number, start: string): boolean {
  if (startTime(pid) !== start) return false;
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
  return true;
}

/** The live processes of a Stage: the marked ones and everything started by them. */
function stageProcesses(marked: (entry: string) => boolean): { pid: number; start: string }[] {
  const processes = readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      const stat = statOf(Number(name));
      return stat ? [{ pid: Number(name), ...stat }] : [];
    });
  const found = new Set(
    processes
      .filter(({ pid }) => read(`/proc/${pid}/environ`).split("\0").some(marked))
      .map(({ pid }) => pid),
  );
  for (let added = true; added; ) {
    added = false;
    for (const { pid, parent } of processes) {
      if (!found.has(pid) && found.has(parent)) {
        found.add(pid);
        added = true;
      }
    }
  }
  found.delete(process.pid);
  return processes.filter(({ pid }) => found.has(pid));
}

/** Whether a process of the Stage is still there. */
export function stageAlive(stageDir: string): boolean {
  const marker = `${STAGE_MARKER}=${stageDir}`;
  return stageProcesses((entry) => entry === marker).length > 0;
}

/** Kills every process of a Stage. Resolves to true once none of them is left. */
export function killStage(stageDir: string): Promise<boolean> {
  const marker = `${STAGE_MARKER}=${stageDir}`;
  return killMarked((entry) => entry === marker);
}

/** The same for every Stage whose folder is in `folder`: what a killed maromflow left running. */
export function killStagesIn(folder: string): Promise<boolean> {
  const marker = `${STAGE_MARKER}=${folder}/`;
  return killMarked((entry) => entry.startsWith(marker));
}

async function killMarked(marked: (entry: string) => boolean): Promise<boolean> {
  const seen = new Map<number, string>();
  for (const deadline = Date.now() + 15_000; ; ) {
    for (const { pid, start } of stageProcesses(marked)) seen.set(pid, start);
    for (const [pid, start] of seen) {
      if (!killProcess(pid, start)) seen.delete(pid);
    }
    if (seen.size === 0) return true;
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
}

const SHELLS = new Set(["bash", "dash", "fish", "ksh", "nu", "sh", "tcsh", "zsh"]);

/** Set by Orca in the environment of every terminal. */
const TERMINAL = "ORCA_TERMINAL_HANDLE";

/**
 * Why removing the folder would end or upset a process, or undefined. `terminals` are those Orca
 * has open in it: one whose only process is a shell that started nothing holds no work.
 */
export function busyIn(folder: string, terminals: string[]): string | undefined {
  const processes = readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .flatMap((name) => {
      const stat = statOf(Number(name));
      if (!stat) return [];
      let cwd = "";
      try {
        cwd = readlinkSync(`/proc/${name}/cwd`);
      } catch {} // Of another user.
      const environ = read(`/proc/${name}/environ`).split("\0");
      const terminal = environ.find((entry) => entry.startsWith(`${TERMINAL}=`));
      return [
        {
          pid: Number(name),
          parent: stat.parent,
          command: read(`/proc/${name}/comm`).trim(),
          cwd,
          terminal: terminal?.slice(TERMINAL.length + 1),
        },
      ];
    });
  const idle = new Set<number>();
  for (const handle of terminals) {
    const [shell, ...more] = processes.filter((one) => one.terminal === handle);
    if (!shell) throw new Error("it has a terminal whose processes cannot be seen");
    const started = processes.filter((one) => one.parent === shell.pid);
    const busy = [shell, ...more, ...started].find((one) => !SHELLS.has(one.command));
    if (busy || more.length > 0 || started.length > 0) {
      return `a terminal in it is in use, by ${(busy ?? shell).command}`;
    }
    idle.add(shell.pid);
  }
  const inside = processes.find(
    ({ pid, cwd }) => !idle.has(pid) && (cwd === folder || cwd.startsWith(`${folder}/`)),
  );
  return inside && `a process runs in it: ${inside.command}`;
}
