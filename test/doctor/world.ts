/**
 * A machine for `doctor` and `setup`: a fake GitHub, fake `orca`, `claude` and `systemctl` on
 * PATH, and a home folder of its own in the temp folder. The real systemd is never asked.
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Places } from "../../src/doctor/options.ts";
import { commitFile, hostGit, startFakeGitHub } from "../fake-github/server.ts";
import { program } from "../worker/fixture.ts";

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));

export const TOKEN = `sk-ant-oat01-${"Ab3_".repeat(24)}`;
export const CONFIG = { baseBranch: "main", entryLabel: "go" };

const worlds: (() => Promise<void>)[] = [];
export const removeWorlds = async () => {
  await Promise.all(worlds.splice(0).map((remove) => remove()));
};

const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

export async function machine(options: { repoConfig?: object | string | null } = {}) {
  const github = await startFakeGitHub();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mf-doctor-")));
  worlds.push(async () => {
    await github.close();
    rmSync(root, { recursive: true, force: true });
  });
  const dir = (...names: string[]) => {
    const path = join(root, ...names);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const home = dir("home");
  const bin = dir("bin");
  const orcaDir = dir("orca");
  const state = dir("state");
  const configDir = join(home, ".config", "maromflow");
  const unit = join(home, ".config", "systemd", "user", "maromflow.service");

  program(bin, "orca", here("../worker/fake-orca.ts"), { FAKE_ORCA_DIR: orcaDir });
  script(
    join(bin, "claude"),
    `case "$1" in --version) echo "$(cat '${state}/claude-version' 2>/dev/null || echo 2.1.300) (Claude Code)"; exit 0;; esac
if [ -f '${state}/claude-fails' ]; then cat '${state}/claude-fails'; exit 1; fi
echo OK`,
  );
  script(
    join(bin, "systemctl"),
    `shift
echo "$*" >> '${state}/systemctl'
[ -f '${state}/no-systemd' ] && exit 1
case "$1" in
  show-environment|daemon-reload) exit 0;;
  is-enabled) [ -f '${state}/enabled' ] && echo enabled && exit 0; echo disabled; exit 1;;
  is-active) [ -f '${state}/active' ] && echo active && exit 0; echo inactive; exit 3;;
  enable) : > '${state}/enabled';;
  start|restart) : > '${state}/active';;
esac`,
  );
  for (const tool of ["bwrap", "socat", "rg"]) script(join(bin, tool), "exit 0");

  const seed = join(root, "seed");
  hostGit(root, "clone", "--quiet", github.bare, seed);
  const onGitHub = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) commitFile(seed, path, content);
    hostGit(seed, "push", "--quiet", "origin", "main");
  };
  const config = options.repoConfig === undefined ? CONFIG : options.repoConfig;
  if (config !== null) {
    const content = typeof config === "string" ? config : JSON.stringify(config);
    onGitHub({ ".maromflow.json": content });
  }
  github.repoLabels.add(CONFIG.entryLabel);

  const checkout = join(root, "checkout");
  hostGit(root, "clone", "--quiet", github.bare, checkout);
  hostGit(checkout, "remote", "set-url", "origin", `${github.url}/${github.repository}.git`);

  const places: Partial<Places> = {
    apiUrl: github.apiUrl,
    webUrl: github.url,
    toolDirs: [bin],
    scriptLauncher: here("../router/fake-launch.ts"),
  };

  const policy = () => ({
    repository: github.repository,
    checkout,
    owner: "acme",
    app: { id: Number(github.app.appId), installationId: Number(github.app.installationId) },
    tokenFile: "claude-token",
    stages: { build: { model: "test-model" } },
  });

  /** A config folder in which nothing is wrong. */
  function configure(changes: object = {}): void {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(configDir, "claude-token"), `${TOKEN}\n`, { mode: 0o600 });
    copyFileSync(github.app.keyFile, join(configDir, "github-app.pem"));
    chmodSync(join(configDir, "github-app.pem"), 0o600);
    writeFileSync(join(configDir, "policy.json"), JSON.stringify({ ...policy(), ...changes }));
  }

  const env = (more: Record<string, string> = {}) => {
    const given: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      FAKE_SCRIPTS: state,
      ...more,
    };
    // Neither of the machine that runs the tests may be reached.
    delete given.ORCA_CLI_COMMAND;
    delete given.XDG_CONFIG_HOME;
    return given;
  };

  /** Runs a command; `lines` are what is typed, and the input ends after them. */
  function run(
    command: "doctor" | "setup",
    {
      args = [] as string[],
      lines,
      more = {},
    }: { args?: string[]; lines?: string[]; more?: Partial<Places> } = {},
  ): Promise<{ code: number | null; out: string }> {
    const where = JSON.stringify({ ...places, ...more });
    const child = spawn(process.execPath, [here("drive.ts"), command, where, ...args], {
      env: env(),
      cwd: root,
    });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
      });
    }
    child.stdin.on("error", () => {});
    child.stdin.end(lines ? lines.map((line) => `${line}\n`).join("") : "");
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
  }

  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

  return {
    github,
    root,
    home,
    bin,
    orcaDir,
    state,
    checkout,
    configDir,
    unit,
    places,
    env,
    policy,
    configure,
    onGitHub,
    run,
    read,
    flag(name: string, content = ""): void {
      writeFileSync(join(state, name), content);
    },
    orcaFlag(name: string): void {
      writeFileSync(join(orcaDir, name), "");
    },
    /** The text of the key, as it is pasted. */
    key: () => readFileSync(github.app.keyFile, "utf8"),
    calls: () => read(join(state, "systemctl")) ?? "",
    script: (name: string, body: string) => script(join(bin, name), body),
    dir,
  };
}

export type Machine = Awaited<ReturnType<typeof machine>>;

/** The output as one line, so that where it wraps is no matter. */
export const flat = (out: string) => out.replace(/\s+/g, " ");
