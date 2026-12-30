import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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
  /** The main repo's git folder. */
  commonDir: string;
  /** Folders of the main repo that the sandbox hides. */
  hidden: string[];
  /** Object stores the shared clone reads from. */
  objectDirs: string[];
}

export async function openRepo(worktree: string, branch: string): Promise<Repo> {
  const root = realpathSync(worktree);
  const head = await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
  if (head !== `refs/heads/${branch}`) {
    throw new Error(`${worktree} does not have the branch "${branch}" checked out`);
  }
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

/** Makes the Job's shared clone, or brings the one from an earlier Stage up to the Job's branch. */
export async function prepareClone(jobDir: string, repo: Repo): Promise<string> {
  const clone = join(jobDir, "clone");
  if (existsSync(clone)) {
    await updateClone(clone, repo);
    return clone;
  }
  const partial = `${clone}.partial`;
  rmSync(partial, { recursive: true, force: true });
  await git(jobDir, [
    "clone",
    "--quiet",
    "--shared",
    "--template=",
    "--branch",
    repo.branch,
    repo.commonDir,
    partial,
  ]);
  const gitDir = join(partial, ".git");
  mkdirSync(join(gitDir, "info"), { recursive: true });
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  for (const [key, fallback] of [
    ["user.name", "maromflow"],
    ["user.email", "maromflow@localhost"],
  ] as const) {
    const value = await git(repo.worktree, ["config", "--get", key]).catch(() => fallback);
    await git(jobDir, ["config", "--file", join(gitDir, "config"), key, value]);
  }
  writeFileSync(join(gitDir, "info", "exclude"), EXCLUDE);
  writeFileSync(join(gitDir, "info", "attributes"), "");
  writeFileSync(join(gitDir, "config.worktree"), "");
  writeFileSync(join(gitDir, "commondir"), ".\n");
  renameSync(partial, clone);
  return clone;
}

/** The content of the protected git metadata, to compare before and after a Worker. */
export function gitMetadata(clone: string): string {
  const gitDir = join(clone, ".git");
  for (const dir of ["", "info", "objects", "objects/info"]) {
    if (!lstatSync(join(gitDir, dir)).isDirectory()) throw new Error(`clone: ${dir} changed`);
  }
  const entries = PROTECTED_GIT_PATHS.map((name) => {
    const path = join(gitDir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) return [name, readdirSync(path)];
    if (!stat.isFile()) throw new Error(`clone: .git/${name} is not a regular file`);
    return [name, readFileSync(path, "utf8")];
  });
  return JSON.stringify(entries);
}

/** Git in an existing clone, with the paths pinned: its work tree was written by a Worker. */
async function updateClone(clone: string, repo: Repo): Promise<void> {
  gitMetadata(clone);
  const env = {
    GIT_DIR: join(clone, ".git"),
    GIT_COMMON_DIR: join(clone, ".git"),
    GIT_WORK_TREE: clone,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const local = ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always"];
  const tip = await git(repo.worktree, ["rev-parse", `refs/heads/${repo.branch}`]);
  await git(clone, [...local, "fetch", "--quiet", "--no-tags", repo.commonDir, repo.branch], env);
  const trusted = `--attr-source=${tip}`;
  const head = await git(clone, ["symbolic-ref", "--quiet", "HEAD"], env).catch(() => "");
  if (head !== `refs/heads/${repo.branch}`) {
    await git(clone, [trusted, "checkout", "--quiet", "--force", repo.branch], env);
  }
  // Commits the clone has and the main repo does not (an unfinished Stage) stay.
  if (!(await isAncestor(clone, tip, "HEAD", env))) {
    await git(clone, [trusted, "merge", "--quiet", "--ff-only", tip], env);
  }
}

/** Fetches the Job's branch from the clone into the main repo and fast-forwards the worktree. */
export async function importCommits(clone: string, repo: Repo): Promise<string[]> {
  const { worktree, branch } = repo;
  if ((await git(worktree, ["symbolic-ref", "--quiet", "HEAD"])) !== `refs/heads/${branch}`) {
    throw new Error(`the worktree left the branch "${branch}"`);
  }
  await git(worktree, [
    "-c",
    "transfer.fsckObjects=true",
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-recurse-submodules",
    clone,
    `refs/heads/${branch}`,
  ]);
  const fetched = await git(worktree, ["rev-parse", "FETCH_HEAD"]);
  const before = await git(worktree, ["rev-parse", "HEAD"]);
  if (await isAncestor(worktree, fetched, before)) return [];
  await git(worktree, [`--attr-source=${before}`, "merge", "--quiet", "--ff-only", fetched]);
  return (await git(worktree, ["rev-list", "--reverse", `${before}..${fetched}`])).split("\n");
}
