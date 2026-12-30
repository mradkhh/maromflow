import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Agent, claudeAgent } from "./agent.ts";
import {
  gitMetadata,
  importCommits,
  openRepo,
  PROTECTED_GIT_PATHS,
  prepareClone,
} from "./clone.ts";
import type { Launch } from "./launch.ts";
import { orcaTerminals } from "./orca.ts";
import { quote } from "./quote.ts";
import { sandboxSettings, srtCli } from "./sandbox.ts";
import { readStageResult, readWorkerFile, type StageResult } from "./worker-file.ts";

export interface StageOptions {
  /** The Job's own folder, outside the repo. Holds the clone and the Workers' folders. */
  jobDir: string;
  /** The Orca worktree with the Job's branch checked out. */
  worktree: string;
  branch: string;
  /** Files of the Job brief. The Worker reads them and cannot change them. */
  brief: { name: string; content: string }[];
  model: string;
  effort?: string;
  /** Holds the agent's login token. Only its owner may read it. */
  tokenFile: string;
  timeLimitMs: number;
  /** How long the agent may take to accept its first message before a dialog is assumed. */
  launchTimeoutMs?: number;
  /** Orca selector of the worktree that gets the Worker's tab. Default: `worktree`. */
  tabWorktree?: string;
  /** Hosts the Worker may reach besides the agent's, as `host` or `host:port`. */
  allowedHosts?: string[];
  agent?: Agent;
  orcaBin?: string;
  pollMs?: number;
}

export type FailureReason =
  | "launch"
  | "no-result"
  | "terminal-closed"
  | "time-limit"
  /** The clone or its commits cannot be taken into the main repo. */
  | "import";

export type StageOutcome = { stageDir: string } & (
  | { status: "done"; result: StageResult; commits: string[] }
  | { status: "failed"; reason: FailureReason; detail: string }
  | { status: "limit-hit" }
);

type End =
  | { status: "done" }
  | { status: "failed"; reason: FailureReason; detail: string }
  | { status: "limit-hit" };

const CONTRACT = (result: string) => `# Stage contract

- Work only in your current folder, a clone of the repository, on the branch you were given.
- Commit your work. Only commits leave this folder.
- Write nothing to the outside world: no push, no pull request, no comment.
- Do not ask questions or wait for an answer. If you cannot go on, end with "blocked".
- As your last step, write this JSON to ${result} and then stop:
  {"status": "done" or "blocked", "summary": "<what you did, or what blocks you>"}
`;

