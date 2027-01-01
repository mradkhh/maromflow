/**
 * What a Worker used, from the transcripts in its config folder. The Worker wrote them, so only
 * regular files of a bounded size are read, and of them only finite counts.
 */
import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { readWorkerFile } from "./worker-file.ts";

/** In a Stage's `out` folder: the latest that the Worker's status line was given. */
export const STATUS_FILE = "status.json";
export const MAX_STATUS_BYTES = 64 * 1024;

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Usage {
  /** Null when no transcript tells. */
  tokens: Tokens | null;
  /** Something could not be read, so the counts may be too low. */
  partial: boolean;
}

const MAX_FILES = 500;
/** Of files and folders that are looked at. */
const MAX_ENTRIES = 5000;
const MAX_DEPTH = 6;
/** Of all transcripts of one Worker together. */
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_COUNT = 1e12;

const FIELDS = [
  ["input", "input_tokens", true],
  ["output", "output_tokens", true],
  ["cacheRead", "cache_read_input_tokens", false],
  ["cacheWrite", "cache_creation_input_tokens", false],
] as const;

const count = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_COUNT
    ? (value as number)
    : undefined;

function countsOf(usage: Record<string, unknown>): Tokens | undefined {
  const found = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const [name, field, needed] of FIELDS) {
    const value = count(usage[field] ?? (needed ? undefined : 0));
    if (value === undefined) return undefined;
    found[name] = value;
  }
  return found;
}

/** Reads the transcripts below `configDir/projects`, sub-agents' among them. */
export function readUsage(configDir: string): Usage {
  /** By message id: a message has a line per block, each with the same usage. */
  const messages = new Map<string, Tokens>();
  let partial = false;
  let files = 0;
  let seen = 0;
  let bytes = 0;

  function readFile(path: string) {
    if (++files > MAX_FILES) {
      partial = true;
      return;
    }
    // Throws, and the counts are partial, when it does not fit in what is left.
    const text = readWorkerFile(path, MAX_BYTES - bytes) ?? "";
    bytes += Buffer.byteLength(text);
    for (const line of text.split("\n")) {
      // Most lines are tool output, which need not be parsed.
      if (!line.includes('"usage"')) continue;
      let entry: { type?: unknown; message?: { id?: unknown; usage?: unknown } } | null;
      try {
        entry = JSON.parse(line);
      } catch {
        partial = true;
        continue;
      }
      const { id, usage } = (entry?.type === "assistant" && entry.message) || {};
      if (typeof id !== "string" || typeof usage !== "object" || usage === null) continue;
      const found = countsOf(usage as Record<string, unknown>);
      if (!found) {
        partial = true;
        continue;
      }
      const before = messages.get(id);
      for (const [name] of FIELDS) found[name] = Math.max(found[name], before?.[name] ?? 0);
      messages.set(id, found);
    }
  }

  function walk(folder: string, depth: number) {
    // Entry by entry, so that the bound holds before a huge folder is listed.
    const open = opendirSync(folder);
    try {
      // An entry follows no link: a link is neither a file nor a folder here.
      for (let entry = open.readSync(); entry; entry = open.readSync()) {
        if (++seen > MAX_ENTRIES) {
          partial = true;
          return;
        }
        const path = join(folder, entry.name);
        try {
          if (entry.isDirectory() && depth < MAX_DEPTH) walk(path, depth + 1);
          else if (entry.name.endsWith(".jsonl")) {
            if (entry.isFile()) readFile(path);
            else partial = true;
          }
        } catch {
          partial = true;
        }
      }
    } finally {
      open.closeSync();
    }
  }

  try {
    const projects = join(configDir, "projects");
    if (!lstatSync(configDir).isDirectory() || !lstatSync(projects).isDirectory()) {
      return { tokens: null, partial: true };
    }
    walk(projects, 0);
  } catch {
    return { tokens: null, partial };
  }
  if (messages.size === 0) return { tokens: null, partial };
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const found of messages.values()) {
    for (const [name] of FIELDS) tokens[name] += found[name];
  }
  return { tokens, partial };
}
