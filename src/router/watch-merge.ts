/**
 * Merges the base branch into the Job's branch by script, with plumbing only: no hook runs, and
 * attributes, which could choose a merge driver, are those of the base.
 */
import { git, gitOk } from "../outbox/git.ts";
import { advanceBranch, openRepo } from "../worker/clone.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "maromflow",
  GIT_AUTHOR_EMAIL: "maromflow@localhost",
  GIT_COMMITTER_NAME: "maromflow",
  GIT_COMMITTER_EMAIL: "maromflow@localhost",
};

export interface Merge {
  checkout: string;
  worktree: string;
  branch: string;
  /** The ref of the base branch. */
  base: string;
  message: string;
}

/** False when the merge has conflicts; nothing is changed then. */
export async function mergeBase({ checkout, worktree, branch, base, message }: Merge) {
  const at = async (ref: string) => (await gitOk(["-C", checkout, "rev-parse", ref])).trim();
  const head = await at(`refs/heads/${branch}`);
  const other = await at(`${base}^{commit}`);
  const merged = await git([
    "-C",
    checkout,
    `--attr-source=${other}`,
    "merge-tree",
    "--write-tree",
    "--no-messages",
    head,
    other,
  ]);
  if (merged.code === 1) return false;
  if (merged.code !== 0) throw new Error(`git merge-tree failed: ${merged.stderr.trim()}`);
  const tree = merged.stdout.split("\n", 1)[0] as string;
  const commit = await gitOk(
    ["-C", checkout, "commit-tree", tree, "-p", head, "-p", other, "-m", message],
    IDENTITY,
  );
  await advanceBranch(await openRepo(worktree, branch, base), commit.trim());
  return true;
}
