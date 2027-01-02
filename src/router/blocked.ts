/** What keeps the Router from starting Stages, kept in a file for `status`. */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Result, show } from "../doctor/result.ts";
import { replaceFile } from "../durable.ts";

const BLOCKED_FILE = "blocked.json";

export function saveBlocked(configDir: string, results: Result[]): void {
  replaceFile(join(configDir, BLOCKED_FILE), JSON.stringify(results.map(show)));
}

export function dropBlocked(configDir: string): void {
  rmSync(join(configDir, BLOCKED_FILE), { force: true });
}

export function readBlocked(configDir: string): string[] {
  try {
    const found: unknown = JSON.parse(readFileSync(join(configDir, BLOCKED_FILE), "utf8"));
    return Array.isArray(found) ? found.filter((one) => typeof one === "string") : [];
  } catch {
    return [];
  }
}
