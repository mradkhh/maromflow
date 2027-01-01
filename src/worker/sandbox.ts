import { readdirSync, readFileSync, realpathSync } from "node:fs";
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
  /** Hosts that stay out of reach whatever `hosts` says. */
  denied?: string[];
  /**
   * The command may open Unix sockets. `srt` cannot tell one from another on Linux, so those of
   * this machine are kept out by hiding their files.
   */
  unixSockets?: boolean;
}

const isWithin = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/** The sockets of this machine that are in no folder that is hidden as a whole. */
function socketsInSight(): string[] {
  const hidden = [...HIDDEN, homedir()];
  const found = new Set<string>();
  // Seven columns, then the path, if it has one. A name that starts with `@` is no file: the
  // sandbox's own network does not reach it.
  for (const line of readFileSync("/proc/net/unix", "utf8").split("\n")) {
    const path = line.match(/^(?:\S+ +){7}(\/.*)$/)?.[1];
    if (path === undefined) continue;
    try {
      const real = realpathSync(path);
      if (!hidden.some((dir) => isWithin(real, dir))) found.add(real);
    } catch {} // Gone, or in a folder this user cannot enter.
  }
  return [...found];
}

/** The `srt` settings of one launch. `launch.ts` adds the check of each request. */
export function sandboxSettings(walls: Walls) {
  return {
    network: {
      allowedDomains: walls.hosts,
      deniedDomains: walls.denied ?? [],
      // Every request must be one the launcher can read and judge.
      tlsTerminate: {},
      refuseOpaqueTunnels: true,
      requireHostMatch: true,
      stripResponseHeaders: ["authorization"],
      ...(walls.unixSockets && { allowAllUnixSockets: true }),
    },
    filesystem: {
      denyRead: [
        ...HIDDEN,
        homedir(),
        ...sharedTmpEntries(),
        ...(walls.unixSockets ? socketsInSight() : []),
        ...walls.hidden,
      ],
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

/**
 * Adds to the `bwrap` command that `srt` made. Every sandbox gets an IPC namespace of its own.
 *
 * With `unixSockets`, `srt`'s shared temporary space is covered by an empty folder: it is mounted
 * as it is now, so a socket made there later would be in reach. Without its filter, user namespaces
 * must be refused by bubblewrap, or the command could take these mounts away.
 *
 * Throws when any of this cannot be made sure of.
 */
export function closeSandbox(wrapped: string, unixSockets: boolean): string {
  // What follows ` -- ` is the command to run, which may hold any text.
  const options = `${wrapped.split(" -- ", 1)[0]} `;
  const at = options.indexOf(" --dev /dev ");
  if (at === -1) throw new Error("the sandbox cannot be closed: `srt` made another command");
  if (unixSockets && !options.includes(" --disable-userns ")) {
    throw new Error(
      "the sandbox cannot be closed around Unix sockets; is bubblewrap 0.8 or later?",
    );
  }
  const more = ` --unshare-ipc${unixSockets ? ` --tmpfs ${SRT_SHARED_TMP}` : ""}`;
  return `${wrapped.slice(0, at)}${more}${wrapped.slice(at)}`;
}

/** `host` or `host:port`, where the host may start with `*.`. */
export function hostMatches(pattern: string, host: string, port: number): boolean {
  const [, name = "", only] = /^(.*?)(?::(\d+))?$/.exec(pattern.toLowerCase()) ?? [];
  if (only !== undefined && Number(only) !== port) return false;
  return name.startsWith("*.") ? host.endsWith(name.slice(1)) : host === name;
}
