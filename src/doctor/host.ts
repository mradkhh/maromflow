/** The checks of this machine: what maromflow runs and what it runs on. */
import { execFile } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { findProgram } from "../worker/agent.ts";
import type { Repo } from "../worker/clone.ts";
import { orcaHasRepo, orcaRunning } from "../worker/orca.ts";
import { outputTail } from "../worker/output.ts";
import { runScript } from "../worker/script.ts";
import type { Places } from "./options.ts";
import { needs, ok, problem, type Result, unknown, warning } from "./result.ts";

const run = promisify(execFile);

/** `--attr-source` of `git`. */
const GIT_NEEDED = "2.41";
/** The `StopFailure` hook of Claude Code. */
const CLAUDE_NEEDED = "2.1.78";
const SANDBOX_TOOLS = { bwrap: "bubblewrap", socat: "socat", rg: "ripgrep" };
const SANDBOX_TIME_MS = 30_000;

/** Whether version `have` is `need` or newer. */
export function atLeast(have: string, need: string): boolean {
  const [a, b] = [have, need].map((version) => version.split(".").map(Number));
  for (let at = 0; at < (b?.length ?? 0); at++) {
    const diff = (a?.[at] ?? 0) - (b?.[at] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

export function nodeAndSystem({ nodeVersion, platform }: Places): Result[] {
  const { engines } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { engines: { node: string } };
  const need = engines.node.replace(/[^\d.]/g, "");
  return [
    atLeast(nodeVersion, need)
      ? ok(`Node ${nodeVersion}`)
      : problem(`Node ${nodeVersion} is too old.`, `Install Node ${need} or newer.`),
    platform === "linux"
      ? ok("Linux")
      : problem(`This is ${platform}, not Linux.`, "Run maromflow on a Linux machine."),
  ];
}

async function version(program: string): Promise<string | undefined> {
  const { stdout } = await run(program, ["--version"], { timeout: 20_000 });
  return stdout.match(/\d+\.\d+(\.\d+)?/)?.[0];
}

export async function gitCheck(): Promise<Result> {
  const install = `Install git ${GIT_NEEDED} or newer.`;
  try {
    const have = await version("git");
    if (!have) return warning("git: its version could not be read.");
    return atLeast(have, GIT_NEEDED)
      ? ok(`git ${have}`)
      : problem(`git ${have} is too old.`, install);
  } catch {
    return problem("git is not found or does not run.", install);
  }
}

const runs = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Starts a small sandbox, as a script of a Job is started in one. */
export async function sandboxCheck({ toolDirs, scriptLauncher }: Places): Promise<Result> {
  const missing = Object.entries(SANDBOX_TOOLS).filter(
    ([program]) => !toolDirs.some((dir) => runs(join(dir, program))),
  );
  if (missing.length > 0) {
    const names = missing.map(([, name]) => name).join(", ");
    return problem(
      `The sandbox needs ${names}.`,
      `Install ${names} with your package manager, into /usr/bin.`,
    );
  }
  const root = mkdtempSync(join(tmpdir(), "maromflow-check-"));
  const folder = join(root, "stages", "check");
  const [clone, home] = [join(folder, "clone"), join(folder, "home")];
  try {
    for (const made of [clone, home]) mkdirSync(made, { recursive: true, mode: 0o700 });
    const end = await runScript({
      jobDir: root,
      repo: { hidden: [], objectDirs: [] } as unknown as Repo,
      hidden: [],
      allowedHosts: [],
      timeLimitMs: SANDBOX_TIME_MS,
      dir: join(folder, "run"),
      clone,
      home,
      command: "true",
      ...(scriptLauncher !== undefined && { launcher: scriptLauncher }),
    });
    if (end.ended === "passed") return ok("The sandbox starts.");
    const why = end.ended === "failed" ? outputTail(readFileSync(end.output, "utf8"), 200) : "";
    return sandboxFailed(why);
  } catch (error) {
    let why = (error as Error).message;
    const output = why.match(/see (\S+)$/)?.[1];
    if (output) {
      try {
        why = outputTail(readFileSync(output, "utf8"), 200);
      } catch {}
    }
    return sandboxFailed(why);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const sandboxFailed = (why: string) =>
  problem(
    `The sandbox does not start: ${why.trim().split("\n").slice(-2).join(" ")}`,
    "It needs bubblewrap 0.8 or later and user namespaces for your user. On Ubuntu, AppArmor " +
      "can block them: allow them for bwrap.",
  );

export async function claudeCheck({ claudeBin }: Places): Promise<Result> {
  let program: string;
  try {
    program = findProgram(claudeBin);
  } catch {
    return problem("Claude Code is not found.", "Install Claude Code, with `claude` on PATH.");
  }
  try {
    const have = await version(program);
    if (!have) return warning("Claude Code: its version could not be read.");
    return atLeast(have, CLAUDE_NEEDED)
      ? ok(`Claude Code ${have}`)
      : problem(
          `Claude Code ${have} is too old.`,
          `Update it to ${CLAUDE_NEEDED} or newer:`,
          "claude update",
        );
  } catch {
    return problem("Claude Code does not run.", "Install it anew, and try:", "claude --version");
  }
}

export async function orcaCheck({ orcaBin }: Places, checkout?: string): Promise<Result[]> {
  try {
    findProgram(orcaBin);
  } catch {
    return [
      problem(
        "Orca's command line is not found.",
        "Register it in Orca: Settings, General, Command line. Where it is named orca-ide, " +
          "set ORCA_CLI_COMMAND=orca-ide.",
      ),
      needs("Checkout in Orca", "Orca's command line"),
    ];
  }
  if (!(await orcaRunning(orcaBin))) {
    return [
      problem("Orca is not running.", "Open Orca:", "orca open"),
      needs("Checkout in Orca", "a running Orca"),
    ];
  }
  const running = ok("Orca is running.");
  if (checkout === undefined) return [running, needs("Checkout in Orca", "the checkout")];
  const added = await orcaHasRepo(orcaBin, checkout);
  if (added === undefined)
    return [running, unknown("Orca did not say whether it has the checkout.")];
  return [
    running,
    added
      ? ok("The checkout is in Orca.")
      : problem(
          "The checkout is not added to Orca.",
          "Add it:",
          `orca repo add --path ${shellWord(checkout)}`,
        ),
  ];
}

/** One word of a command that a person copies into a shell. */
export const shellWord = (text: string) =>
  /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/** Whether anything answers HTTP at `url`. */
export async function answers(url: string, timeoutMs = 5000): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${url}/v1/models`, { redirect: "manual", signal });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

export async function localServerCheck(url: string): Promise<Result> {
  return (await answers(url))
    ? ok("The claude-local server answers.")
    : warning(`Nothing answers at ${url}.`, "Start the server; claude-local Stages wait for it.");
}
