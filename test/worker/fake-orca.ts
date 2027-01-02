// A stand-in for `orca`: `status`, `worktree create`, `worktree rm` and `terminal`. A "terminal" is
// a detached process group. As Orca does, a new worktree gets a terminal with an idle shell. With FAKE_ORCA_DIRECT it runs the agent of the launch file itself, without the
// sandbox. A file `closed` in its folder makes Orca closed. The terminal of a Gate runs its command
// as it is, reads from a pipe that a test types into, and writes what it shows to a file.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_ORCA_DIR as string;
const [group, sub = "", ...rest] = process.argv.slice(2);
const flag = (name: string) => rest[rest.indexOf(name) + 1] as string;
const handles = () =>
  existsSync(join(dir, "created"))
    ? readFileSync(join(dir, "created"), "utf8").trim().split("\n")
    : [];
const reply = (body: object) => process.stdout.write(JSON.stringify(body));
const state = join(dir, `${rest.includes("--terminal") ? flag("--terminal") : ""}.json`);

// An Orca that hangs: the call gets no answer for a long time.
if (existsSync(join(dir, `hang-${sub}`))) {
  writeFileSync(join(dir, "hung"), "");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
}

const closed = existsSync(join(dir, "closed"));
if (group === "status") {
  const runtime = join(dir, "runtime");
  const runtimeId = existsSync(runtime) ? readFileSync(runtime, "utf8") : "first";
  const result = { app: { running: !closed }, runtime: { reachable: !closed, runtimeId } };
  reply({ ok: true, result });
  process.exit(0);
}
if (closed) {
  reply({ ok: false, error: { code: "runtime_unavailable" } });
  process.exit(1);
}
// A file `no-repo`: the checkout was not added to Orca.
if (group === "repo") {
  const unknown = join(dir, "no-repo");
  if (sub === "add") rmSync(unknown, { force: true });
  const ok = !existsSync(unknown);
  reply(ok ? { ok, result: {} } : { ok, error: { code: "repo_not_found" } });
  process.exit(ok ? 0 : 1);
}
// Orca closes just as a Stage asks for its terminal.
if (sub === "create" && group === "terminal" && existsSync(join(dir, "close-on-create"))) {
  rmSync(join(dir, "close-on-create"));
  writeFileSync(join(dir, "closed"), "");
  process.exit(1);
}
/**
 * What a test has the human do while Orca is asked something: a script, run until it succeeds once.
 */
const meanwhile = (name: string) => {
  const script = join(dir, name);
  if (!existsSync(script)) return;
  try {
    execFileSync("bash", [script], { stdio: "pipe" });
    rmSync(script);
  } catch {}
};

/** The shells that Orca itself opened, and what a test adds as the human's. */
const shells = () =>
  existsSync(join(dir, "shells"))
    ? readFileSync(join(dir, "shells"), "utf8").trim().split("\n")
    : [];
const everyTerminal = () => [...handles(), ...shells()];
const terminal = (handle: string) => JSON.parse(readFileSync(join(dir, `${handle}.json`), "utf8"));

function openShell(worktree: string) {
  const handle = `term_shell_${randomUUID()}`;
  const input = join(dir, `${handle}.in`);
  execFileSync("mkfifo", [input]);
  const stdin = openSync(input, constants.O_RDWR);
  // `-s` with an argument that names this test's folder, by which leftovers are found.
  const child = spawn("bash", ["--noprofile", "--norc", "-s", dir], {
    cwd: worktree,
    stdio: [stdin, "ignore", "ignore"],
    env: { PATH: process.env.PATH, ORCA_TERMINAL_HANDLE: handle },
    detached: true,
  });
  child.unref();
  writeFileSync(
    join(dir, `${handle}.json`),
    JSON.stringify({ pid: child.pid, worktree: `path:${worktree}`, title: "fish", input }),
  );
  appendFileSync(join(dir, "shells"), `${handle}\n`);
}

