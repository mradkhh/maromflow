/** The shape of a Stage result, checked strictly: a Worker wrote it. */
import { clean } from "../gate/clean.ts";
import { checkSplit, PlanProblem, type SplitTicket } from "./split.ts";

/** A text a Worker asks to have written on an issue or pull request of the target repo. */
export interface OutboundText {
  target: number;
  text: string;
  reason: string;
  /** The id of the comment it answers. */
  replyTo?: number;
}

/** A decision that only a human can make. */
export interface Question {
  question: string;
  options: string[];
  /** The number of the option the Worker would take, from 1. */
  recommended: number;
  why: string;
}

/** One thing a Review wants changed. */
export interface Finding {
  problem: string;
  file?: string;
  line?: number;
}

/** What a fix Worker in Watch says to one item of its brief. */
export interface ItemAnswer {
  item: string;
  reply: string;
}

export interface StageResult {
  status: "done" | "blocked";
  summary: string;
  texts?: OutboundText[];
  /** Only with "blocked". */
  question?: Question;
  /** Only of a Review that is "done": none when nothing is open. */
  findings?: Finding[];
  /** Only of a split Worker that is "done". */
  split?: SplitTicket[];
  /** Only of a fix Worker in Watch that is "done". */
  answers?: ItemAnswer[];
}

/**
 * What a result must hold beside the usual: a Review its findings, a split Worker its split. A fix
 * Worker in Watch may answer the items it was given, by their ids.
 */
export type ResultKind = "findings" | "split" | { items: string[] };

const MAX_SUMMARY_CHARS = 8000;
const MAX_TEXTS = 10;
const MAX_TEXT_CHARS = 16_000;
const MAX_LINE_CHARS = 2000;
const MAX_QUESTION_CHARS = 4000;
const OPTIONS = { min: 2, max: 6 };
const MAX_FINDINGS = 20;
const MAX_REPLY_CHARS = 8000;
const MAX_PATH_CHARS = 500;

class Problem extends Error {}

function object(value: unknown, path: string, names: string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Problem(`${path} must be an object`);
  }
  if (Object.keys(value).some((name) => !names.includes(name))) {
    throw new Problem(`${path} may hold only ${names.join(", ")}`);
  }
  return value as Record<string, unknown>;
}

/** A string that still says something once what nobody sees is out of it. */
function words(value: unknown, path: string, max: number): string {
  const text = typeof value === "string" && value.length <= max ? clean(value) : "";
  if (!text.trim()) throw new Problem(`${path} must be a text of at most ${max} characters`);
  return text;
}

function number(value: unknown, path: string, max = Number.MAX_SAFE_INTEGER): number {
  if (Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max) {
    return value as number;
  }
  throw new Problem(`${path} must be a whole number from 1${max < 100 ? ` to ${max}` : ""}`);
}

function list(value: unknown, path: string, min: number, max: number): unknown[] {
  if (Array.isArray(value) && value.length >= min && value.length <= max) return value;
  throw new Problem(`${path} must be a list of ${min} to ${max}`);
}

function outbound(value: unknown, path: string): OutboundText {
  const found = object(value, path, ["target", "text", "reason", "replyTo"]);
  return {
    target: number(found.target, `${path}.target`),
    text: words(found.text, `${path}.text`, MAX_TEXT_CHARS),
    reason: words(found.reason, `${path}.reason`, MAX_LINE_CHARS),
    ...(found.replyTo !== undefined && { replyTo: number(found.replyTo, `${path}.replyTo`) }),
  };
}

function question(value: unknown): Question {
  const found = object(value, "question", ["question", "options", "recommended", "why"]);
  const options = list(found.options, "question.options", OPTIONS.min, OPTIONS.max).map(
    (option, index) => words(option, `question.options[${index}]`, MAX_LINE_CHARS),
  );
  return {
    question: words(found.question, "question.question", MAX_QUESTION_CHARS),
    options,
    recommended: number(found.recommended, "question.recommended", options.length),
    why: words(found.why, "question.why", MAX_LINE_CHARS),
  };
}

