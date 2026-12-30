import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

/** What a Worker writes at the end of its Stage. */
export interface StageResult {
  status: "done" | "blocked";
  summary: string;
}

const MAX_RESULT_BYTES = 64 * 1024;
const MAX_SUMMARY_CHARS = 8000;

/**
 * Reads a file a Worker could have written: only a regular file of at most `maxBytes`, reached
 * through no link. `path` must be under a folder given by its real path. Returns null if there is
 * no such file.
 */
export function readWorkerFile(path: string, maxBytes: number): string | null {
  let fd: number;
  try {
    if (realpathSync(dirname(path)) !== dirname(path)) throw new Error("its folder is a link");
    // O_NONBLOCK so that a pipe cannot make the open wait.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error("it is a link");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("it is not a regular file");
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    let read = -1;
    while (read !== 0 && length < buffer.length) {
      read = readSync(fd, buffer, length, buffer.length - length, null);
      length += read;
    }
    if (length > maxBytes) throw new Error(`it is larger than ${maxBytes} bytes`);
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

export function readStageResult(path: string): { result: StageResult } | { problem: string } {
  try {
    const text = readWorkerFile(path, MAX_RESULT_BYTES);
    if (text === null) return { problem: "there is no file" };
    const value: unknown = JSON.parse(text);
    if (!isStageResult(value)) {
      return {
        problem:
          'it is not {"status": "done" | "blocked", "summary": "<text>"} with no other field',
      };
    }
    return { result: value };
  } catch (error) {
    // A parse error quotes the file, so it is replaced.
    return { problem: error instanceof SyntaxError ? "it is not JSON" : (error as Error).message };
  }
}

function isStageResult(value: unknown): value is StageResult {
  if (typeof value !== "object" || value === null) return false;
  const { status, summary, ...rest } = value as Record<string, unknown>;
  return (
    (status === "done" || status === "blocked") &&
    typeof summary === "string" &&
    summary.length > 0 &&
    summary.length <= MAX_SUMMARY_CHARS &&
    Object.keys(rest).length === 0
  );
}
