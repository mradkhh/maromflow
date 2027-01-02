/** A file is replaced only after a yes, durably, with the old one kept beside it. */
import { chmodSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { makeFolder, replaceFile } from "../durable.ts";
import type { Terminal } from "./terminal.ts";

export function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Whether `path` now holds `content`, or what counts as the same. */
export async function writeAsked(
  term: Terminal,
  path: string,
  content: string,
  same: (old: string) => boolean = (old) => old === content,
): Promise<boolean> {
  const old = readIfThere(path);
  if (old !== undefined && same(old)) return true;
  if (old !== undefined && !(await term.yes(`Replace ${path}?`))) {
    term.say("Left as it is.");
    return false;
  }
  makeFolder(dirname(path));
  // Of a link, the file it leads to: the link stays.
  const target = old === undefined ? path : realpathSync(path);
  if (old !== undefined) replaceFile(`${target}.old`, old);
  replaceFile(target, content);
  term.say(old === undefined ? "Written:" : "Replaced; the old one is beside it as .old:");
  term.whole(path);
  return true;
}

/** Offers to take a secret file out of the reach of others. */
export async function ownerOnly(term: Terminal, path: string): Promise<void> {
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats || (stats.mode & 0o077) === 0) return;
  term.say("Others can read this file:");
  term.whole(path);
  if (await term.yes("Make it readable by you only?", true)) chmodSync(path, 0o600);
}
