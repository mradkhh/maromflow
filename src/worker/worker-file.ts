import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { MAX_PLAN_CHARS } from "./split.ts";
import { parseStageResult, type ResultKind, type StageResult } from "./stage-result.ts";

export type { StageResult } from "./stage-result.ts";

/** Room for the most texts of the greatest length. */
const MAX_RESULT_BYTES = 256 * 1024;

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
    // In pieces, so that a small file does not take a buffer of the greatest size.
    const pieces: Buffer[] = [];
    let length = 0;
    while (length <= maxBytes) {
      const piece = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - length));
      const read = readSync(fd, piece, 0, piece.length, null);
      if (read === 0) break;
      pieces.push(piece.subarray(0, read));
      length += read;
    }
    if (length > maxBytes) throw new Error(`it is larger than ${maxBytes} bytes`);
    return Buffer.concat(pieces).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** `kind`: what the result must hold beside the usual. */
export function readStageResult(
  path: string,
  kind?: ResultKind,
): { result: StageResult } | { problem: string } {
  try {
    // A character of a plan can take six bytes, when it is written as an escape.
    const plan = kind === "split" ? 6 * MAX_PLAN_CHARS : 0;
    const text = readWorkerFile(path, MAX_RESULT_BYTES + plan);
    if (text === null) return { problem: "there is no file" };
    return parseStageResult(JSON.parse(text), kind);
  } catch (error) {
    // A parse error quotes the file, so it is replaced.
    return { problem: error instanceof SyntaxError ? "it is not JSON" : (error as Error).message };
  }
}
