import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The `srt` program of the pinned version. */
export const srtCli = join(
  dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/sandbox-runtime"))),
  "cli.js",
);

/**
 * Hidden as a whole: the homes; `/run` and `/tmp`, with sockets and files of running programs;
 * `/var`, with logs, dumps and the state of the host's services, some of it readable through the
 * user's groups; and the places where data is kept outside home. Nothing under them is opened
 * again but what `sandboxSettings` is given: an agent needs nothing from `/var`.
 */
const HIDDEN = ["/home", "/root", "/run", "/tmp", "/var", "/mnt", "/media", "/srv"];

/**
 * Shared temporary space of the host that sandboxes use. The Worker cannot write it, and what is in
 * it at launch is hidden from it.
 */
const SRT_SHARED_TMP = "/tmp/claude";

function sharedTmpEntries(): string[] {
  try {
    return readdirSync(SRT_SHARED_TMP).map((name) => join(SRT_SHARED_TMP, name));
  } catch {
    return [];
  }
}

export interface Walls {
  hidden: string[];
  readable: string[];
  writable: string[];
  readOnly: string[];
  /** Every host the Worker may reach, the agent's API among them. */
  hosts: string[];
}

/** The `srt` settings of one Worker. `launch.ts` adds the check of each request. */
export function sandboxSettings(walls: Walls) {
  return {
    network: {
      allowedDomains: walls.hosts,
      deniedDomains: [],
      // Every request must be one the launcher can read and judge.
      tlsTerminate: {},
      refuseOpaqueTunnels: true,
      requireHostMatch: true,
      stripResponseHeaders: ["authorization"],
    },
    filesystem: {
      denyRead: [...HIDDEN, homedir(), ...sharedTmpEntries(), ...walls.hidden],
      allowRead: [
        join(dirname(srtCli), "..", "vendor"),
        ...walls.readable,
        ...walls.writable,
        ...walls.readOnly,
      ],
      allowWrite: walls.writable,
      denyWrite: [SRT_SHARED_TMP, ...walls.readOnly],
    },
  };
}

/** `host` or `host:port`, where the host may start with `*.`. */
export function hostMatches(pattern: string, host: string, port: number): boolean {
  const [, name = "", only] = /^(.*?)(?::(\d+))?$/.exec(pattern.toLowerCase()) ?? [];
  if (only !== undefined && Number(only) !== port) return false;
  return name.startsWith("*.") ? host.endsWith(name.slice(1)) : host === name;
}
