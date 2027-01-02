/** The worktree of a Job that is rebuilt. Nothing that the checkout holds is lost by it. */
import { git, gitAsk, gitOk } from "../outbox/git.ts";
import type { Policy } from "../settings/policy.ts";
import { newWorktree, worktreeOf } from "./stages.ts";
import type { JobState } from "./state.ts";

export interface Making {
  policy: Policy;
  worktrees: <T>(work: () => Promise<T>) => Promise<T>;
  orcaBin: string;
  log: (line: string) => void;
}

/** Where a branch's tip is kept while Orca makes it anew with its worktree. */
const ASIDE = "refs/maromflow/rebuild/";

export const tipOf = async (checkout: string, ref: string) => {
  const found = await git(["-C", checkout, "rev-parse", "--verify", "--quiet", ref]);
  return found.code === 0 ? found.stdout.trim() : undefined;
};

export const asideTip = (checkout: string, issue: number, branch: string) =>
  tipOf(checkout, `${ASIDE}${issue}/${branch}`);

/** The branches that an earlier rebuild of the issue's Job put aside and did not finish. */
export async function asideBranches(checkout: string, issue: number): Promise<string[]> {
  const prefix = `${ASIDE}${issue}/`;
  const listed = await gitOk(["-C", checkout, "for-each-ref", "--format=%(refname)", prefix]);
  return listed
    .split("\n")
    .filter(Boolean)
    .map((ref) => ref.slice(prefix.length));
}

/**
 * Keeps what only the reflog of `branch` names, such as a commit that was amended or reset away:
 * the reflog goes with the branch.
 */
async function keepReflog(checkout: string, issue: number, branch: string, tip: string) {
  const ref = `refs/heads/${branch}`;
  const log = await git(["-C", checkout, "reflog", "show", "--format=%H", ref, "--"]);
  for (const commit of new Set(log.stdout.split("\n").filter(Boolean))) {
    if (await gitAsk(["-C", checkout, "merge-base", "--is-ancestor", commit, tip])) continue;
    const kept = `refs/maromflow/kept/${issue}/${commit}`;
    await gitOk(["-C", checkout, "update-ref", kept, commit]);
  }
}

/**
 * Makes sure the Job's branch has a worktree, at `tip`. A branch that is there without one is moved
 * aside while Orca makes both, and `tip` is kept under a ref of maromflow's own until it has.
 */
export async function worktreeAt(context: Making, job: JobState, tip: string): Promise<void> {
  const { policy, worktrees } = context;
  const { checkout } = policy;
  await worktrees(async () => {
    const ref = `refs/heads/${job.branch}`;
    const aside = `${ASIDE}${job.issue}/${job.branch}`;
    const dropAside = () => gitOk(["-C", checkout, "update-ref", "-d", aside]);
    const madeAt = (folder: string) => {
      job.asked = true;
      job.worktree = folder;
    };
    const there = await worktreeOf(checkout, job.branch);
    if (there !== undefined) {
      const kept = await tipOf(checkout, aside);
      if (kept === undefined) return;
      // A rebuild was stopped once Orca had made this worktree: it is maromflow's own.
      if (await gitAsk(["-C", checkout, "merge-base", "--is-ancestor", kept, ref])) {
        await dropAside();
      }
      return madeAt(there);
    }
    await gitOk(["-C", checkout, "update-ref", aside, tip]);
    if ((await tipOf(checkout, ref)) !== undefined) {
      await keepReflog(checkout, job.issue, job.branch, tip);
      await gitOk(["-C", checkout, "update-ref", "-d", ref, tip]);
    }
    const problem = await newWorktree(context, job, tip);
    if (problem) {
      const why = "why" in problem ? problem.why : "Orca made no worktree.";
      throw new Error(`${why} Its commits are kept at ${aside}.`);
    }
    await dropAside();
    const made = await worktreeOf(checkout, job.branch);
    if (made !== undefined) madeAt(made);
  });
}
