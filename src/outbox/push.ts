import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutboxRefusal } from "./errors.ts";
import { git, gitAsk, gitOk, redact, remoteAccess } from "./git.ts";

export type PushPlan = {
  repoDir: string;
  url: string;
  branch: string;
  base: string;
  /** The commit to send, one of the branch. Default: the branch's tip. */
  commit: string | undefined;
  token: () => Promise<string>;
  /** How long one git command may take. */
  timeoutMs: number | undefined;
  /** The commit a branch points to on GitHub, or undefined if there is no such branch. */
  remoteHead: (branch: string) => Promise<string | undefined>;
  /** Aborted: nothing is sent that has not been started. */
  signal?: AbortSignal | undefined;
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
  const { repoDir, branch, base, url, timeoutMs } = plan;
  const inRepo = async (...args: string[]) =>
    (await gitOk(["-C", repoDir, ...args], {}, timeoutMs)).trim();
  if ((await inRepo("rev-parse", "--is-shallow-repository")) === "true") {
    throw new OutboxRefusal(
      "shallow-repo",
      `${repoDir} is a shallow clone, so the history to check and push is missing; ` +
        "run: git fetch --unshallow",
    );
  }
  const ref = `refs/heads/${branch}^{commit}`;
  if (!(await gitAsk(["-C", repoDir, "rev-parse", "--verify", "--quiet", ref], timeoutMs))) {
    throw new OutboxRefusal("no-branch", `the main repo has no branch ${branch}`);
  }
  const head = plan.commit ?? (await inRepo("rev-parse", ref));

  const remote = await plan.remoteHead(branch);
  if (remote === head) return { sent: false, head };
  const baseHead = await plan.remoteHead(base);
  if (baseHead === undefined) {
    throw new OutboxRefusal("no-branch", `GitHub has no base branch ${base}`);
  }

  const objects = await inRepo("rev-parse", "--path-format=absolute", "--git-path", "objects");
  const dir = await mkdtemp(join(tmpdir(), "maromflow-push-"));
  try {
    await gitOk(["init", "--quiet", "--bare", "--template=", dir], {}, timeoutMs);
    await writeFile(join(dir, "objects", "info", "alternates"), `${objects}\n`);
    const ask = (...args: string[]) => gitAsk(["--git-dir", dir, ...args], timeoutMs);
    const read = async (...args: string[]) =>
      (await gitOk(["--git-dir", dir, ...args], {}, timeoutMs)).trim();

    const talk = async (...args: string[]) => {
      const access = remoteAccess(url, await plan.token());
      const command = ["--git-dir", dir, ...access.args, ...args];
      const result = await git(command, access.env, timeoutMs);
      return { ...result, stderr: redact(result.stderr, access.secrets) };
    };

    const need = async (sha: string, ref: string) => {
      if (await ask("cat-file", "-e", sha)) return;
      const fetched = await talk("fetch", "--quiet", "--no-tags", url, `refs/heads/${ref}`);
      if (fetched.code !== 0) throw new Error(`fetching ${ref} failed: ${fetched.stderr.trim()}`);
    };

    const isAncestor = (ancestor: string, of: string) =>
      ask("merge-base", "--is-ancestor", ancestor, of);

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

    if (!(await ask("merge-base", baseHead, head))) {
      throw new OutboxRefusal("no-branch", `${branch} shares no history with ${base}`);
    }
    const workflows = await changedWorkflows(read, head, baseHead, remote);
    if (workflows.length > 0) throw workflowRefusal(branch, workflows);

    plan.signal?.throwIfAborted();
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
  read: (...args: string[]) => Promise<string>,
  head: string,
  baseHead: string,
  remote: string | undefined,
): Promise<string[]> {
  const run = async (...args: string[]) => paths(await read(...args));
  const diff = (from: string, to: string) =>
    run("diff-tree", "-r", "--no-renames", "--name-only", "-z", from, to);
  const forkOf = (commit: string) => read("merge-base", baseHead, commit);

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
  // Different from the fork point, unless it is a change the branch on GitHub already holds and
  // keeps as it is. A file that only the base changed is not such a change: keeping "ours" over it
  // reverts it.
  const sinceFork = await diff(await forkOf(head), head);
  const sinceRemote = new Set(remote === undefined ? sinceFork : await diff(remote, head));
  const already = new Set(remote === undefined ? [] : await diff(await forkOf(remote), remote));
  const kept = sinceFork.filter((path) => sinceRemote.has(path) || !already.has(path));
  const all = [...inCommits, ...kept];
  return [...new Set(all.filter(isWorkflowPath))].sort();
}
