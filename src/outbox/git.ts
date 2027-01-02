import { spawn } from "node:child_process";

export type GitResult = { code: number; stdout: string; stderr: string };

const PASSED_ON = [
  "PATH",
  "TMPDIR",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
];

const TIMEOUT_MS = 600_000;

/**
 * Git with an environment built from nothing: no user or system config (which could rewrite the
 * remote URL to one that uses the user's own login), no tracing and no inherited `GIT_*`.
 */
export function git(
  args: string[],
  env: Record<string, string> = {},
  timeoutMs = TIMEOUT_MS,
): Promise<GitResult> {
  const clean: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    LC_ALL: "C",
  };
  for (const name of PASSED_ON) {
    const value = process.env[name];
    if (value !== undefined) clean[name] = value;
  }
  return new Promise((resolve, reject) => {
    const settings = ["core.hooksPath=/dev/null", "core.fsync=committed,loose-object,reference"];
    const child = spawn("git", [...settings.flatMap((one) => ["-c", one]), ...args], {
      env: { ...clean, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so that a timeout also ends helpers such as `git-remote-http`,
      // which hold the pipes open and the token in their environment.
      detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    }, timeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) stderr += `git timed out after ${timeoutMs} ms`;
      // Killed by a signal is a failure too, and never the "no" of a yes/no command.
      resolve({ code: code ?? 128, stdout, stderr });
    });
  });
}

/** A yes/no command: exit 0 is yes, 1 is no, and anything else is a failure. */
export async function gitAsk(args: string[], timeoutMs?: number): Promise<boolean> {
  const result = await git(args, {}, timeoutMs);
  if (result.code > 1) {
    throw new Error(`git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return result.code === 0;
}

export async function gitOk(
  args: string[],
  env?: Record<string, string>,
  timeoutMs?: number,
): Promise<string> {
  const result = await git(args, env, timeoutMs);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

/** Options for a command that talks to the remote, and the environment that carries the token. */
export function remoteAccess(url: string, token: string | undefined) {
  const args = [
    "-c",
    "credential.helper=",
    "-c",
    "http.followRedirects=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "protocol.http.allow=always",
  ];
  if (token === undefined) return { args, env: {}, secrets: [] };
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  // Config from the environment: the token reaches neither argv nor any file.
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${url}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
  return { args, env, secrets: [token, basic] };
}

export function redact(text: string, secrets: string[]): string {
  return secrets.reduce((result, secret) => result.replaceAll(secret, "***"), text);
}
