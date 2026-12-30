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

/** The parent of a live process. A dead one that waits to be collected is not live. */
function parentOf(pid: number): number | undefined {
  const stat = read(`/proc/${pid}/stat`);
  // The command name is in brackets and may hold spaces. State and parent follow it.
  const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return !parent || state === "Z" || state === "X" ? undefined : Number(parent);
}

/** The live processes of a Stage: the marked ones and everything started by them. */
function stageProcesses(stageDir: string): number[] {
  const marker = `${STAGE_MARKER}=${stageDir}`;
  const processes = readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      const parent = parentOf(Number(name));
      return parent === undefined ? [] : [{ pid: Number(name), parent }];
    });
  const found = new Set(
    processes
      .filter(({ pid }) => read(`/proc/${pid}/environ`).split("\0").includes(marker))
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
  return [...found];
}

/** Kills every process of a Stage. Resolves to true once none of them is left. */
export async function killStage(stageDir: string): Promise<boolean> {
  const seen = new Set<number>();
  for (const deadline = Date.now() + 15_000; ; ) {
    for (const pid of stageProcesses(stageDir)) seen.add(pid);
    for (const pid of seen) {
      if (parentOf(pid) === undefined) seen.delete(pid);
      else
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
    }
    if (seen.size === 0) return true;
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
}
