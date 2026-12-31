import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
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
