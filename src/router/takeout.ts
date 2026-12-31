/**
 * Takes changes to CI workflow files off a Job's branch. A later commit that undoes them would not
 * do: the Outbox pushes no history that changes such a file. So the branch, which GitHub does not
 * have yet, becomes one commit without them. The commits it had are kept under a ref.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { gitOk } from "../outbox/git.ts";

export async function takeOut(options: {
  worktree: string;
  branch: string;
  base: string;
  files: string[];
  /** For a temporary index, and the name of the ref that keeps the old commits. */
  jobDir: string;
  issue: number;
}): Promise<void> {
  const { worktree, branch, base, files, jobDir, issue } = options;
  const index = join(jobDir, "takeout-index");
  const env = {
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: "maromflow",
    GIT_AUTHOR_EMAIL: "maromflow@localhost",
    GIT_COMMITTER_NAME: "maromflow",
    GIT_COMMITTER_EMAIL: "maromflow@localhost",
  };
  const run = async (...args: string[]) =>
    (await gitOk(["-C", worktree, "--literal-pathspecs", ...args], env)).trim();
  const records = async (...args: string[]) => (await run(...args)).split("\0").filter(Boolean);
  rmSync(index, { force: true });
  try {
    const head = await run("rev-parse", `refs/heads/${branch}`);
    const fork = await run("merge-base", base, head);
    await run("read-tree", head);
    const changed = await records("ls-files", "-z", "--", ...files);
    if (changed.length > 0) await run("update-index", "--force-remove", "--", ...changed);
    for (const record of await records(
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      fork,
      "--",
      ...files,
    )) {
      const [mode, , object, path] = record.match(/^(\d+) (\S+) (\S+)\t([\s\S]*)$/)?.slice(1) ?? [];
      await run("update-index", "--add", "--cacheinfo", `${mode},${object},${path}`);
    }
    const tree = await run("write-tree");
    const message = "The Job's work, without its changes to CI workflow files";
    const made = await run("commit-tree", tree, "-p", fork, "-m", message);
    await run("update-ref", `refs/maromflow/${issue}/before-takeout-${head.slice(0, 12)}`, head);
    // Moves the branch and the worktree, and refuses rather than lose a change of the owner's.
    await gitOk(["-C", worktree, `--attr-source=${base}`, "reset", "--quiet", "--keep", made]);
  } finally {
    rmSync(index, { force: true });
  }
}
