import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutboxRefusal } from "./errors.ts";
import { git, gitOk, redact, remoteAccess } from "./git.ts";

export type PushPlan = {
  repoDir: string;
  url: string;
  branch: string;
  base: string;
  token: () => Promise<string>;
  /** The commit a branch points to on GitHub, or undefined if there is no such branch. */
  remoteHead: (branch: string) => Promise<string | undefined>;
};

export type Pushed = { sent: boolean; head: string };

function isWorkflowPath(path: string): boolean {
  const lower = path.toLowerCase();
  // `.github` or `.github/workflows` themselves show up when one is a link or a submodule.
  return (
    lower === ".github" || lower === ".github/workflows" || lower.startsWith(".github/workflows/")
  );
}

function paths(output: string): string[] {
  return output
    .split("\0")
    .map((path) => path.replace(/^\n+/, ""))
    .filter((path) => path !== "");
}

/**
 * Pushes the Job's branch from the main repo's objects through an empty repository of our own, so
 * that no hook, remote, URL rewrite or other config of any existing repository takes part.
 */
export async function pushBranch(plan: PushPlan): Promise<Pushed> {
  const { repoDir, branch, base, url } = plan;
  const found = await git([
    "-C",
    repoDir,
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}^{commit}`,
  ]);
  if (found.code !== 0) {
    throw new OutboxRefusal("no-branch", `the main repo has no branch ${branch}`);
  }
  const head = found.stdout.trim();

  const remote = await plan.remoteHead(branch);
  if (remote === head) return { sent: false, head };
  const baseHead = await plan.remoteHead(base);
  if (baseHead === undefined) {
    throw new OutboxRefusal("no-branch", `GitHub has no base branch ${base}`);
  }

  const objects = (
    await gitOk(["-C", repoDir, "rev-parse", "--path-format=absolute", "--git-path", "objects"])
  ).trim();
  const dir = await mkdtemp(join(tmpdir(), "maromflow-push-"));
  try {
    await gitOk(["init", "--quiet", "--bare", "--template=", dir]);
    await writeFile(join(dir, "objects", "info", "alternates"), `${objects}\n`);
    const own = (...args: string[]) => git(["--git-dir", dir, ...args]);

    const talk = async (...args: string[]) => {
      const access = remoteAccess(url, await plan.token());
      const result = await git(["--git-dir", dir, ...access.args, ...args], access.env);
      return { ...result, stderr: redact(result.stderr, access.secrets) };
    };

    const need = async (sha: string, ref: string) => {
      if ((await own("cat-file", "-e", `${sha}^{commit}`)).code === 0) return;
      const fetched = await talk("fetch", "--quiet", "--no-tags", url, `refs/heads/${ref}`);
      if (fetched.code !== 0) throw new Error(`fetching ${ref} failed: ${fetched.stderr.trim()}`);
    };

    const isAncestor = async (ancestor: string, of: string) =>
      (await own("merge-base", "--is-ancestor", ancestor, of)).code === 0;

    await need(baseHead, base);
    if (remote !== undefined) {
      await need(remote, branch);
      // An earlier push arrived and the branch has moved on since: nothing left to send.
      if (await isAncestor(head, remote)) return { sent: false, head };
      if (!(await isAncestor(remote, head))) {
        throw new OutboxRefusal(
          "diverged",
          `${branch} on GitHub has commits that the main repo does not have; ` +
            "the Outbox never force-pushes",
        );
      }
    }

    const fork = await own("merge-base", baseHead, head);
    if (fork.code !== 0) {
      throw new OutboxRefusal("no-branch", `${branch} shares no history with ${base}`);
    }
    const workflows = await changedWorkflows(dir, head, baseHead, fork.stdout.trim(), remote);
    if (workflows.length > 0) throw workflowRefusal(branch, workflows);

    const pushed = await talk(
      "push",
      "--porcelain",
      "--no-verify",
      url,
      `${head}:refs/heads/${branch}`,
    );
    if (pushed.code !== 0) {
      const why = `${pushed.stdout}${pushed.stderr}`.trim();
      if (/without `?workflows?`? (scope|permission)/i.test(why)) throw workflowRefusal(branch, []);
      throw new Error(`pushing ${branch} failed: ${why}`);
    }
    return { sent: true, head };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function workflowRefusal(branch: string, files: string[]): OutboxRefusal {
  return new OutboxRefusal(
    "workflow-files",
    `not pushing ${branch}: it changes CI workflow files (${files.join(", ") || "see GitHub"}), ` +
      "which the App may not write. Push the branch yourself after reading them, or drop the change.",
    files,
  );
}

/**
 * The workflow files this push would change: in any commit GitHub does not have yet (so that a
 * change and its revert both count), or between the two ends of the push.
 */
async function changedWorkflows(
  dir: string,
  head: string,
  baseHead: string,
  fork: string,
  remote: string | undefined,
): Promise<string[]> {
  const run = async (...args: string[]) => paths(await gitOk(["--git-dir", dir, ...args]));
  const diff = (from: string) =>
    run("diff-tree", "-r", "--no-renames", "--name-only", "-z", from, head);

  const inCommits = await run(
    "log",
    "--no-renames",
    // A merge counts only for what differs from all its parents, not for what the base brought.
    "--diff-merges=combined",
    "--name-only",
    "-z",
    "--format=",
    head,
    "--not",
    baseHead,
    ...(remote === undefined ? [] : [remote]),
  );
  // Different from the fork point, and also from what the branch on GitHub already holds.
  const sinceFork = await diff(fork);
  const sinceRemote = new Set(remote === undefined ? sinceFork : await diff(remote));
  const all = [...inCommits, ...sinceFork.filter((path) => sinceRemote.has(path))];
  return [...new Set(all.filter(isWorkflowPath))].sort();
}
