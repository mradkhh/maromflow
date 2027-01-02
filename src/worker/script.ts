/**
 * Runs a command of the Repo config in the sandbox, without a terminal and without any login, and
 * says how it ended. It ends with its exit code or at its time limit.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PROTECTED_GIT_PATHS, type Repo, removeTree } from "./clone.ts";
import type { Launch } from "./launch.ts";
import { killStage, killStagesIn, STAGE_MARKER } from "./process-tree.ts";
import { sandboxSettings } from "./sandbox.ts";

/** What every script of a Job is run with. */
export interface ScriptWalls {
  jobDir: string;
  repo: Repo;
  /** Paths the script must not read, besides the repository and the Job's folder. */
  hidden: string[];
  allowedHosts: string[];
  timeLimitMs: number;
  /** Stands in for the launcher that holds the sandbox. For tests of the Router. */
  launcher?: string;
  signal?: AbortSignal;
}

export interface Script extends ScriptWalls {
  /** A new folder of this run. */
  dir: string;
  clone: string;
  /** The home folder of the script: what installing keeps for the next one. */
  home: string;
  command: string;
  localPorts?: number[];
  /**
   * For installing: it cannot commit, and what it changes in tracked files is put back. Any other
   * command may open Unix sockets.
   */
  install?: boolean;
}

export type ScriptEnd =
  | { ended: "passed" }
  /** `how` reads after "The … command". `output` is the file that holds the end of its output. */
  | { ended: "failed"; how: string; output: string; timedOut?: boolean }
  | { ended: "interrupted" };

/** The folders, in a Stage's folder, that a script can run in. */
const STEP_FOLDERS = ["install", "install-again", "verify"] as const;
export type StepFolder = (typeof STEP_FOLDERS)[number];

/** How much of the output is kept: the end, where the reason is. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** After its deadline the launcher ends the script by itself. This long after, it is killed. */
const GRACE_MS = 1000;

/**
 * Runs inside the sandbox. A named port of this machine gets a listener inside, on both loopback
 * addresses, that leads to the port's Unix socket in `$5`. `$1` is created once the command is to
 * start: without it, a failure is maromflow's own.
 */
const INSIDE = `
started=$1 command=$2 restore=$3 clone=$4 sockets=$5
shift 5
cd "$clone" || exit 1
for port; do
  to="UNIX-CONNECT:$sockets/port-$port.sock"
  # \`-t\`: after one side has ended, the other may still answer.
  socat -t 600 "TCP4-LISTEN:$port,bind=127.0.0.1,reuseaddr,fork,backlog=128,nodelay" "$to" 2>/dev/null &
  socat -t 600 "TCP6-LISTEN:$port,bind=[::1],ipv6only=1,reuseaddr,fork,backlog=128,nodelay" "$to" 2>/dev/null &
  listening=$(printf ':%04X 00000000:0000 0A' "$port")
  for ((tries = 0; ; tries++)); do
    grep -q "$listening" /proc/net/tcp && break
    [ "$tries" -lt 500 ] || { echo "maromflow: cannot listen on port $port"; exit 1; }
    sleep 0.01
  done
done
touch "$started"
bash -c "$command"
code=$?
[ -z "$restore" ] || git checkout-index --all --force
exit $code
`;

/**
 * A maromflow that was killed may have left a Stage running, which is killed here, and its folder
 * in \`/tmp\`, which nothing else removes.
 */
export async function endLeftovers(stages: string): Promise<boolean> {
  const ended = await killStagesIn(stages);
  for (const stage of readdirSync(stages)) {
    for (const step of ["", ...STEP_FOLDERS]) {
      try {
        const file = join(stages, stage, step, "launch.json");
        const { srtTmp } = JSON.parse(readFileSync(file, "utf8")) as Launch;
        if (srtTmp.startsWith("/tmp/mf-")) rmSync(srtTmp, { recursive: true, force: true });
      } catch {} // No launch there.
    }
  }
  return ended;
}

