/** The systemd user service that runs the Router: what its file says, and how it is looked at. */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ok, type Result, warning } from "../doctor/result.ts";
import { routerRunning } from "../router/lock.ts";
import { defaultConfigDir } from "../settings/policy.ts";

const run = promisify(execFile);

export const SERVICE = "maromflow.service";
export const unitPath = () => join(homedir(), ".config", "systemd", "user", SERVICE);

export interface Unit {
  node: string;
  /** `cli.ts` from source, `cli.js` of a build. */
  cli: string;
  /** Left out: the default one. */
  configDir?: string | undefined;
  path: string[];
  orcaBin?: string | undefined;
}

/** This maromflow, by absolute paths. */
export function ownProgram(): { node: string; cli: string } {
  const cli = join(import.meta.dirname, "..", `cli${import.meta.filename.slice(-3)}`);
  return { node: process.execPath, cli: realpathSync(cli) };
}

/** One value in a unit file: quoted, with systemd's `%` taken as itself. */
function quoted(text: string): string {
  if (/[\n\r]/.test(text)) throw new Error("a path with a line break cannot be in a service");
  const escaped = text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${escaped}"`;
}

export function unitFile({ node, cli, configDir, path, orcaBin }: Unit): string {
  const args = [cli, "run", ...(configDir === undefined ? [] : ["--config-dir", configDir])];
  // systemd refuses such a program, however it is written.
  if (/["'\\]/.test(node)) throw new Error(`systemd cannot run a program with this path: ${node}`);
  // In an argument `$` starts a variable; in the program's path it does not.
  const words = [quoted(node), ...args.map((arg) => quoted(arg).replaceAll("$", "$$$$"))];
  const environment = [
    `PATH=${path.join(":")}`,
    ...(orcaBin ? [`ORCA_CLI_COMMAND=${orcaBin}`] : []),
  ];
  return `[Unit]
Description=maromflow Router
# No limit on starts: one would keep it down after the cause is repaired.
StartLimitIntervalSec=0

[Service]
ExecStart=${words.join(" ")}
${environment.map((entry) => `Environment=${quoted(entry)}`).join("\n")}
# Wrong settings end it with 2: a restart would not help.
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=2
# A SIGTERM ends its Stages cleanly; only then is anything killed.
KillMode=mixed
TimeoutStopSec=120

[Install]
WantedBy=default.target
`;
}

/** The words of the `ExecStart` that `unitFile` wrote. */
export function execWords(unit: string): string[] {
  const line = unit.match(/^ExecStart=(.*)$/m)?.[1] ?? "";
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(([, inQuotes, bare], index) => {
    const word = (inQuotes ?? bare ?? "").replace(/\\(.)/g, "$1").replaceAll("%%", "%");
    return index === 0 ? word : word.replaceAll("$$", "$");
  });
}

export async function systemctl(...args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await run("systemctl", ["--user", ...args], { timeout: 60_000 });
    return { ok: true, out: stdout.trim() };
  } catch (error) {
    return { ok: false, out: ((error as { stdout?: string }).stdout ?? "").trim() };
  }
}

/** Whether there is a systemd of this user to talk to. */
export const hasSystemd = async () => (await systemctl("show-environment")).ok;

/** All of it only warns: a Router may be run by hand. */
export async function serviceChecks(configDir: string): Promise<Result[]> {
  if (!(await hasSystemd())) {
    return [warning("There is no systemd: run the Router by hand.", undefined, "maromflow run")];
  }
  let unit: string;
  try {
    unit = readFileSync(unitPath(), "utf8");
  } catch {
    return [warning("The service is not installed.", "Install it with:", "maromflow setup")];
  }
  const words = execWords(unit);
  const results: Result[] = [];
  if (words.slice(0, 2).some((path) => !existsSync(path))) {
    results.push(
      warning("The service names a program that is gone.", "Write it anew:", "maromflow setup"),
    );
  }
  const given = words.indexOf("--config-dir");
  const theirs = given === -1 ? defaultConfigDir() : (words[given + 1] as string);
  if (theirs !== configDir) {
    results.push(warning(`The service uses another config folder: ${theirs}.`));
  }
  if ((await systemctl("is-enabled", SERVICE)).out !== "enabled") {
    results.push(
      warning(
        "The service does not start at login.",
        "Enable it:",
        `systemctl --user enable ${SERVICE}`,
      ),
    );
  }
  if ((await systemctl("is-active", SERVICE)).out !== "active") {
    results.push(
      (await routerRunning(configDir))
        ? warning("A Router runs by hand; the service is not running.")
        : warning("The service is not running.", "Start it:", `systemctl --user start ${SERVICE}`),
    );
  }
  return results.length > 0 ? results : [ok("The service is installed and running.")];
}
