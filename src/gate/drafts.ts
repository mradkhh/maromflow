/**
 * The draft files of a Gate's outbound texts, in the Job's worktree, where the owner can edit them.
 * Their folder ignores itself, so git never shows them and the owner's settings stay as they are.
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gitOk } from "../outbox/git.ts";
import { formatMarker } from "../outbox/marker.ts";
import { type TextGate, textStage } from "../router/state.ts";
import { readWorkerFile } from "../worker/worker-file.ts";
import { clean } from "./clean.ts";

const FOLDER = ".maromflow-drafts";
const IGNORE = "*\n";
/** The most GitHub takes in one comment. */
const MAX_COMMENT_CHARS = 65_536;
const MAX_DRAFT_BYTES = 4 * MAX_COMMENT_CHARS;

/** How long the n-th text may be, beside the marker the Outbox puts before it. */
export function room(issue: number, gate: TextGate, index: number): number {
  const marker = formatMarker({
    kind: "comment",
    job: String(issue),
    stage: textStage(gate, index),
    attempt: gate.attempt,
  });
  return MAX_COMMENT_CHARS - marker.length - "\n\n".length;
}

/** Whether `folder` is one this module made: no link, ignoring itself, nothing of it in git. */
async function ours(worktree: string, folder: string): Promise<boolean> {
  try {
    const ignore = join(folder, ".gitignore");
    if (!lstatSync(folder).isDirectory() || !lstatSync(ignore).isFile()) return false;
    if (readFileSync(ignore, "utf8") !== IGNORE) return false;
  } catch {
    return false;
  }
  return (await gitOk(["-C", worktree, "ls-files", "--", folder])) === "";
}

const DRAFT = /^(\.maromflow-drafts(?:-[0-9a-f]{8})?)\/(?:\.gitignore|[0-9a-f]{8}-\d+\.md)$/;

/** Whether the file at `path`, relative to the worktree, is a draft that maromflow wrote. */
export async function isDraft(worktree: string, path: string): Promise<boolean> {
  const folder = path.match(DRAFT)?.[1];
  return folder !== undefined && (await ours(worktree, join(worktree, folder)));
}

/** Writes one file per text and returns their paths. The repository may have a path of the name. */
export async function writeDrafts(
  worktree: string,
  id: string,
  texts: string[],
): Promise<string[]> {
  const short = id.slice(0, 8);
  let folder = "";
  for (const name of [FOLDER, `${FOLDER}-${short}`]) {
    folder = join(worktree, name);
    try {
      mkdirSync(folder, { mode: 0o700 });
      writeFileSync(join(folder, ".gitignore"), IGNORE, { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await ours(worktree, folder)) break;
    }
    folder = "";
  }
  if (!folder) throw new Error(`the worktree has no free name for ${FOLDER}`);
  return texts.map((text, index) => {
    const file = join(folder, `${short}-${index + 1}.md`);
    writeDraft(file, text);
    return file;
  });
}

/** Writes a draft anew. It fails when something is at its place. */
const writeDraft = (file: string, text: string) =>
  writeFileSync(file, `${text}\n`, { flag: "wx", mode: 0o600 });

/** Writes a draft that is gone, with its folder when that is gone too. */
export function restoreDraft(file: string, text: string): void {
  const folder = dirname(file);
  try {
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(join(folder, ".gitignore"), IGNORE, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  writeDraft(file, text);
}

export type Draft = { text: string } | { problem: string; missing?: true };

/** The draft as it would be sent, or why it cannot be. */
export function readDraft(file: string, max: number, maxBytes = MAX_DRAFT_BYTES): Draft {
  let raw: string | null;
  try {
    raw = readWorkerFile(file, maxBytes);
  } catch (error) {
    return { problem: `The draft cannot be read: ${(error as Error).message}` };
  }
  if (raw === null) return { problem: "The draft file is not there.", missing: true };
  const text = clean(raw);
  if (!text.trim()) return { problem: "The draft is empty." };
  // GitHub counts characters, not the two halves of one.
  if ([...text].length > max) return { problem: `The draft is over ${max} characters.` };
  return { text };
}

/**
 * Deletes the named drafts, and their folder when nothing else is in it: what the owner has put
 * there stays.
 */
export async function removeDrafts(files: string[]): Promise<void> {
  const folders = new Set(files.map((file) => dirname(file)));
  for (const folder of folders) {
    const worktree = dirname(folder);
    // A folder that is no longer as it was made is left alone.
    if (!(await ours(worktree, folder).catch(() => false))) continue;
    for (const file of files.filter((file) => dirname(file) === folder)) {
      // What is no file is not what was written there.
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) unlinkSync(file);
    }
    if (readdirSync(folder).every((name) => name === ".gitignore")) {
      rmSync(join(folder, ".gitignore"), { force: true });
      rmdirSync(folder);
    }
  }
}

/** Whether the draft still holds what `writeDrafts` put in it. */
export function unedited(file: string, text: string): boolean {
  try {
    return readWorkerFile(file, MAX_DRAFT_BYTES) === `${text}\n`;
  } catch {
    return false;
  }
}
