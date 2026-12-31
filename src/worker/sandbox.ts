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
  /** Every host that may be reached, for a Worker the agent's API among them. */
  hosts: string[];
  /** Ports of this machine that may be reached, over HTTP and raw TCP. */
  localPorts?: number[];
}

const LOCAL_NAMES = ["localhost", "127.0.0.1"];

/** A path no server has. Its rule makes `srt` refuse every tunnel to the host that it cannot read. */
const READ_ONLY_TUNNELS = "/.maromflow-read-requests";

/**
 * With no local port every request must be one the launcher can read and judge. A database driver
 * speaks no HTTP, so with local ports the tunnels that cannot be read are allowed, and then taken
 * away again from every other host.
 */
function network(hosts: string[], ports: number[]) {
  const local = ports.flatMap((port) => LOCAL_NAMES.map((name) => `${name}:${port}`));
  if (local.length === 0) {
    return { allowedDomains: hosts, tlsTerminate: {}, refuseOpaqueTunnels: true };
  }
  return {
    allowedDomains: [...hosts, ...local],
    // Also for a server that speaks first, and for TLS that only the client can check.
    tlsTerminate: { excludeDomains: LOCAL_NAMES },
    refuseOpaqueTunnels: false,
    denyWrite: hosts.map((host) => `${host}${READ_ONLY_TUNNELS}`),
  };
}

/** The `srt` settings of one launch. `launch.ts` adds the check of each request. */
export function sandboxSettings(walls: Walls) {
  return {
    network: {
      ...network(walls.hosts, walls.localPorts ?? []),
      deniedDomains: [],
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
