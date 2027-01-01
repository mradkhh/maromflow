// Runs outside the sandbox and holds it: it uses `srt` as a library. It runs in a Worker's Orca
// terminal, or as a child of maromflow for a script. For a Worker the token stays in this process:
// the Worker gets a placeholder, and the real value is put into the requests to the agent's API on
// their way out. For a script no token is read at all.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import {
  type FilterRequestCallback,
  SandboxManager,
  type SandboxRuntimeConfig,
} from "@anthropic-ai/sandbox-runtime";
import type { Agent } from "./agent.ts";
import { bridgePorts } from "./port-bridge.ts";
import { killStage, STAGE_MARKER } from "./process-tree.ts";
import { closeSandbox, hostMatches } from "./sandbox.ts";

/** Written by `runStage` and `runScript`. It holds no secret. */
export interface Launch {
  stageDir: string;
  settings: SandboxRuntimeConfig;
  srtTmp: string;
  /** Where `srt` is started. It protects some names in that folder by mounting over them. */
  cwd: string;
  /** Ports of this machine, each reached over a Unix socket in `srtTmp`. */
  ports?: number[];
  /** The model API of a Worker's agent. A script has none. */
  api?: Agent["api"];
  /** The login of a Worker's agent, when it has one. */
  login?: { tokenFile: string; credentialEnv: string };
  /** Hosts whose requests pass as the Worker sends them. */
  allowedHosts: string[];
  /** The environment inside the sandbox, besides what `srt` adds. */
  env: Record<string, string>;
  argv: string[];
  /** When the Stage's time is up, in milliseconds since 1970. */
  deadline: number;
  /** Exists once the Stage is over: nothing may start after that. */
  overFile: string;
  /** Gets one line for each refused request. */
  refusedFile: string;
}

const PLACEHOLDER = "sk-ant-oat01-maromflow-placeholder";

/** Headers with which a request could carry a login of its own. */
const LOGIN_HEADERS = ["authorization", "x-api-key", "cookie", "proxy-authorization"];

function requestFilter(launch: Launch, token: string | undefined): FilterRequestCallback {
  return async (request, info) => {
    const host = info?.target?.host.toLowerCase().replace(/\.$/, "") ?? "";
    const port = info?.target?.port ?? 0;
    if (launch.allowedHosts.some((pattern) => hostMatches(pattern, host, port))) {
      return { action: "allow" };
    }
    const { pathname } = new URL(request.url);
    const { api } = launch;
    if (
      api &&
      info?.scheme === (api.plain ? "http" : "https") &&
      hostMatches(api.host.includes(":") ? api.host : `${api.host}:443`, host, port) &&
      api.requests.includes(`${request.method} ${pathname}`)
    ) {
      return {
        action: "allow",
        removeHeaders: LOGIN_HEADERS,
        ...(token !== undefined && {
          setHeaders: [["authorization", `Bearer ${token}`] as [string, string]],
        }),
      };
    }
    appendFileSync(launch.refusedFile, `${request.method} ${host}:${port}${pathname}\n`);
    return { action: "deny", reason: "maromflow does not allow this request" };
  };
}

/** One word of a `bash` command. */
const word = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const launch = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as Launch;
if (existsSync(launch.overFile) || Date.now() >= launch.deadline) process.exit(1);
const token = launch.login && readFileSync(launch.login.tokenFile, "utf8").trim();

// `srt` runs in this process and reads its environment, which is the user's shell's.
const keep = [STAGE_MARKER, "TERM", "NODE_EXTRA_CA_CERTS"];
for (const name of Object.keys(process.env)) {
  if (!keep.includes(name)) delete process.env[name];
}
Object.assign(process.env, {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: homedir(),
  TERM: process.env.TERM ?? "xterm-256color",
  LANG: "C.UTF-8",
  TMPDIR: launch.srtTmp,
});
process.chdir(launch.cwd);

await bridgePorts(launch.srtTmp, launch.ports ?? []);
await SandboxManager.initialize({
  ...launch.settings,
  network: { ...launch.settings.network, filterRequest: requestFilter(launch, token) },
});

let ending = false;
async function end(code: number) {
  if (ending) return;
  ending = true;
  await killStage(launch.stageDir);
  SandboxManager.cleanupAfterCommand();
  await SandboxManager.reset();
  rmSync(launch.srtTmp, { recursive: true, force: true });
  process.exit(code);
}
// Closing the terminal ends the sandbox, and so does the time limit, also without maromflow.
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void end(1));
}
setTimeout(() => void end(1), launch.deadline - Date.now());

const env = { ...launch.env, ...(launch.login && { [launch.login.credentialEnv]: PLACEHOLDER }) };
const command = [
  "/usr/bin/env",
  // So that an allowed local port of a Worker is reached through the proxy. A script keeps them:
  // it reaches its own servers and the named ports of this machine directly.
  ...(launch.api ? ["-u", "NO_PROXY", "-u", "no_proxy"] : []),
  ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
  ...launch.argv,
];
const made = await SandboxManager.wrapWithSandbox(command.map(word).join(" "), "bash");
const wrapped = closeSandbox(made, launch.settings.network.allowAllUnixSockets === true);
const child = spawn(wrapped, { shell: true, stdio: "inherit" });
child.on("exit", (code) => void end(code ?? 1));