/** Runs one Worker from start to end and takes its commits into the main repo. */
export async function runStage(options: StageOptions): Promise<StageOutcome> {
  const agent = options.agent ?? claudeAgent();
  if (!options.model) throw new Error("a model is required");
  const tokenFile = checkTokenFile(options.tokenFile);
  const repo = await openRepo(options.worktree, options.branch);

  mkdirSync(options.jobDir, { recursive: true, mode: 0o700 });
  const jobDir = realpathSync(options.jobDir);
  if (repo.hidden.some((dir) => `${jobDir}${sep}`.startsWith(`${dir}${sep}`))) {
    throw new Error("the Job folder must be outside the repository and its worktrees");
  }
  const clone = await prepareClone(jobDir, repo);
  const metadata = gitMetadata(clone);

  mkdirSync(join(jobDir, "stages"), { recursive: true });
  const stageDir = mkdtempSync(join(jobDir, "stages", `${Date.now()}-`));
  const dir = (name: string) => {
    const path = join(stageDir, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const [configDir, home, tmp, out, brief, controlDir] = [
    dir("config"),
    dir("home"),
    dir("tmp"),
    dir("out"),
    dir("brief"),
    dir("control"),
  ];
  const resultFile = join(out, "result.json");
  const eventsFile = join(out, "events");
  writeFileSync(eventsFile, "");
  writeFileSync(join(brief, "contract.md"), CONTRACT(resultFile));
  for (const file of options.brief) {
    writeFileSync(join(brief, basename(file.name)), file.content, { flag: "wx" });
  }

  const started = agent.prepare({
    cloneDir: clone,
    configDir,
    controlDir,
    eventsFile,
    model: options.model,
    effort: options.effort,
    message:
      `Read the Job brief in ${brief}, starting with contract.md. ` +
      `Branch: ${options.branch}. Stage result: ${resultFile}`,
  });

  // Short, and in /tmp: `srt` puts Unix sockets in it, and their paths have a small limit.
  const srtTmp = mkdtempSync("/tmp/mf-");
  const settingsFile = join(stageDir, "srt.json");
  const settings = sandboxSettings({
    hidden: [jobDir, tokenFile, ...repo.hidden],
    readable: [...repo.objectDirs, ...started.readPaths, srtTmp],
    writable: [clone, configDir, home, tmp, out],
    readOnly: [brief, controlDir],
    hosts: options.allowedHosts ?? [],
    credentialEnv: agent.credentialEnv,
    credentialHosts: agent.hosts,
  });
  settings.filesystem.denyWrite.push(
    ...PROTECTED_GIT_PATHS.map((name) => join(clone, ".git", name)),
  );
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

  const launch: Launch = {
    srtCli,
    srtSettings: settingsFile,
    srtTmp,
    cwd: clone,
    tokenFile,
    credentialEnv: agent.credentialEnv,
    env: { HOME: home, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, ...started.env },
    argv: started.argv,
    pidFile: join(stageDir, "launcher.pid"),
  };
  const launchFile = join(stageDir, "launch.json");
  writeFileSync(launchFile, JSON.stringify(launch, null, 2));

  let end: End;
  try {
    end = await watchWorker(options, {
      launchFile,
      pidFile: launch.pidFile,
      eventsFile,
      resultFile,
      title: `maromflow ${basename(jobDir)}`,
      tabWorktree: options.tabWorktree ?? `path:${repo.worktree}`,
    });
  } finally {
    rmSync(srtTmp, { recursive: true, force: true });
  }
  if (end.status !== "done") return { ...end, stageDir };

  // The Worker is gone now, so what is read here can no longer change.
  const read = readStageResult(resultFile);
  if ("problem" in read) {
    return { status: "failed", reason: "no-result", detail: read.problem, stageDir };
  }
  try {
    if (gitMetadata(clone) !== metadata) throw new Error("the clone's git metadata changed");
    const commits = await importCommits(clone, repo);
    return { status: "done", result: read.result, commits, stageDir };
  } catch (error) {
    return { status: "failed", reason: "import", detail: (error as Error).message, stageDir };
  }
}

function checkTokenFile(path: string): string {
  const file = realpathSync(resolve(path));
  const stat = statSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error(`${path} must be a file that only its owner can read (chmod 600)`);
  }
  return file;
}

interface Watch {
  launchFile: string;
  pidFile: string;
  eventsFile: string;
  resultFile: string;
  title: string;
  tabWorktree: string;
}

/** Opens the Worker's terminal, waits for the end of the Stage, and closes the terminal. */
async function watchWorker(options: StageOptions, watch: Watch): Promise<End> {
  const orca = orcaTerminals(options.orcaBin ?? process.env.ORCA_CLI_COMMAND ?? "orca");
  const launcher = join(import.meta.dirname, `launch${import.meta.filename.slice(-3)}`);
  const command = `exec ${[process.execPath, launcher, watch.launchFile].map(quote).join(" ")}`;
  const deadline = Date.now() + options.timeLimitMs;
  const launchDeadline = Date.now() + (options.launchTimeoutMs ?? 90_000);
  const handle = await orca.create(watch.tabWorktree, watch.title, command);

  const failed = (reason: FailureReason, detail: string): End => ({
    status: "failed",
    reason,
    detail,
  });
  let turnsSeen = 0;
  let reminded = false;
  try {
    for (;;) {
      // Asked first, so that events written just before the end are not missed.
      const closed = await orca.isClosed(handle);
      let events: string[];
      try {
        events = (readWorkerFile(watch.eventsFile, 64 * 1024) ?? "").split("\n");
      } catch (error) {
        return failed("no-result", `the events file: ${(error as Error).message}`);
      }
      if (events.includes("limit")) return { status: "limit-hit" };
      const turns = events.filter((line) => line === "turn-end" || line === "turn-error").length;
      if (turns > turnsSeen) {
        turnsSeen = turns;
        const read = readStageResult(watch.resultFile);
        if ("result" in read) return { status: "done" };
        if (reminded) return failed("no-result", read.problem);
        reminded = true;
        await orca.send(
          handle,
          `The Stage result at ${watch.resultFile} is not there or not valid: ${read.problem}. ` +
            "Write it now, then stop.",
        );
      }
      const running = events.includes("started");
      if (closed) {
        return running
          ? failed("terminal-closed", "the terminal closed before a Stage result")
          : failed("launch", "the terminal closed before the agent started");
      }
      if (Date.now() > deadline) return failed("time-limit", "the Stage time limit passed");
      if (!running && Date.now() > launchDeadline) {
        return failed("launch", "the agent did not start: is a dialog waiting in the terminal?");
      }
      await sleep(options.pollMs ?? 1000);
    }
  } finally {
    await orca.close(handle);
    await ended(watch.pidFile);
  }
}

/** Waits for the launcher, and with it the sandbox, to be gone. */
async function ended(pidFile: string): Promise<void> {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; alive(); waited += 100) {
    if (waited >= 15_000) throw new Error(`the Worker (process ${pid}) did not end`);
    await sleep(100);
  }
}
