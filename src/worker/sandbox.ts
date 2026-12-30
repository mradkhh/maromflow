import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The `srt` program of the pinned version. */
export const srtCli = join(
  dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/sandbox-runtime"))),
  "cli.js",
);

/** Folders with a user's files or with sockets of running programs. */
const HIDDEN = ["/home", "/root", "/run", "/tmp", "/var/tmp", "/mnt", "/media"];

/**
 * `srt` keeps this folder of the host in the sandbox whatever hides `/tmp`. So it is made
 * read-only, and what is in it at launch is hidden entry by entry: hiding the folder has no effect.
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
  hosts: string[];
  credentialEnv: string;
  credentialHosts: string[];
}

/** The `srt` settings of one Worker. */
export function sandboxSettings(walls: Walls) {
  return {
    network: {
      allowedDomains: [...walls.credentialHosts, ...walls.hosts],
      deniedDomains: [],
      // Needed to put the real token back into a request on its way out.
      tlsTerminate: {},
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
    credentials: {
      envVars: [{ name: walls.credentialEnv, mode: "mask", injectHosts: walls.credentialHosts }],
    },
  };
}
