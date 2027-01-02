/**
 * One tiny real Claude run, in the sandbox and with the login that a Worker gets: only this proves
 * the token. It is run by the Worker's own launcher, headless and without Orca.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Policy, readPolicy } from "../settings/policy.ts";
import { claudeAgent } from "../worker/agent.ts";
import type { Launch } from "../worker/launch.ts";
import { outputTail } from "../worker/output.ts";
import { killStage, STAGE_MARKER } from "../worker/process-tree.ts";
import { sandboxSettings } from "../worker/sandbox.ts";
import type { Places } from "./options.ts";
import { ok, problem, type Result, unknown } from "./result.ts";

const TIME_MS = 180_000;

export async function workerCheck(configDir: string, places: Places): Promise<Result> {
  let policy: Policy;
  try {
    policy = readPolicy(configDir);
  } catch (error) {
    return problem(`Worker run: ${(error as Error).message}`, "Run doctor, and fix that first.");
  }
  if (policy.build.agent === "claude-local") {
    return unknown("Worker run: Build runs on claude-local, which uses no token.");
  }
  const root = mkdtempSync(join(tmpdir(), "maromflow-check-"));
  const srtTmp = mkdtempSync("/tmp/mf-");
  const stageDir = join(root, "stage");
  try {
    const dir = (name: string) => {
      const path = join(stageDir, name);
      mkdirSync(path, { recursive: true, mode: 0o700 });
      return path;
    };
    const [clone, config, control, out, home, tmp] = [
      dir("clone"),
      dir("config"),
      dir("control"),
      dir("out"),
      dir("home"),
      dir("tmp"),
    ];
    const agent = claudeAgent({ bin: places.claudeBin });
    const started = agent.prepare({
      cloneDir: clone,
      configDir: config,
      controlDir: control,
      eventsFile: join(out, "events"),
      statusFile: join(out, "status"),
      model: policy.build.model,
      effort: policy.build.effort,
      message: "Reply with the single word OK.",
    });
    const [program = "", ...args] = started.argv;
    const settings = sandboxSettings({
      hidden: [policy.tokenFile, policy.app.keyFile, configDir],
      readable: [...started.readPaths, srtTmp],
      writable: [clone, config, home, tmp, out],
      readOnly: [control],
      hosts: [agent.api.host],
    });
    const launch: Launch = {
      stageDir,
      settings,
      srtTmp,
      cwd: clone,
      api: agent.api,
      login: { tokenFile: policy.tokenFile, credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
      allowedHosts: [],
      env: { HOME: home, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, ...started.env },
      argv: [program, "-p", ...args],
      deadline: Date.now() + TIME_MS,
      overFile: join(stageDir, "over"),
      refusedFile: join(stageDir, "refused-requests"),
    };
    const launchFile = join(stageDir, "launch.json");
    writeFileSync(launchFile, JSON.stringify(launch));
    const { code, output } = await launched(places, launchFile, stageDir);
    if (code === 0) return ok("A Claude run in the sandbox worked.");
    const token = readFileSync(policy.tokenFile, "utf8").trim();
    const end = outputTail(output.replaceAll(token, "***"), 300).trim().split("\n").slice(-3);
    const why = end.join(" ") || "it printed nothing";
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|[Cc]onnection error/.test(why)) {
      return unknown(`Worker run: Claude's API could not be reached: ${why}`);
    }
    return problem(
      `The Claude run failed: ${why}`,
      "If it is the login, run `claude setup-token` and give the token to `maromflow setup`. " +
        "Else check the Build model in the Policy.",
    );
  } catch (error) {
    return unknown(`Worker run: ${(error as Error).message}`);
  } finally {
    await killStage(stageDir);
    for (const folder of [root, srtTmp]) rmSync(folder, { recursive: true, force: true });
  }
}

function launched(
  { scriptLauncher }: Places,
  launchFile: string,
  stageDir: string,
): Promise<{ code: number | null; output: string }> {
  const launcher =
    scriptLauncher ??
    join(import.meta.dirname, "..", "worker", `launch${import.meta.filename.slice(-3)}`);
  const child = spawn(process.execPath, [launcher, launchFile], {
    env: { ...process.env, [STAGE_MARKER]: stageDir },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-64 * 1024);
    });
  }
  const timer = setTimeout(() => void killStage(stageDir), TIME_MS + 1000);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", async (code) => {
      // What it left running may hold the output open.
      await killStage(stageDir);
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
