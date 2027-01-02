/**
 * The main test seam: the whole Router as a process of its own, against a fake GitHub, a fake
 * `orca` command and a scripted fake agent, with real git and a clock the test moves.
 */
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commitFile, type FakeIssue, hostGit, startFakeGitHub } from "../fake-github/server.ts";
import { processesWith, program } from "../worker/fixture.ts";

export const OWNER = { login: "octo-owner", type: "User" } as const;
export const STRANGER = { login: "someone-else", type: "User" } as const;
export const ENTRY = "ready-for-agent";
export const CONFIG = { baseBranch: "main", entryLabel: ENTRY };

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));

/** A script of the fake agent: commits one file and writes a `done` result. */
export const WORK = `
set -e
echo work > work.txt
git add -A
git commit -qm "Add work.txt"
echo '{"status":"done","summary":"Added work.txt."}' > "$RESULT"
`;

/** A script of the fake agent for a Review that finds nothing. */
export const CLEAN = `
echo '{"status":"done","summary":"Nothing open.","findings":[]}' > "$RESULT"
`;

export const PROMPT = "Your answer:\n";

/** What the terminal shows, without the signals, which the program may send at any time. */
const screen = (shown: string) =>
  shown
    .split("\x1b]7501;")
    .map((part, index) => (index === 0 ? part : part.slice(part.indexOf("\x1b\\") + 2)))
    .join("")
    .replaceAll("\x07", "");

/** Whether the Gate program waits for a line. */
export const asking = (shown = "") => screen(shown).endsWith(PROMPT);