// `orca worktree rm`, without `--force`: git refuses changed and untracked files, and deletes
// ignored ones. The terminals of the worktree are stopped. The branch stays.
if (group === "worktree" && sub === "rm") {
  appendFileSync(join(dir, "removals"), `${JSON.stringify(process.argv.slice(3))}\n`);
  const selector = flag("--worktree");
  const path = selector.replace(/^path:/, "");
  const refuse = (message: string) => {
    reply({ ok: false, error: { code: "runtime_error", message } });
    process.exit(1);
  };
  if (existsSync(join(dir, "refuse-rm"))) refuse("no");
  const hang = (name: string) => {
    if (!existsSync(join(dir, name))) return;
    rmSync(join(dir, name));
    writeFileSync(join(dir, `${name}.reached`), "");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  };
  hang("hang-before-rm");
  const main = execFileSync("git", ["-C", path, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  try {
    execFileSync("git", ["--git-dir", main, "worktree", "remove", path], { stdio: "pipe" });
  } catch (error) {
    refuse(String(error));
  }
  meanwhile("after-rm.sh");
  for (const handle of everyTerminal()) {
    const { pid, worktree } = terminal(handle);
    if (worktree !== selector) continue;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    writeFileSync(join(dir, `${handle}.json.closed`), "");
  }
  hang("hang-after-rm");
  reply({ ok: true, result: { removed: true } });
  process.exit(0);
}
if (group === "worktree") {
  appendFileSync(join(dir, "worktrees"), `${JSON.stringify(process.argv.slice(3))}\n`);
  if (existsSync(join(dir, "refuse-create"))) {
    reply({ ok: false, error: { code: "runtime_error", message: "no" } });
    process.exit(1);
  }
  const repo = flag("--repo").replace(/^path:/, "");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  // As Orca does: a taken folder or branch name gets a number, and both do.
  let branch = flag("--branch");
  let path = join(dir, "..", "workspaces", flag("--name"));
  let taken = existsSync(path);
  try {
    git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    taken = true;
  } catch {}
  if (taken) {
    branch = `${branch}-2`;
    path = `${path}-2`;
  }
  git("worktree", "add", "-q", "-b", branch, path, flag("--base-branch"));
  openShell(realpathSync(path));
  // As when the answer is lost: the worktree is there and the caller does not know.
  if (existsSync(join(dir, "lose-worktree"))) {
    rmSync(join(dir, "lose-worktree"));
    process.exit(1);
  }
  reply({ ok: true, result: { worktree: { path } } });
  process.exit(0);
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A tab that Orca shows as running whatever became of its processes, as one it has restored.
const immortal = existsSync(join(dir, "immortal"));

if (sub === "create") {
  const command = flag("--command");
  const log = openSync(join(dir, "terminal.log"), "a");
  const stdio = ["ignore", log, log] as ["ignore", number, number];
  let child: ReturnType<typeof spawn>;
  let pty: { input: string; output: string } | undefined;
  const at = flag("--worktree").replace(/^path:/, "");
  const cwd = existsSync(at) ? at : dir;
  if (command.includes(" 'gate' ") || command.includes(" 'notice' ")) {
    pty = { input: join(dir, `in-${process.pid}`), output: join(dir, `out-${process.pid}`) };
    execFileSync("mkfifo", [pty.input]);
    // Open for both ends, so that the program's input does not end while it runs.
    const input = openSync(pty.input, constants.O_RDWR);
    const output = openSync(pty.output, "a");
    const marked = `export ORCA_TERMINAL_HANDLE=term_$$; ${command}`;
    const stdio: [number, number, number] = [input, output, output];
    child = spawn("bash", ["-c", marked], { cwd, stdio, detached: true });
  } else if (process.env.FAKE_ORCA_DIRECT) {
    const launchFile = command.match(/'([^']*launch\.json)'/)?.[1] as string;
    const launch = JSON.parse(readFileSync(launchFile, "utf8"));
    const [program, ...args] = launch.argv;
    // The variables the command itself sets, as a shell would.
    const set = [...command.matchAll(/ ([A-Z_]+)='([^']*)'/g)].map(([, name, value]) => [
      name,
      value,
    ]);
    const env = {
      PATH: process.env.PATH,
      ...Object.fromEntries(set),
      ...launch.env,
      // Its own for each terminal: what is typed into one Worker reaches no other.
      FAKE_SENT: join(dir, `sent-${process.pid}`),
    };
    child = spawn(program, args, { cwd: launch.cwd, env, stdio, detached: true });
  } else {
    child = spawn("bash", ["-c", command], { stdio, detached: true });
  }
  child.unref();
  const handle = `term_${child.pid}`;
  writeFileSync(
    join(dir, `${handle}.json`),
    JSON.stringify({
      pid: child.pid,
      command,
      worktree: flag("--worktree"),
      title: flag("--title"),
      ...pty,
      sent: join(dir, `sent-${process.pid}`),
    }),
  );
  appendFileSync(join(dir, "created"), `${handle}\n`);
  // As when the answer is lost: the terminal is open and the caller does not learn its handle.
  if (process.env.FAKE_ORCA_CREATE_FAILS) process.exit(1);
  if (pty && existsSync(join(dir, "lose-gate-terminal"))) {
    rmSync(join(dir, "lose-gate-terminal"));
    process.exit(1);
  }
  reply({ ok: true, result: { terminal: { handle } } });
} else if (sub === "list") {
  meanwhile("on-list.sh");
  const terminals = everyTerminal()
    .filter((handle) => !existsSync(join(dir, `${handle}.json.closed`)))
    .map((handle) => ({ handle, ...terminal(handle) }))
    .filter(({ worktree }) => worktree === flag("--worktree"))
    .map(({ handle, title, pid }) => ({
      handle,
      title,
      verdict: alive(pid) || immortal ? "live" : "exited",
    }));
  reply({ ok: true, result: { terminals } });
} else if (!existsSync(state) || existsSync(`${state}.closed`)) {
  reply({ ok: false, error: { code: "terminal_handle_stale" } });
  process.exitCode = 1;
} else {
  const { pid, sent } = JSON.parse(readFileSync(state, "utf8"));
  if (sub === "send") {
    // The terminal's own is what its program reads; `sent` is all of them, for a test.
    for (const file of [sent, join(dir, "sent")]) appendFileSync(file, `${flag("--text")}\n`);
  }
  if (sub === "close" && process.env.FAKE_ORCA_CLOSE_FAILS) {
    reply({ ok: false, error: { code: "internal" } });
    process.exit(1);
  }
  // A test acts while a Stage's terminal is closing, between the Stage's result and its end.
  if (sub === "close" && existsSync(join(dir, "slow-close"))) {
    rmSync(join(dir, "slow-close"));
    writeFileSync(join(dir, "closing"), "");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  }
  if (sub === "close") {
    if (alive(pid)) process.kill(-pid, "SIGHUP");
    writeFileSync(`${state}.closed`, "");
  }
  const exitCause = alive(pid) || immortal ? undefined : { kind: "exited" };
  reply({ ok: true, result: { terminal: { handle: flag("--terminal"), exitCause } } });
}
