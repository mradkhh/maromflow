import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeAgent } from "../../src/worker/agent.ts";
import { quote } from "../../src/worker/quote.ts";
import type { StageOptions } from "../../src/worker/run-stage.ts";

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));

/** A program at `root/name` that runs `script` with Node, with `env` added. */
export function program(
  root: string,
  name: string,
  script: string,
  env: Record<string, string> = {},
) {
  const path = join(root, name);
  const exports = Object.entries(env).map(([key, value]) => `export ${key}=${quote(value)}\n`);
  const exec = `exec ${quote(process.execPath)} ${quote(script)} "$@"\n`;
  writeFileSync(path, `#!/bin/sh\n${exports.join("")}${exec}`);
  chmodSync(path, 0o755);
  return path;
}

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

/** Commits a file and writes a valid Stage result. */
export const WORK = `
set -e
echo work > work.txt
git add -A
git commit -qm "Worker commit"
echo '{"status":"done","summary":"added work.txt"}' > "$RESULT"
`;

/**
 * A repository with an Orca worktree on the Job's branch, a token file, and fake `orca` and
 * `claude` programs. It is under the home folder, which the sandbox hides, as real ones are.
 */
export function fixture(
  options: { sandbox?: boolean; env?: Record<string, string>; under?: string } = {},
) {
  const root = mkdtempSync(join(options.under ?? homedir(), ".maromflow-test-"));
  const main = join(root, "main");
  const worktree = join(root, "worktree");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.name", "Test Owner");
  git(main, "config", "user.email", "owner@example.com");
  writeFileSync(join(main, "README.md"), "hello\n");
  git(main, "add", "-A");
  git(main, "commit", "-qm", "init");
  git(main, "worktree", "add", "-q", "-b", "job/1", worktree);

  const token = `sk-ant-oat01-test-${randomBytes(24).toString("hex")}`;
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const orcaDir = join(root, "orca");
  mkdirSync(orcaDir);
  const orcaBin = program(root, "fake-orca", here("fake-orca.ts"), {
    FAKE_ORCA_DIR: orcaDir,
    ...(!options.sandbox && { FAKE_ORCA_DIRECT: "1" }),
    ...options.env,
  });
  const claude = program(root, "claude", here("fake-claude.ts"));

  const agentReads = [here("fake-claude.ts"), process.execPath];
  const stage = (
    brief: Record<string, string>,
    more: Partial<StageOptions> & { readPaths?: string[] } = {},
  ): StageOptions => {
    const { readPaths = [], ...rest } = more;
    return {
      jobDir: join(root, "job"),
      worktree,
      branch: "job/1",
      baseBranch: "main",
      brief: Object.entries(brief).map(([name, content]) => ({ name, content })),
      model: "test-model",
      tokenFile,
      timeLimitMs: 60_000,
      pollMs: 50,
      orcaBin,
      agent: claudeAgent({ bin: claude, readPaths: [...agentReads, ...readPaths] }),
      ...rest,
    };
  };

  /** What the fake `orca` was asked for, per terminal it opened. */
  const terminals = () =>
    readFileSync(join(orcaDir, "created"), "utf8")
      .trim()
      .split("\n")
      .map((handle) => {
        const file = join(orcaDir, `${handle}.json`);
        const { worktree: tab, command } = JSON.parse(readFileSync(file, "utf8"));
        let closed = true;
        try {
          readFileSync(`${file}.closed`);
        } catch {
          closed = false;
        }
        return { tab: tab as string, command: command as string, closed };
      });

  return {
    orcaBin,
    claude,
    readPaths: agentReads,
    root,
    main,
    worktree,
    orcaDir,
    token,
    tokenFile,
    stage,
    terminals,
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** The host's processes whose command line or environment holds one of `texts`. */
export function processesWith(...texts: string[]): number[] {
  return readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid)
    .filter((pid) =>
      ["cmdline", "environ"].some((file) => {
        try {
          const found = readFileSync(`/proc/${pid}/${file}`, "utf8");
          return texts.some((text) => found.includes(text));
        } catch {
          return false;
        }
      }),
    )
    .map(Number);
}