function finding(value: unknown, path: string): Finding {
  const found = object(value, path, ["problem", "file", "line"]);
  const file =
    found.file === undefined ? undefined : words(found.file, `${path}.file`, MAX_PATH_CHARS);
  if (file?.includes("\n")) throw new Problem(`${path}.file must be one line`);
  if (found.line !== undefined && file === undefined) {
    throw new Problem(`${path}.line goes only with "file"`);
  }
  return {
    problem: words(found.problem, `${path}.problem`, MAX_LINE_CHARS),
    ...(file !== undefined && { file }),
    ...(found.line !== undefined && { line: number(found.line, `${path}.line`) }),
  };
}

function answers(value: unknown, items: string[]): ItemAnswer[] {
  const taken = list(value, "answers", 0, items.length).map((one, index) => {
    const path = `answers[${index}]`;
    const found = object(one, path, ["item", "reply"]);
    const item = words(found.item, `${path}.item`, 10);
    if (!items.includes(item)) throw new Problem(`${path}.item is no item of the brief`);
    return { item, reply: words(found.reply, `${path}.reply`, MAX_REPLY_CHARS) };
  });
  if (new Set(taken.map(({ item }) => item)).size !== taken.length) {
    throw new Problem("answers holds an item twice");
  }
  return taken;
}

function parse(value: unknown, kind: ResultKind | undefined): StageResult {
  const names = ["status", "summary", "texts", "question", "findings", "split", "answers"];
  const found = object(value, "it", names);
  const { status, summary } = found;
  if (status !== "done" && status !== "blocked") {
    throw new Problem('status must be "done" or "blocked"');
  }
  if (typeof summary !== "string" || !summary || summary.length > MAX_SUMMARY_CHARS) {
    throw new Problem(`summary must be a text of at most ${MAX_SUMMARY_CHARS} characters`);
  }
  if (found.question !== undefined && status !== "blocked") {
    throw new Problem('a question goes only with "blocked"');
  }
  if (found.question !== undefined && found.texts !== undefined) {
    throw new Problem("it cannot hold both texts and a question");
  }
  const reviewed = kind === "findings" && status === "done";
  if (!reviewed && found.findings !== undefined) {
    throw new Problem('findings go only with a Review that is "done"');
  }
  const split = kind === "split" && status === "done";
  if (!split && found.split !== undefined) {
    throw new Problem('a split goes only with a split Worker that is "done"');
  }
  const answered = typeof kind === "object" && status === "done";
  if (!answered && found.answers !== undefined) {
    throw new Problem('answers go only with a Worker that was given items and is "done"');
  }
  // One Gate asks about the split; a second one for texts of the same Worker is not built.
  if (kind === "split" && found.texts !== undefined) {
    throw new Problem('a split Worker cannot hold "texts"');
  }
  return {
    status,
    summary,
    // Required of a Review, so that one that forgot them does not pass for a clean one.
    ...(reviewed && {
      findings: list(found.findings, "findings", 0, MAX_FINDINGS).map((one, index) =>
        finding(one, `findings[${index}]`),
      ),
    }),
    ...(found.texts !== undefined && {
      texts: list(found.texts, "texts", 1, MAX_TEXTS).map((text, index) =>
        outbound(text, `texts[${index}]`),
      ),
    }),
    ...(found.question !== undefined && { question: question(found.question) }),
    ...(split && { split: checkSplit(found.split) }),
    ...(answered && found.answers !== undefined && { answers: answers(found.answers, kind.items) }),
  };
}

export function parseStageResult(
  value: unknown,
  kind?: ResultKind,
): { result: StageResult } | { problem: string } {
  try {
    return { result: parse(value, kind) };
  } catch (error) {
    if (error instanceof Problem || error instanceof PlanProblem) return { problem: error.message };
    throw error;
  }
}
