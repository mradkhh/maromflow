import { readdirSync, readFileSync } from "node:fs";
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
