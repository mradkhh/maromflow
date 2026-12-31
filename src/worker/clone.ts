import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { git, isAncestor } from "./git.ts";

/**
 * Git metadata that redirects git or makes it run something. Each is pre-created where needed and
 * write-denied to the Worker.
 */
export const PROTECTED_GIT_PATHS = [
  "config",
  "hooks",
  "commondir",
  "config.worktree",
  "info/attributes",
  "objects/info/alternates",
];

/** Files `srt` mounts over the working folder while a command runs, and maromflow's own folder. */
const EXCLUDE = `
/.bashrc
/.bash_profile
/.zshrc
/.zprofile
/.profile
/.gitconfig
/.gitmodules
/.ripgreprc
/.mcp.json
/.vscode
/.idea
/.claude/commands
/.claude/agents
/.maromflow/
`;

export interface Repo {
  /** The Orca worktree that has the Job's branch checked out. */
  worktree: string;
  branch: string;
  /**
   * The tip of the base branch. Git reads attributes from it, so that the content of the Job's
   * branch chooses no filter on the host.
   */
  base: string;
  /** The main repo's git folder. */
  commonDir: string;
  /** Folders of the main repo that the sandbox hides. */
  hidden: string[];
  /** Object stores the shared clone reads from. */
  objectDirs: string[];
}

