import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import type { Repo } from "./clone.ts";

/** A new folder for one Stage, in the Job's folder, which must be outside the repository. */
export function makeStageDir(jobDir: string, repo: Repo): { jobDir: string; stageDir: string } {
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  const real = realpathSync(jobDir);
  if (repo.hidden.some((dir) => `${real}${sep}`.startsWith(`${dir}${sep}`))) {
    throw new Error("the Job folder must be outside the repository and its worktrees");
  }
  mkdirSync(join(real, "stages"), { recursive: true });
  return { jobDir: real, stageDir: mkdtempSync(join(real, "stages", `${Date.now()}-`)) };
}

/**
 * Makes the home folder of one Stage, a copy of the Job's cache, or an empty one while there is no
 * cache. A copy, so that nothing a Stage writes comes back. Links are copied as links, and a pipe
 * is made anew, not read. The files share their data with the cache where the filesystem can.
 */
export async function copyHome(cache: string, home: string): Promise<void> {
  if (!existsSync(cache)) {
    mkdirSync(home, { mode: 0o700 });
    return;
  }
  await promisify(execFile)("cp", ["-a", "--reflink=auto", "-T", "--", cache, home]);
}
