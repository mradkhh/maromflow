/**
 * After a merge: removes the Job's worktree and local branch, and only when it is certain that
 * nothing is lost with them. Whatever does not hold, or cannot be checked, keeps both.
 */
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDraft } from "../gate/drafts.ts";
import { gitAsk, gitOk } from "../outbox/git.ts";
import { git, gitBytes, gitHeard } from "../worker/git.ts";
import { orcaTerminals, removeWorktree } from "../worker/orca.ts";
import { busyIn } from "../worker/process-tree.ts";
import { type baseBranches, baseRef } from "./base.ts";
import { explain, isRateLimit, isTokenError, isTransient } from "./errors.ts";
import { worktreeOf, worktrees } from "./stages.ts";
import { type JobState, saveJob } from "./state.ts";

/** How often a step that did not get through is tried before everything is kept. */
const MAX_TRIES = 3;

export interface Cleaning {
  configDir: string;
  checkout: string;
  orcaBin: string;
  base: ReturnType<typeof baseBranches>;
  /** Takes turns with the Stages for what changes the checkout's worktrees. */
  worktrees: <T>(work: () => Promise<T>) => Promise<T>;
  log: (line: string) => void;
}

/** A reason to keep that no later try changes. */
class Keep extends Error {}

/** Something runs there. That ends by itself or the human ends it, so it counts as no try. */
class Busy extends Error {}

export async function cleanUp(cleaning: Cleaning, job: JobState): Promise<void> {
  const { cleanup } = job;
  if (!cleanup || cleanup.kept) return;
  const { configDir, log } = cleaning;
  const path = job.worktree ?? cleaning.checkout;
  try {
    const before = cleanup.waiting?.why;
    delete cleanup.waiting;
    await cleaning
      .worktrees(() => remove(cleaning, job, cleanup.head))
      .catch((error) => {
        if (!(error instanceof Busy)) throw error;
        cleanup.waiting = { why: error.message, path };
        if (error.message !== before) {
          log(`#${job.issue}: the clean-up waits: ${error.message} (${path})`);
        }
      });
    if (cleanup.waiting) return saveJob(configDir, job);
    delete job.cleanup;
    log(`#${job.issue}: the worktree and the local branch are removed`);
  } catch (error) {
    // About GitHub as a whole, or an outage: nothing is counted.
    if (isRateLimit(error) || isTokenError(error) || isTransient(error)) throw error;
    cleanup.tries = (cleanup.tries ?? 0) + 1;
    if (error instanceof Keep || cleanup.tries >= MAX_TRIES) {
      cleanup.kept = { why: explain(error), path };
      log(`#${job.issue}: the worktree and the branch are kept: ${explain(error)} (${path})`);
    }
  }
  saveJob(configDir, job);
}

/** Every step can be done again: what is gone already is passed over. */
async function remove(cleaning: Cleaning, job: JobState, head: string): Promise<void> {
  const { checkout, orcaBin, base } = cleaning;
  const { branch } = job;
  const ref = `refs/heads/${branch}`;
  const repo = ["-C", checkout];

  /** The branch's tip, if the branch is there and all of it was merged. */
  const mergedTip = async () => {
    const found = await gitOk([...repo, "for-each-ref", "--format=%(objectname)", ref]);
    const tip = found.trim();
    if (!tip) return undefined;
    const have = await git(checkout, ["cat-file", "-e", `${head}^{commit}`]).then(
      () => true,
      () => false,
    );
    // Commits that were added on GitHub, and merged from there.
    if (!have) await base.fetchPull((job.watch as NonNullable<JobState["watch"]>).pull);
    if (!(await gitAsk([...repo, "merge-base", "--is-ancestor", tip, head]))) {
      throw new Keep("the branch has commits that were not merged");
    }
    await checkReflog(checkout, { at: checkout, ref, tip, head });
    return tip;
  };

  const listed = await worktrees(checkout);
  const path = listed.find((worktree) => worktree.branch === branch)?.path;
  // The Job's worktree, if git still has it: the human may have removed it.
  const own = listed.find((worktree) => worktree.path === job.worktree);
  if (path === undefined && !own && (await mergedTip()) === undefined) return;
  if (job.worktree === undefined) {
    throw new Keep("maromflow has no record that it made the worktree");
  }
  if (own && own.branch !== branch) throw new Keep("its worktree is not on the branch");
  if (!own && existsSync(job.worktree) && (await mergedTip()) !== undefined) {
    throw new Keep("its folder is still there, but git no longer knows it as a worktree");
  }

  if (path !== undefined) {
    if (path !== job.worktree || realpathSync(checkout) === path) {
      throw new Keep("the branch is checked out in another folder than the Job's worktree");
    }
    if (!existsSync(path)) {
      throw new Keep("its folder is gone; `git worktree prune` makes git forget it");
    }
    const check = async () => {
      await mergedTip();
      await checkWorktree(checkout, job, path, head);
    };
    await check();
    const orca = orcaTerminals(orcaBin);
    const place = `path:${path}`;
    const ours = new RegExp(
      `^maromflow (exit #${job.issue}$|gate #${job.issue} |${job.issue} \\d)`,
    );
    for (const { handle, title } of await orca.live(place)) {
      if (ours.test(title)) await orca.close(handle);
    }
    // Once more, after the terminals are closed.
    await check();
    // Last, right before the removal: Orca would stop what runs in the terminals that are left.
    const others = (await orca.live(place)).map(({ handle }) => handle);
    const busy = busyIn(path, others);
    if (busy) throw new Busy(busy);
    await removeWorktree(orcaBin, path);
    if ((await worktreeOf(checkout, branch)) !== undefined) {
      throw new Error("Orca has not removed the worktree");
    }
  }

  const tip = await mergedTip();
  if (tip === undefined) return;
  if ((await worktreeOf(checkout, branch)) !== undefined) {
    throw new Keep("the branch is checked out again");
  }
  // Fails if the branch has moved since it was checked.
  await gitOk([...repo, "update-ref", "-d", ref, tip]);
  // Its settings, if it has any; `git` fails when it has none.
  await git(checkout, ["config", "--remove-section", `branch.${branch}`]).catch(() => {});
}

