// Runs in the Worker's Orca terminal, outside the sandbox: starts `srt` with a clean environment.
// The token is read here and goes to `srt` only through its environment.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

/** Written by `runStage`. It holds no secret. */
export interface Launch {
  srtCli: string;
  srtSettings: string;
  srtTmp: string;
  cwd: string;
  tokenFile: string;
  credentialEnv: string;
  /** The environment inside the sandbox, besides what `srt` adds. */
  env: Record<string, string>;
  argv: string[];
  pidFile: string;
}

const launch = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as Launch;
writeFileSync(launch.pidFile, String(process.pid));

const child = spawn(
  process.execPath,
  [
    launch.srtCli,
    "--settings",
    launch.srtSettings,
    // `srt` would read the command's own options without this.
    "--",
    "/usr/bin/env",
    // So that an allowed local port is reached through the proxy.
    "-u",
    "NO_PROXY",
    "-u",
    "no_proxy",
    ...Object.entries(launch.env).map(([name, value]) => `${name}=${value}`),
    ...launch.argv,
  ],
  {
    cwd: launch.cwd,
    stdio: "inherit",
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: homedir(),
      TERM: process.env.TERM ?? "xterm-256color",
      LANG: "C.UTF-8",
      TMPDIR: launch.srtTmp,
      [launch.credentialEnv]: readFileSync(launch.tokenFile, "utf8").trim(),
    },
  },
);

// Closing the terminal ends the sandbox, and this process leaves after it.
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill("SIGTERM"));
}
child.on("exit", (code) => process.exit(code ?? 1));