export async function runScript(script: Script): Promise<ScriptEnd> {
  const { dir, clone, home, repo, signal } = script;
  // A Job runs one Stage at a time, so nothing else of this Job's runs now.
  await endLeftovers(join(script.jobDir, "stages"));
  if (signal?.aborted) return { ended: "interrupted" };

  const tmp = join(dir, "tmp");
  const out = join(dir, "out");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  mkdirSync(out, { mode: 0o700 });
  const started = join(out, "started");

  // Short, and in /tmp: `srt` puts Unix sockets in it, and their paths have a small limit.
  const srtTmp = mkdtempSync("/tmp/mf-");
  try {
    // An empty folder: `srt` mounts over some names where it starts, which in the clone would
    // hide the repository's own files.
    const start = join(srtTmp, "start");
    mkdirSync(start);
    const settings = sandboxSettings({
      hidden: [script.jobDir, ...script.hidden, ...repo.hidden],
      readable: [...repo.objectDirs, srtTmp],
      writable: [clone, home, tmp, out],
      readOnly: [],
      hosts: script.allowedHosts,
      unixSockets: !script.install,
    });
    const fixed = script.install ? [""] : PROTECTED_GIT_PATHS;
    settings.filesystem.denyWrite.push(...fixed.map((name) => join(clone, ".git", name)));
    const ports = script.localPorts ?? [];
    const launch: Launch = {
      stageDir: dir,
      settings,
      srtTmp,
      cwd: start,
      ports,
      allowedHosts: script.allowedHosts,
      env: { HOME: home, TMPDIR: tmp },
      argv: [
        "bash",
        "-c",
        INSIDE,
        "maromflow",
        started,
        script.command,
        script.install ? "restore" : "",
        clone,
        srtTmp,
        ...ports.map(String),
      ],
      deadline: Date.now() + script.timeLimitMs,
      overFile: join(dir, "over"),
      refusedFile: join(dir, "refused-requests"),
    };
    const launchFile = join(dir, "launch.json");
    writeFileSync(launchFile, JSON.stringify(launch, null, 2));
    return await watch(script, launch, launchFile, started);
  } finally {
    rmSync(srtTmp, { recursive: true, force: true });
    // Not what is to be kept: the output is beside it.
    await removeTree(tmp);
  }
}

async function watch(
  script: Script,
  launch: Launch,
  launchFile: string,
  started: string,
): Promise<ScriptEnd> {
  const launcher =
    script.launcher ?? join(import.meta.dirname, `launch${import.meta.filename.slice(-3)}`);
  // In a group of its own: a Ctrl-C in maromflow's terminal is maromflow's to handle.
  const child = spawn(process.execPath, [launcher, launchFile], {
    env: { ...process.env, [STAGE_MARKER]: script.dir },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let chunks: Buffer[] = [];
  let size = 0;
  const keep = (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    if (size <= 2 * MAX_OUTPUT_BYTES) return;
    chunks = [Buffer.concat(chunks).subarray(-MAX_OUTPUT_BYTES)];
    size = MAX_OUTPUT_BYTES;
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killStage(script.dir);
  }, script.timeLimitMs + GRACE_MS);
  const stop = () => void child.kill("SIGTERM");
  script.signal?.addEventListener("abort", stop, { once: true });

  let code: number | null;
  try {
    const closed = new Promise((resolve) => child.once("close", resolve));
    code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    // What the script left running may hold the output open.
    if (!(await killStage(script.dir))) throw new Error("processes of a script did not end");
    await closed;
  } finally {
    clearTimeout(timer);
    script.signal?.removeEventListener("abort", stop);
    writeFileSync(launch.overFile, "");
  }

  if (script.signal?.aborted) return { ended: "interrupted" };
  const output = join(script.dir, "output.log");
  writeFileSync(output, Buffer.concat(chunks).subarray(-MAX_OUTPUT_BYTES), { mode: 0o600 });
  // A timer may fire a little early.
  if (timedOut || Date.now() >= launch.deadline - 50) {
    return { ended: "failed", how: "ran out of time", output, timedOut: true };
  }
  if (!existsSync(started)) {
    throw new Error(`the sandbox of a script did not start: see ${output}`);
  }
  if (code === 0) return { ended: "passed" };
  return { ended: "failed", how: `failed with exit code ${code ?? "none"}`, output };
}