/** Waits for what another process does. */
export async function until(done: () => boolean | undefined): Promise<void> {
  for (let tries = 0; !done(); tries++) {
    if (tries > 1500) throw new Error("waited too long");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export interface WorldOptions {
  /** Merged over the Policy of the test. */
  policy?: Record<string, unknown>;
  /** The Repo config on the default branch. */
  repoConfig?: object | string;
  /** Run Workers in the real sandbox. */
  sandbox?: boolean;
  /** Where the config folder is made, in place of next to the checkout. */
  configUnder?: string;
  /** Run the checks of `doctor`, with this in place of what they look at. */
  checks?: object;
}

export type World = Awaited<ReturnType<typeof world>>;

const worlds: { root: string; kill(): void; remove(): Promise<void> }[] = [];
/** All at once, with one look through `/proc`: one world after another takes too long for a hook. */
export const removeWorlds = () => remove(worlds.splice(0));

/** For a file that makes hundreds of worlds, and removes each as soon as it is done with it. */
export const removeWorld = ({ root }: { root: string }) =>
  remove(
    worlds.splice(
      worlds.findIndex((world) => world.root === root),
      1,
    ),
  );

async function remove(made: typeof worlds): Promise<void> {
  for (const world of made) world.kill();
  for (const pid of processesWith(...made.map((world) => world.root))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await Promise.all(made.map((world) => world.remove()));
}

export async function world(options: WorldOptions = {}) {
  const github = await startFakeGitHub();
  const root = mkdtempSync(join(homedir(), ".maromflow-test-"));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };
  const [orcaDir, scripts] = [dir("orca"), dir("scripts")];
  const configDir = options.configUnder
    ? mkdtempSync(join(options.configUnder, "maromflow-config-"))
    : dir("config");

  /** Commits files to a branch of the repository on GitHub, made from `from` if it is new. */
  function onGitHub(branch: string, files: Record<string, string>, from = branch): void {
    const other = mkdtempSync(join(github.root, "other-"));
    hostGit(github.root, "clone", "--quiet", github.bare, other);
    hostGit(other, "checkout", "--quiet", "-B", branch, `origin/${from}`);
    for (const [path, content] of Object.entries(files)) commitFile(other, path, content);
    hostGit(other, "push", "--quiet", "origin", branch);
  }
  const text = (value: object | string) =>
    typeof value === "string" ? value : JSON.stringify(value);
  onGitHub("main", { ".maromflow.json": text(options.repoConfig ?? CONFIG) });

  const checkout = join(root, "checkout");
  hostGit(root, "clone", "--quiet", github.bare, checkout);
  hostGit(checkout, "config", "user.name", "Test Owner");
  hostGit(checkout, "config", "user.email", "owner@example.com");

  writeFileSync(join(configDir, "claude-token"), "sk-ant-oat01-test\n", { mode: 0o600 });
  copyFileSync(github.app.keyFile, join(configDir, "github-app.pem"));
  chmodSync(join(configDir, "github-app.pem"), 0o600);
  const policy = {
    repository: github.repository,
    checkout,
    owner: OWNER.login,
    app: { id: github.app.appId, installationId: github.app.installationId },
    tokenFile: "claude-token",
    stages: { build: { model: "test-model", effort: "low" } },
    ...options.policy,
  };
  writeFileSync(join(configDir, "policy.json"), JSON.stringify(policy));

  const orcaBin = program(root, "fake-orca", here("../worker/fake-orca.ts"), {
    FAKE_ORCA_DIR: orcaDir,
    ...(!options.sandbox && { FAKE_ORCA_DIRECT: "1" }),
  });
  const bin = program(root, "claude", here("../worker/fake-claude.ts"), { FAKE_SCRIPTS: scripts });
  const agent = {
    bin,
    readPaths: [here("../worker/fake-claude.ts"), process.execPath, scripts],
  };
  // One script for the Workers that change the branch, and one for the Review, which `diff.md`
  // of its brief tells apart. Sourced, so that `exit` means the same in both.
  const script = (content: string) => writeFileSync(join(scripts, "work.sh"), content);
  const review = (content: string) => writeFileSync(join(scripts, "review.sh"), content);
  writeFileSync(
    join(scripts, "script.sh"),
    'if [ -f "$BRIEF/diff.md" ]; then . "$FAKE_SCRIPTS/review.sh"; else . "$FAKE_SCRIPTS/work.sh"; fi\n',
  );
  script(WORK);
  review(CLEAN);

  const routers: ChildProcess[] = [];
  /** How far the test has moved the clock, for all its Routers. */
  let ahead = 0;

  /**
   * Starts a Router. `idle` resolves each time it has done all it can and sleeps, with no Stage
   * running.
   */
  function start(env: Record<string, string> = {}, config = configDir, nodeArgs: string[] = []) {
    const scriptLauncher = options.sandbox ? undefined : here("fake-launch.ts");
    const urls = { apiUrl: github.apiUrl, gitUrl: github.url };
    const checks = options.checks && { checks: options.checks };
    const args = { configDir: config, ...urls, ...checks, orcaBin, agent, scriptLauncher, ahead };
    const program = [...nodeArgs, here("drive.ts"), JSON.stringify(args)];
    const child = spawn(process.execPath, program, {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        FAKE_SCRIPTS: scripts,
        ...env,
      },
    });
    routers.push(child);
    let log = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      log += chunk;
    });
    const sleeps: { sleeping: number; busy: boolean }[] = [];
    let waiting: (() => void) | undefined;
    let code: number | null | undefined;
    child.on("message", (message: { sleeping: number; busy: boolean }) => {
      sleeps.push(message);
      waiting?.();
    });
    const exited = new Promise<number | null>((resolve) =>
      child.on("close", (status) => {
        code = status;
        waiting?.();
        resolve(status);
      }),
    );
    let asked = 0;

    async function asleep() {
      while (sleeps.length === 0) {
        if (code !== undefined) throw new Error(`the Router ended (${code}):\n${log}`);
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      }
      const next = sleeps.shift() as (typeof sleeps)[number];
      asked = next.sleeping;
      return next;
    }

    /** How long the Router now sleeps. */
    async function idle(): Promise<number> {
      while ((await asleep()).busy);
      return asked;
    }

    return {
      idle,
      /** Moves the clock and resolves at the Router's next sleep, also while Stages run. */
      async poll(ms = asked): Promise<number> {
        sleeps.length = 0;
        ahead += ms;
        child.send({ advance: ms });
        await asleep();
        return asked;
      },
      exited,
      /** Moves the clock and waits for nothing: for a Router that is busy. */
      advance(ms: number): void {
        ahead += ms;
        child.send({ advance: ms });
      },
      log: () => log,
      /** Moves the clock, by default to the end of the sleep, and waits for the next one. */
      async tick(ms = asked): Promise<number> {
        ahead += ms;
        child.send({ advance: ms });
        return idle();
      },
      kill: (signal: NodeJS.Signals = "SIGTERM") => child.kill(signal),
      async stop(signal: NodeJS.Signals = "SIGTERM"): Promise<number | null> {
        child.kill(signal);
        return exited;
      },
    };
  }

  /** Every terminal Orca was asked to open, oldest first. */
  const opened = () => {
    const created = join(orcaDir, "created");
    if (!existsSync(created)) return [];
    return readFileSync(created, "utf8")
      .trim()
      .split("\n")
      .map((handle) => {
        const file = join(orcaDir, `${handle}.json`);
        return { handle, file, ...JSON.parse(readFileSync(file, "utf8")) };
      });
  };

  /** The terminals of Gates. What the program shows is read, and lines are typed into it. */
  const gates = () =>
    opened()
      .filter((terminal) => terminal.command.includes(" 'gate' "))
      .map(({ handle, file, pid, title, worktree, command, input, output }) => ({
        handle: handle as string,
        title: title as string,
        worktree: worktree as string,
        command: command as string,
        closed: () => existsSync(`${file}.closed`),
        alive: () => processesWith(command.match(/'--id' '([^']+)'/)[1]).includes(pid),
        shown: () => readFileSync(output, "utf8"),
        type(line: string): void {
          // Not waiting: a program that has ended reads nothing, and the test must not hang.
          const pipe = openSync(input, constants.O_WRONLY | constants.O_NONBLOCK);
          writeSync(pipe, `${line}\n`);
          closeSync(pipe);
        },
        /** The tab is closed by the human, with no answer. */
        closeTab(): void {
          process.kill(-pid, "SIGHUP");
          writeFileSync(`${file}.closed`, "");
        },
      }));

  /** The terminals of Exit notices, and what each shows. */
  const notices = () =>
    opened()
      .filter((terminal) => terminal.command.includes(" 'notice' "))
      .map(({ file, title, command, output }) => ({
        title: title as string,
        command: command as string,
        closed: () => existsSync(`${file}.closed`),
        shown: () => readFileSync(output, "utf8"),
      }));

  /** The latest Gate terminal, once its program waits for a line. */
  async function gate(count = gates().length || 1) {
    await until(() => gates().length >= count && asking(gates()[count - 1]?.shown()));
    return gates()[count - 1] as ReturnType<typeof gates>[number];
  }

  /** Types into the latest Gate terminal, each line once the program asks for it. */
  async function answer(...lines: string[]) {
    const terminal = await gate();
    for (const line of lines) {
      await until(() => asking(terminal.shown()));
      const before = screen(terminal.shown()).length;
      terminal.type(line);
      // Until the program has answered back, or ended.
      await until(
        () =>
          !terminal.alive() ||
          (asking(terminal.shown()) && screen(terminal.shown()).length > before),
      );
    }
    return terminal;
  }

  /** What Orca was asked to open for Workers. */
  const terminals = () =>
    opened()
      .filter((terminal) => terminal.input === undefined)
      .map(({ file, worktree, command }) => {
        const launchFile = (command as string).match(/'([^']*launch\.json)'/)?.[1] as string;
        return {
          worktree: worktree as string,
          closed: existsSync(`${file}.closed`),
          launch: JSON.parse(readFileSync(launchFile, "utf8")) as {
            stageDir: string;
            deadline: number;
            settings: { filesystem: { denyRead: string[] } };
            allowedHosts: string[];
            argv: string[];
          },
        };
      });

  /** The files of the Job brief that the Worker in the n-th terminal was given. */
  const brief = (n = 0) => {
    const folder = join(terminals()[n]?.launch.stageDir as string, "brief");
    return Object.fromEntries(
      readdirSync(folder).map((name) => [name, readFileSync(join(folder, name), "utf8")]),
    );
  };

  /** The folders of the script runs of a Job, oldest first. */
  const runsOf = (issue: number) => {
    const stages = join(configDir, "jobs", String(issue), "stages");
    return readdirSync(stages)
      .sort()
      .flatMap((stage) =>
        ["install", "install-again", "verify"]
          .map((step) => ({ step, dir: join(stages, stage, step) }))
          .filter(({ dir }) => existsSync(join(dir, "launch.json"))),
      )
      .map(({ step, dir }) => ({
        step,
        dir,
        launch: JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")),
      }));
  };

  /** An issue with the entry label. */
  function ticket(number: number, more: Partial<FakeIssue> = {}): FakeIssue {
    const issue = github.addIssue({ number, title: `Ticket ${number}`, body: "Do it.", ...more });
    github.label(number, ENTRY);
    return issue;
  }

  const worktreeCreations = () => {
    const file = join(orcaDir, "worktrees");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
  };

  /** Runs the real CLI, as the human does. */
  function cli(...args: string[]): Promise<{ code: number | null; out: string }> {
    const command = here("../../src/cli.ts");
    const child = spawn(process.execPath, [command, ...args, "--config-dir", configDir]);
    let out = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
      });
    }
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
  }

  const made = {
    cli,
    github,
    root,
    configDir,
    checkout,
    orcaDir,
    scripts,
    script,
    review,
    onGitHub,
    start,
    terminals,
    gates,
    gate,
    notices,
    answer,
    brief,
    runs: runsOf,
    ticket,
    worktreeCreations,
    /** The bodies of the comments on an issue. */
    reports: (issue: number) => github.comments(issue).map((comment) => comment.body),
    orcaClosed(closed: boolean): void {
      const flag = join(orcaDir, "closed");
      if (closed) writeFileSync(flag, "");
      else rmSync(flag, { force: true });
    },
    /** Kills the Workers and their terminals' processes, as a stop of the computer would. */
    async killWorkers(): Promise<void> {
      const stages = terminals().map(({ launch }) => launch.stageDir);
      for (const pid of processesWith(...stages)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      await until(() => processesWith(...stages).length === 0);
    },
    /** Gives every terminal another handle, as a restart of Orca does. */
    renameTerminals(): void {
      const created = join(orcaDir, "created");
      const renamed = opened().map(({ handle, file }) => {
        renameSync(file, join(orcaDir, `${handle}_again.json`));
        return `${handle}_again`;
      });
      writeFileSync(created, `${renamed.join("\n")}\n`);
    },
    /** A second config folder of the same Policy, and so of the same checkout. */
    async otherConfig(): Promise<string> {
      const other = dir("config-2");
      for (const name of readdirSync(configDir)) {
        if (name === "jobs" || name.startsWith("pace") || name.startsWith("ledger")) continue;
        copyFileSync(join(configDir, name), join(other, name));
        chmodSync(join(other, name), 0o600);
      }
      return other;
    },
    /** How many Workers were started, also of Stages whose folders are gone. */
    started: () => opened().filter((terminal) => terminal.input === undefined).length,
    filesOf: (folder: string) => readdirSync(folder).sort(),
    mkdir: (path: string) => mkdirSync(join(configDir, path), { recursive: true }),
    /** The Routers, before what they started: they would start more. */
    kill(): void {
      for (const router of routers) router.kill("SIGKILL");
    },
    /** Of a world whose processes are gone. */
    async remove(): Promise<void> {
      await github.close();
      await Promise.all(
        [root, configDir].map((path) => rm(path, { recursive: true, force: true })),
      );
    },
  };
  worlds.push(made);
  return made;
}
