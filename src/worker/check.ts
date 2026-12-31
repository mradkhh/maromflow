/** Installs and verifies the Job's branch in a fresh clone, of which nothing is taken back. */
import { join } from "node:path";
import { makeClone, openRepo, removeClone } from "./clone.ts";
import { git } from "./git.ts";
import { makeStageDir } from "./job-folder.ts";
import { runScript, type ScriptWalls } from "./script.ts";

export interface CheckOptions extends Omit<ScriptWalls, "repo"> {
  worktree: string;
  branch: string;
  baseBranch: string;
  cache: string;
  install?: string | undefined;
  verify?: string | undefined;
  /** For the verify command only. */
  localPorts?: number[];
}

export type Checked =
  | {
      ended: "checked";
      /** The commit that was checked. */
      commit: string;
      failed?: { step: "install" | "verify"; command: string; how: string; output: string };
      /** Why the clone is still there. */
      notDeleted?: string;
    }
  | { ended: "interrupted" };

export async function checkBranch(options: CheckOptions): Promise<Checked> {
  const { worktree, branch, baseBranch, install, verify, localPorts, ...walls } = options;
  const repo = await openRepo(worktree, branch, baseBranch);
  const { jobDir, stageDir } = makeStageDir(options.jobDir, repo);
  const clone = join(stageDir, "clone");
  let notDeleted: string | undefined;
  let checked: Checked;
  try {
    await makeClone(clone, repo);
    // Read before anything of the branch has run.
    const commit = await git(clone, ["rev-parse", "HEAD"]);
    checked = { ended: "checked", commit };
    for (const [step, command] of [
      ["install", install],
      ["verify", verify],
    ] as const) {
      if (command === undefined) continue;
      const end = await runScript({
        ...walls,
        jobDir,
        repo,
        clone,
        command,
        dir: join(stageDir, step),
        ...(step === "install"
          ? { install: true, localPorts: [] }
          : { localPorts: localPorts ?? [] }),
      });
      if (end.ended === "interrupted") {
        checked = end;
        break;
      }
      if (end.ended === "failed") {
        checked.failed = { step, command, how: end.how, output: end.output };
        break;
      }
    }
  } finally {
    await removeClone(clone).catch((error: Error) => {
      notDeleted = `${clone}: ${error.message}`;
    });
  }
  return checked.ended === "checked" && notDeleted ? { ...checked, notDeleted } : checked;
}
