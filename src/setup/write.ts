/** A file is replaced only after a yes, durably, with the old one kept beside it. */
import { chmodSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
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

/** A name beside `path` that nothing has yet: no copy is written over another. */
function copyName(path: string): string {
  let name = `${path}.old`;
  for (let at = 2; existsSync(name); at++) name = `${path}.old.${at}`;
  return name;
}

/** Whether `path` now holds `content`, or what counts as the same. */
export async function writeAsked(
  term: Terminal,
  path: string,
  content: string,
  {
    same = (old: string) => old === content,
    secret = false,
  }: { same?: (old: string) => boolean; secret?: boolean } = {},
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
  const copy = old === undefined ? undefined : copyName(target);
  if (copy !== undefined) replaceFile(copy, old as string);
  replaceFile(target, content);
  term.say(copy === undefined ? "Written:" : "Replaced:");
  term.whole(path);
  if (copy !== undefined) {
    term.say(
      secret ? "This copy still holds the old secret. Delete it when you can:" : "The old one:",
    );
    term.whole(copy);
  }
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
