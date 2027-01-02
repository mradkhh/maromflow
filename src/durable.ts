/**
 * State that must survive a power loss: written beside, flushed, moved over the old file, and the
 * folder flushed, so that the file is the old one or the new one and never half of one.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Has what was made, moved or removed in `folder` reach the disk. */
export function syncFolder(folder: string): void {
  const fd = openSync(folder, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Makes `folder` and what it lacks above it, for its owner only, so that they stay. */
export function makeFolder(folder: string): void {
  const first = mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (first === undefined) return;
  for (let made = folder; made !== dirname(first); made = dirname(made)) syncFolder(dirname(made));
}

export function replaceFile(path: string, content: string): void {
  const next = `${path}.new`;
  writeFileSync(next, content, { mode: 0o600, flush: true });
  renameSync(next, path);
  syncFolder(dirname(path));
}