/**
 * Throws unless every commit that the reflog of `ref` names is kept without it. The reflog goes with
 * the branch or the worktree, and may be all that names a commit that was amended, reset away or
 * made on a detached HEAD. Kept are the commits of the merged head and of any branch, tag, remote
 * ref or ref of maromflow's own. Without a whole reflog this cannot be told, and that keeps too.
 */
async function checkReflog(
  checkout: string,
  { at, ref, tip, head }: { at: string; ref: string; tip: string; head: string },
): Promise<void> {
  const logged = await git(at, ["config", "--type=bool", "core.logAllRefUpdates"]).catch(() => "");
  const read = await gitHeard(at, ["reflog", "show", "--format=%H", ref, "--"]);
  const named = read.stdout.split("\n").filter(Boolean);
  if (logged === "false" || read.stderr !== "" || named[0] !== tip) {
    throw new Keep(`git has no whole reflog of ${ref}, so commits that only it names may be lost`);
  }
  const asked = [...new Set(named), `^${head}`].join("\n");
  const kept = ["--not", "--branches", "--tags", "--remotes", "--glob=refs/maromflow/"];
  const list = ["rev-list", "--max-count=1", "--ignore-missing", "--stdin", ...kept];
  const lost = (await gitBytes(checkout, list, Buffer.from(`${asked}\n`))).toString().trim();
  if (lost) {
    throw new Keep(
      `only the reflog of ${ref} names commit ${lost.slice(0, 7)}, which was not merged`,
    );
  }
}

/** Throws unless the worktree holds nothing that only it holds. */
async function checkWorktree(
  checkout: string,
  job: JobState,
  path: string,
  merged: string,
): Promise<void> {
  const { branch } = job;
  const head = await git(path, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
  if (head !== `refs/heads/${branch}`) throw new Keep("its worktree is not on the branch");
  const tip = await git(path, ["rev-parse", "HEAD"]);
  await checkReflog(checkout, { at: path, ref: "HEAD", tip, head: merged });
  const gitDir = await git(path, ["rev-parse", "--absolute-git-dir"]);
  const underWay = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-apply",
    "rebase-merge",
    "sequencer",
  ].some((name) => existsSync(join(gitDir, name)));
  if (underWay) throw new Keep("a merge, rebase or the like is under way in its worktree");
  // A file that is assumed unchanged or skipped would not show as changed.
  const index = await git(path, ["ls-files", "-v", "-z"]);
  if (index.split("\0").some((entry) => entry !== "" && !entry.startsWith("H "))) {
    throw new Keep("git is told to overlook files of its worktree");
  }
  const status = await gitHeard(path, [
    // The branch chooses no filter that runs on this machine.
    `--attr-source=${baseRef(job.base)}`,
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
    "--ignore-submodules=none",
  ]);
  // git says on the side what it could not read, and leaves it out of the list.
  if (status.stderr !== "") throw new Keep(`git cannot see all of its worktree: ${status.stderr}`);
  for (const entry of status.stdout.split("\0").filter(Boolean)) {
    const file = entry.slice(3);
    if (entry.startsWith("!! ") && (await isDraft(path, file))) continue;
    const what = entry.startsWith("!! ") ? "ignored" : "changed or new";
    throw new Keep(`its worktree holds ${what} files, such as ${file}`);
  }
  // The stash is one for all worktrees: git names the branch a stash was made on.
  const stashes = await git(path, ["stash", "list", "--format=%gs"]);
  const made = stashes.split("\n").some((subject) => {
    return subject.startsWith(`WIP on ${branch}:`) || subject.startsWith(`On ${branch}:`);
  });
  if (made) throw new Keep("a stash was made on the branch");
}
