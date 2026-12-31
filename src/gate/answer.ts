/**
 * The answer to a Gate: what a typed line means, and the one file that carries the answer from the
 * Gate program to the Router.
 */
import { linkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobDir } from "../router/state.ts";
import { readWorkerFile } from "../worker/worker-file.ts";

export type Answer = { answer: "retry"; note?: string } | { answer: "hold" } | { answer: "stop" };

export const MAX_NOTE_CHARS = 16_000;
/** Room for the longest note, with every character escaped. */
const MAX_ANSWER_BYTES = 128 * 1024;

const WORDS = new Map<string, Answer["answer"]>([
  ["retry", "retry"],
  ["r", "retry"],
  ["hold", "hold"],
  ["h", "hold"],
  ["stop", "stop"],
  ["s", "stop"],
]);

/** What a typed line means; undefined when it is no answer. */
export function parseAnswer(line: string): Answer | undefined {
  // A phone puts capitals, spaces and full stops of its own.
  const [, word = "", rest = ""] = line.trim().match(/^([a-z]+)(?:[\s:,.!]+(.*))?$/is) ?? [];
  const answer = WORDS.get(word.toLowerCase());
  const note = rest.trim().replaceAll("\0", "");
  if (answer === "retry") return note ? { answer, note } : { answer };
  return answer === undefined || note ? undefined : { answer };
}

const answerFile = (configDir: string, issue: number) =>
  join(jobDir(configDir, issue), "gate-answer.json");

/**
 * The answer for the Gate `id`, when there is a sound one. Anything else at its place, such as a
 * link, a too large file or an answer for another Gate, counts as none.
 */
export function readAnswer(configDir: string, issue: number, id: string): Answer | undefined {
  try {
    const dir = realpathSync(jobDir(configDir, issue));
    const text = readWorkerFile(join(dir, "gate-answer.json"), MAX_ANSWER_BYTES);
    if (text === null) return undefined;
    const { gate, answer, note, ...rest } = JSON.parse(text) as Record<string, unknown>;
    if (gate !== id || Object.keys(rest).length > 0) return undefined;
    if (note !== undefined) {
      const sound = typeof note === "string" && note !== "" && note.length <= MAX_NOTE_CHARS;
      return answer === "retry" && sound ? { answer, note } : undefined;
    }
    return answer === "retry" || answer === "hold" || answer === "stop" ? { answer } : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the answer, unless the Gate has one: the first sound answer wins. */
export function writeAnswer(configDir: string, issue: number, id: string, answer: Answer): boolean {
  if (readAnswer(configDir, issue, id)) return false;
  const file = answerFile(configDir, issue);
  const next = `${file}.${process.pid}`;
  // What is there is no answer for this Gate. A link is removed, not followed.
  rmSync(file, { recursive: true, force: true });
  rmSync(next, { recursive: true, force: true });
  writeFileSync(next, JSON.stringify({ gate: id, ...answer }), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  try {
    // Unlike a rename, this never replaces an answer that came in between.
    linkSync(next, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(next, { force: true });
  }
}

export const removeAnswer = (configDir: string, issue: number) =>
  rmSync(answerFile(configDir, issue), { recursive: true, force: true });