/** Checks what the caller gave. */
export async function openRepo(
  worktree: string,
  branch: string,
  baseBranch: string,
): Promise<Repo> {
  const root = realpathSync(worktree);
  const head = await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
  if (head !== `refs/heads/${branch}`) {
    throw new Error(`${worktree} does not have the branch "${branch}" checked out`);
  }
  const base = await git(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${baseBranch}^{commit}`,
  ]).catch(() => {
    throw new Error(`there is no base branch "${baseBranch}"`);
  });
  const commonDir = realpathSync(
    await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  const worktrees = (await git(root, ["worktree", "list", "--porcelain"]))
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((path) => existsSync(path));
  const mainCheckout = basename(commonDir) === ".git" ? [dirname(commonDir)] : [];
  return {
    worktree: root,
    branch,
    base,
    commonDir,
    hidden: [...new Set([root, commonDir, ...mainCheckout, ...worktrees])],
    objectDirs: objectDirs(join(commonDir, "objects")),
  };
}

function objectDirs(first: string): string[] {
  const found = [realpathSync(first)];
  for (const dir of found) {
    const alternates = join(dir, "info", "alternates");
    if (!existsSync(alternates)) continue;
    for (const line of readFileSync(alternates, "utf8").split("\n")) {
      if (line === "" || line.startsWith("#")) continue;
      const next = realpathSync(resolve(dir, line));
      if (!found.includes(next)) found.push(next);
    }
  }
  return found;
}

/**
 * Makes a fresh shared clone for one Stage. The host writes in a clone only here, before a Worker
 * has touched it.
 */
export async function makeClone(clone: string, repo: Repo): Promise<void> {
  await git(dirname(clone), [
    "clone",
    "--quiet",
    "--shared",
    "--template=",
    "--no-checkout",
    // A Stage reads `HEAD` as a file, whatever format the user's git makes by default.
    "--ref-format=files",
    "--branch",
    repo.branch,
    repo.commonDir,
    clone,
  ]);
  const gitDir = join(clone, ".git");
  mkdirSync(join(gitDir, "info"), { recursive: true });
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  for (const [key, fallback] of [
    ["user.name", "maromflow"],
    ["user.email", "maromflow@localhost"],
  ] as const) {
    const value = await git(repo.worktree, ["config", "--get", key]).catch(() => fallback);
    await git(clone, ["config", key, value]);
  }
  writeFileSync(join(gitDir, "info", "exclude"), EXCLUDE);
  writeFileSync(join(gitDir, "info", "attributes"), "");
  writeFileSync(join(gitDir, "config.worktree"), "");
  writeFileSync(join(gitDir, "commondir"), ".\n");
  await git(clone, [`--attr-source=${repo.base}`, "checkout", "--quiet", "--force", repo.branch]);
}

/** The content of the protected git metadata, to compare before and after a Worker. */
export function gitMetadata(clone: string): string {
  const entries = PROTECTED_GIT_PATHS.map((name) => {
    const path = join(clone, ".git", name);
    return [name, lstatSync(path).isDirectory() ? readdirSync(path) : readFileSync(path, "utf8")];
  });
  return JSON.stringify(entries);
}

/** Refuses anything that is not a plain file or folder: a link could lead git out of the clone. */
function assertPlain(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) assertPlain(join(path, name));
  } else if (!stat.isFile()) {
    throw new Error(`the clone holds something that is no plain file or folder: ${path}`);
  }
}

/**
 * Checks the clone a Worker leaves, before any host git reads it. `metadata` is what
 * `gitMetadata` gave before the Worker.
 */
export function inspectClone(clone: string, metadata: string): void {
  if (!lstatSync(clone).isDirectory() || !lstatSync(join(clone, ".git")).isDirectory()) {
    throw new Error("the clone's git folder was replaced");
  }
  assertPlain(join(clone, ".git"));
  if (gitMetadata(clone) !== metadata) throw new Error("the clone's git metadata changed");
}

/** Whether the Worker left the clone on the Job's branch. Call `inspectClone` first. */
export function onBranch(clone: string, repo: Repo): boolean {
  return readFileSync(join(clone, ".git", "HEAD"), "utf8") === `ref: refs/heads/${repo.branch}\n`;
}

/**
 * Takes the Job's branch of the clone into the main repo, as `ref`. It is fetched into a
 * quarantine repository first, so that a refused branch leaves nothing in the main repo. Returns
 * its tip, or null when it holds nothing new. Call `inspectClone` first.
 */
export async function takeCommits(
  clone: string,
  repo: Repo,
  quarantine: string,
  ref: string,
): Promise<string | null> {
  const format = await git(repo.worktree, ["rev-parse", "--show-object-format"]);
  await git(dirname(quarantine), [
    "init",
    "--quiet",
    "--bare",
    "--template=",
    `--object-format=${format}`,
    "--ref-format=files",
    quarantine,
  ]);
  mkdirSync(join(quarantine, "objects", "info"), { recursive: true });
  writeFileSync(
    join(quarantine, "objects", "info", "alternates"),
    `${repo.objectDirs.join("\n")}\n`,
  );
  const fetch = (cwd: string, from: string, refspec: string) =>
    git(cwd, [
      "-c",
      "transfer.fsckObjects=true",
      "-c",
      "fetch.fsckObjects=true",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      from,
      refspec,
    ]);
  try {
    await fetch(quarantine, clone, `refs/heads/${repo.branch}:refs/heads/taken`);
    const tip = await git(quarantine, ["rev-parse", "refs/heads/taken"]);
    const current = await git(repo.worktree, ["rev-parse", `refs/heads/${repo.branch}`]);
    if (await isAncestor(quarantine, tip, current)) return null;
    await fetch(repo.worktree, quarantine, `+refs/heads/taken:${ref}`);
    return tip;
  } finally {
    rmSync(quarantine, { recursive: true, force: true });
  }
}

/** Fast-forwards the Job's branch and its worktree to `tip`. No file of the worktree is lost. */
export async function advanceBranch(repo: Repo, tip: string): Promise<string[]> {
  const { worktree, branch } = repo;
  if ((await git(worktree, ["symbolic-ref", "--quiet", "HEAD"])) !== `refs/heads/${branch}`) {
    throw new Error(`the worktree left the branch "${branch}"`);
  }
  const before = await git(worktree, ["rev-parse", "HEAD"]);
  if (!(await isAncestor(worktree, before, tip))) {
    throw new Error("the branch moved on, or a commit it already had was changed");
  }
  await git(worktree, [
    `--attr-source=${repo.base}`,
    "merge",
    "--quiet",
    "--ff-only",
    "--no-autostash",
    "--no-overwrite-ignore",
    tip,
  ]);
  return (await git(worktree, ["rev-list", "--reverse", `${before}..${tip}`])).split("\n");
}

/** How large the archive of a clone may be, and how long making it may take. */
export interface ArchiveLimit {
  bytes: number;
  timeoutMs: number;
}

const run = promisify(execFile);

/** A Worker can take away the permissions that reading and deleting need. */
/** Links in it are not followed. */
export const unlock = (path: string) => run("chmod", ["-R", "u+rwX", path]);

/**
 * Keeps the files a Worker left as one archive, for the human, without any git folder: git run in a
 * copy would trust what a Worker wrote. Throws, and leaves no archive, when a limit is passed.
 */
export async function archiveClone(
  clone: string,
  archive: string,
  limit: ArchiveLimit,
): Promise<void> {
  await unlock(clone);
  // Installed packages are not the Worker's work, and would fill the archive.
  const without = ["--exclude=.git", "--exclude=node_modules"];
  const tar = ["--sparse", ...without, "-cf", archive, "-C", dirname(clone), basename(clone)];
  // The shell's limit on the size of a file it writes is in blocks of 1024 bytes.
  const script = 'ulimit -f "$1" && shift && exec tar "$@"';
  try {
    await run("bash", ["-c", script, "bash", `${Math.ceil(limit.bytes / 1024)}`, ...tar], {
      timeout: limit.timeoutMs,
      killSignal: "SIGKILL",
    });
  } catch {
    rmSync(archive, { force: true });
    throw new Error(
      `the files were over ${limit.bytes} bytes, took over ${limit.timeoutMs} ms, or could not be read`,
    );
  }
}

/** Deletes a folder that sandboxed code could write. Links in it are deleted, never followed. */
export async function removeTree(folder: string): Promise<void> {
  if (!existsSync(folder)) return;
  await unlock(folder);
  rmSync(folder, { recursive: true, force: true });
}
