/** Installs and verifies the Job's branch in a fresh clone, of which nothing is taken back. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeClone, openRepo, removeTree, unlock } from "./clone.ts";
import { git } from "./git.ts";
import { copyHome, makeStageDir } from "./job-folder.ts";
import { runScript, type ScriptEnd, type ScriptWalls, type StepFolder } from "./script.ts";

export interface CheckOptions extends Omit<ScriptWalls, "repo"> {
  worktree: string;
  branch: string;
  baseBranch: string;
  /** The Job's cache. The commands get a copy of it as their home folder. */
  cache: string;
  /**
   * The home folder is the cache itself, which is thereby filled. Only for code of the base
   * branch, before any Worker: what is in the cache is trusted by every later Stage.
   */
  fill?: boolean;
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
      /** Why the clone or the home folder is still there. */
      notDeleted?: string;
    }
  | { ended: "interrupted" };

export async function checkBranch(options: CheckOptions): Promise<Checked> {
  const { worktree, branch, baseBranch, cache, fill, install, verify, localPorts, ...walls } =
    options;
  const repo = await openRepo(worktree, branch, baseBranch);
  const { jobDir, stageDir } = makeStageDir(options.jobDir, repo);
  const clone = join(stageDir, "clone");
  const home = fill ? cache : join(stageDir, "home");
  let notDeleted: string | undefined;
  let checked: Checked;
  try {
    await makeClone(clone, repo);
    if (fill) mkdirSync(cache, { recursive: true, mode: 0o700 });
    else await copyHome(cache, home);
    // Read before anything of the branch has run.
    const commit = await git(clone, ["rev-parse", "HEAD"]);

    const run = (folder: StepFolder, command: string): Promise<ScriptEnd> =>
      runScript({
        ...walls,
        jobDir,
        repo,
        clone,
        home,
        command,
        dir: join(stageDir, folder),
        ...(folder === "verify" ? { ...(localPorts && { localPorts }) } : { install: true }),
      });
    const steps = async (): Promise<Checked> => {
      if (install !== undefined) {
        let end = await run("install", install);
        // A registry can be away for a moment, which is no fault of the code. A Stage that fills
        // the cache is tried again as a whole. One that hangs is not given its time twice.
        if (end.ended === "failed" && !end.timedOut && !fill) {
          end = await run("install-again", install);
        }
        if (end.ended === "interrupted") return end;
        if (end.ended === "failed") {
          const { how, output } = end;
          return {
            ended: "checked",
            commit,
            failed: { step: "install", command: install, how, output },
          };
        }
      }
      // Every later Stage copies it, and one unreadable file would fail them all.
      if (fill) await unlock(cache);
      if (verify !== undefined) {
        const end = await run("verify", verify);
        if (end.ended === "interrupted") return end;
        if (end.ended === "failed") {
          const { how, output } = end;
          return {
            ended: "checked",
            commit,
            failed: { step: "verify", command: verify, how, output },
          };
        }
      }
      return { ended: "checked", commit };
    };
    checked = await steps();
  } finally {
    for (const folder of fill ? [clone] : [clone, home]) {
      await removeTree(folder).catch((error: Error) => {
        notDeleted = `${folder}: ${error.message}`;
      });
    }
  }
  return checked.ended === "checked" && notDeleted ? { ...checked, notDeleted } : checked;
}
