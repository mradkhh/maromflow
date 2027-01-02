import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

// Every git call for a Job goes through here. The content it handles came from a Worker.
const HARDENING = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  // What maromflow says has landed must survive a power loss: by default git flushes less.
  "core.fsync=committed,loose-object,reference",
  "diff.external=",
  "commit.gpgsign=false",
  "submodule.recurse=false",
  "gc.auto=0",
  "maintenance.auto=false",
].flatMap((setting) => ["-c", setting]);

/** Variables that would point git at another repository than the one asked for. */
const REDIRECTS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
];

function options(cwd: string, env: Record<string, string>) {
  const inherited = { ...process.env };
  for (const name of REDIRECTS) delete inherited[name];
  return { cwd, env: { ...inherited, ...env }, maxBuffer: 16 * 1024 * 1024 };
}

export async function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  const { stdout } = await run("git", [...HARDENING, ...args], options(cwd, env));
  return stdout.trim();
}

/** `git`, with what it says beside its result: a warning can mean that the result is not whole. */
export async function gitHeard(cwd: string, args: string[]) {
  const { stdout, stderr } = await run("git", [...HARDENING, ...args], options(cwd, {}));
  return { stdout, stderr: stderr.trim() };
}

/** `git` for objects: bytes in and bytes out, and no replacement object in their place. */
export async function gitBytes(cwd: string, args: string[], input?: Buffer): Promise<Buffer> {
  const running = run("git", [...HARDENING, ...args], {
    ...options(cwd, { GIT_NO_REPLACE_OBJECTS: "1" }),
    encoding: "buffer",
  });
  running.child.stdin?.end(input);
  return (await running).stdout;
}

/** Whether `ancestor` is reachable from `commit`. */
export function isAncestor(
  cwd: string,
  ancestor: string,
  commit: string,
  env?: Record<string, string>,
) {
  return git(cwd, ["merge-base", "--is-ancestor", ancestor, commit], env).then(
    () => true,
    (error: { code?: unknown }) => {
      if (error.code === 1) return false;
      throw error;
    },
  );
}
