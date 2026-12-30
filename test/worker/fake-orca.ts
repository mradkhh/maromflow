// A stand-in for `orca terminal`: a "terminal" is a detached process group. With
// FAKE_ORCA_DIRECT it runs the agent of the launch file itself, without the sandbox.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_ORCA_DIR as string;
const [, sub, ...rest] = process.argv.slice(2);
const flag = (name: string) => rest[rest.indexOf(name) + 1] as string;
const handles = () =>
  existsSync(join(dir, "created"))
    ? readFileSync(join(dir, "created"), "utf8").trim().split("\n")
    : [];
const reply = (body: object) => process.stdout.write(JSON.stringify(body));
const state = join(dir, `${rest.includes("--terminal") ? flag("--terminal") : ""}.json`);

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
  if (process.env.FAKE_ORCA_DIRECT) {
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
      FAKE_SENT: join(dir, "sent"),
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
    }),
  );
  appendFileSync(join(dir, "created"), `${handle}\n`);
  // As when the answer is lost: the terminal is open and the caller does not learn its handle.
  if (process.env.FAKE_ORCA_CREATE_FAILS) process.exit(1);
  reply({ ok: true, result: { terminal: { handle } } });
} else if (sub === "list") {
  const terminals = handles().map((handle) => ({
    handle,
    title: JSON.parse(readFileSync(join(dir, `${handle}.json`), "utf8")).title,
  }));
  reply({ ok: true, result: { terminals } });
} else if (!existsSync(state) || existsSync(`${state}.closed`)) {
  reply({ ok: false, error: { code: "terminal_handle_stale" } });
  process.exitCode = 1;
} else {
  const { pid } = JSON.parse(readFileSync(state, "utf8"));
  if (sub === "send") appendFileSync(join(dir, "sent"), `${flag("--text")}\n`);
  if (sub === "close" && process.env.FAKE_ORCA_CLOSE_FAILS) {
    reply({ ok: false, error: { code: "internal" } });
    process.exit(1);
  }
  if (sub === "close") {
    if (alive(pid)) process.kill(-pid, "SIGHUP");
    writeFileSync(`${state}.closed`, "");
  }
  const exitCause = alive(pid) ? undefined : { kind: "exited" };
  reply({ ok: true, result: { terminal: { handle: flag("--terminal"), exitCause } } });
}
