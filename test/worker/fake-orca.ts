// A stand-in for `orca`: `status`, `worktree create` and `terminal`. A "terminal" is a detached
// process group. With FAKE_ORCA_DIRECT it runs the agent of the launch file itself, without the
// sandbox. A file `closed` in its folder makes Orca closed. The terminal of a Gate runs its command
// as it is, reads from a pipe that a test types into, and writes what it shows to a file.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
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

const closed = existsSync(join(dir, "closed"));
if (group === "status") {
  const result = { app: { running: !closed }, runtime: { reachable: !closed } };
  reply({ ok: true, result });
  process.exit(0);
}
if (closed) {
  reply({ ok: false, error: { code: "runtime_unavailable" } });
  process.exit(1);
}
// Orca closes just as a Stage asks for its terminal.
if (sub === "create" && group === "terminal" && existsSync(join(dir, "close-on-create"))) {
  rmSync(join(dir, "close-on-create"));
  writeFileSync(join(dir, "closed"), "");
  process.exit(1);
}
if (group === "worktree") {
  appendFileSync(join(dir, "worktrees"), `${JSON.stringify(process.argv.slice(3))}\n`);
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

if (sub === "create") {
  const command = flag("--command");
  const log = openSync(join(dir, "terminal.log"), "a");
  const stdio = ["ignore", log, log] as ["ignore", number, number];
  let child: ReturnType<typeof spawn>;
  let pty: { input: string; output: string } | undefined;
  if (command.includes(" 'gate' ") || command.includes(" 'notice' ")) {
    pty = { input: join(dir, `in-${process.pid}`), output: join(dir, `out-${process.pid}`) };
    execFileSync("mkfifo", [pty.input]);
    // Open for both ends, so that the program's input does not end while it runs.
    const input = openSync(pty.input, constants.O_RDWR);
    const output = openSync(pty.output, "a");
    child = spawn("bash", ["-c", command], { stdio: [input, output, output], detached: true });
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
  const terminals = handles()
    .filter((handle) => !existsSync(join(dir, `${handle}.json.closed`)))
    .map((handle) => ({
      handle,
      ...JSON.parse(readFileSync(join(dir, `${handle}.json`), "utf8")),
    }))
    .filter(({ worktree }) => worktree === flag("--worktree"))
    .map(({ handle, title }) => ({ handle, title }));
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
  const exitCause = alive(pid) ? undefined : { kind: "exited" };
  reply({ ok: true, result: { terminal: { handle: flag("--terminal"), exitCause } } });
}
