/**
 * The answer to a Gate: what a typed line means, the one file that carries the answer from the Gate
 * program to the Router, and the file that holds what was said about each text so far.
 */
import { linkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncFolder } from "../durable.ts";
import { type Decision, type Gate, jobDir, type TextGate } from "../router/state.ts";
import { checkSplit, MAX_PLAN_CHARS, type SplitTicket } from "../worker/split.ts";
import { readWorkerFile } from "../worker/worker-file.ts";

export type Answer =
  | { answer: "retry"; note?: string }
  | { answer: "hold" }
  | { answer: "stop" }
  /** Every text has its decision. */
  | { answer: "texts" }
  /** The ticket split as approved. */
  | { answer: "split"; tickets: SplitTicket[] }
  /** The ticket split is to be proposed anew. */
  | { answer: "redo"; reason: string; draft: string }
  | { answer: "option"; option: number }
  | { answer: "free"; text: string };

export const MAX_NOTE_CHARS = 16_000;
/** Room for the longest note, with every character escaped. */
const MAX_ANSWER_BYTES = 128 * 1024;
/** Room for the longest split, with every character escaped. */
const MAX_SPLIT_BYTES = 8 * MAX_PLAN_CHARS;
/** Room for every text of a Gate at its greatest length, twice and escaped. */
const MAX_DECISIONS_BYTES = 16 * 1024 * 1024;

const WORDS = new Map<string, "retry" | "hold" | "stop">([
  ["retry", "retry"],
  ["r", "retry"],
  ["hold", "hold"],
  ["h", "hold"],
  ["stop", "stop"],
  ["s", "stop"],
]);

/** The word a line starts with, in small letters, and what follows it. */
export function splitLine(line: string): [word: string, rest: string] {
  // A phone puts capitals, spaces and full stops of its own.
  const [, word = "", rest = ""] = line.trim().match(/^([a-z]+)(?:[\s:,.!]+(.*))?$/is) ?? [];
  return [word.toLowerCase(), rest.trim().replaceAll("\0", "")];
}

/** What a typed line means among "retry", "hold" and "stop"; undefined when it is none. */
export function parseAnswer(line: string) {
  const [word, note] = splitLine(line);
  const answer = WORDS.get(word);
  if (answer === "retry") return note ? { answer, note } : { answer };
  return answer === undefined || note ? undefined : { answer };
}

const answerFile = (configDir: string, issue: number) =>
  join(jobDir(configDir, issue), "gate-answer.json");
const decisionsFile = (configDir: string, issue: number) =>
  join(jobDir(configDir, issue), "gate-texts.json");

/** A file of the Job's folder; a link or a file that is too large is refused. */
function readOwn(configDir: string, issue: number, name: string, max: number) {
  const text = readWorkerFile(join(realpathSync(jobDir(configDir, issue)), name), max);
  return text === null ? undefined : (JSON.parse(text) as Record<string, unknown>);
}

const isText = (value: unknown, max = Number.POSITIVE_INFINITY): value is string =>
  typeof value === "string" && value !== "" && value.length <= max;

function isDecision(value: unknown): value is Decision {
  if (typeof value !== "object" || value === null) return false;
  const { answer, text, reason, draft } = value as Record<string, unknown>;
  if (answer === "drop") return true;
  if (answer === "approve") return isText(text);
  return answer === "redo" && isText(reason, MAX_NOTE_CHARS) && isText(draft);
}

/** What the owner said about each text of the Gate, as far as he has. */
export function readDecisions(
  configDir: string,
  issue: number,
  gate: TextGate,
): (Decision | undefined)[] {
  let typed: unknown[] = [];
  try {
    const found = readOwn(configDir, issue, "gate-texts.json", MAX_DECISIONS_BYTES);
    if (found?.gate === gate.id && Array.isArray(found.decisions)) typed = found.decisions;
  } catch {}
  return gate.texts.map(({ decision }, index) => {
    const value = decision ?? typed[index];
    return isDecision(value) ? value : undefined;
  });
}

/** Kept at once, so that a text is not asked about again. */
export function saveDecisions(
  configDir: string,
  issue: number,
  gate: TextGate,
  decisions: (Decision | undefined)[],
): void {
  const file = decisionsFile(configDir, issue);
  const next = `${file}.${process.pid}`;
  rmSync(next, { recursive: true, force: true });
  writeFileSync(next, JSON.stringify({ gate: gate.id, decisions }), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  renameSync(next, file);
  syncFolder(jobDir(configDir, issue));
}

/**
 * The answer for the Gate, when there is a sound one. Anything else at its place, such as a link, a
 * too large file, an answer for another Gate or one that its kind does not take, counts as none.
 */
export function readAnswer(configDir: string, issue: number, gate: Gate): Answer | undefined {
  try {
    const max = gate.kind === "ticket-split" ? MAX_SPLIT_BYTES : MAX_ANSWER_BYTES;
    const found = readOwn(configDir, issue, "gate-answer.json", max);
    if (!found) return undefined;
    const { gate: id, answer, ...rest } = found;
    if (id !== gate.id) return undefined;
    const only = (name?: string) => Object.keys(rest).every((key) => key === name);
    if (answer === "hold" || answer === "stop") return only() ? { answer } : undefined;
    if (gate.kind === "repeated-failure") {
      if (answer !== "retry" || !only("note")) return undefined;
      if (rest.note === undefined) return { answer };
      return isText(rest.note, MAX_NOTE_CHARS) ? { answer, note: rest.note } : undefined;
    }
    if (gate.kind === "outbound-text") {
      if (answer !== "texts" || !only()) return undefined;
      return readDecisions(configDir, issue, gate).includes(undefined) ? undefined : { answer };
    }
    if (gate.kind === "ticket-split") {
      const { tickets, reason, draft } = rest;
      if (answer === "split" && only("tickets")) return { answer, tickets: checkSplit(tickets) };
      const sound = Object.keys(rest).every((key) => key === "reason" || key === "draft");
      return answer === "redo" && sound && isText(reason, MAX_NOTE_CHARS) && isText(draft)
        ? { answer, reason, draft }
        : undefined;
    }
    const { option, text } = rest;
    if (answer === "option" && only("option")) {
      const sound = Number.isInteger(option) && gate.question.options[(option as number) - 1];
      return sound ? { answer, option: option as number } : undefined;
    }
    return answer === "free" && only("text") && isText(text, MAX_NOTE_CHARS)
      ? { answer, text }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the answer, unless the Gate has one: the first sound answer wins. */
export function writeAnswer(configDir: string, issue: number, gate: Gate, answer: Answer): boolean {
  if (readAnswer(configDir, issue, gate)) return false;
  const file = answerFile(configDir, issue);
  const next = `${file}.${process.pid}`;
  // What is there is no answer for this Gate. A link is removed, not followed.
  rmSync(file, { recursive: true, force: true });
  rmSync(next, { recursive: true, force: true });
  writeFileSync(next, JSON.stringify({ gate: gate.id, ...answer }), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  try {
    // Unlike a rename, this never replaces an answer that came in between.
    linkSync(next, file);
    syncFolder(jobDir(configDir, issue));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(next, { force: true });
  }
}

export function removeAnswer(configDir: string, issue: number): void {
  rmSync(answerFile(configDir, issue), { recursive: true, force: true });
  rmSync(decisionsFile(configDir, issue), { recursive: true, force: true });
}
