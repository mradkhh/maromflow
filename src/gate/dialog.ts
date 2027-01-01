/** What each kind of Gate shows, and what it takes a typed line to mean, beside "hold" and "stop". */
import { relative } from "node:path";
import { jobTotal } from "../router/ledger.ts";
import type {
  Decision,
  FailureGate,
  Gate,
  JobState,
  QuestionGate,
  SplitGate,
  TextGate,
} from "../router/state.ts";
import {
  MAX_PLAN_CHARS,
  PlanProblem,
  parseSplit,
  type SplitTicket,
  splitText,
} from "../worker/split.ts";
import {
  type Answer,
  MAX_NOTE_CHARS,
  parseAnswer,
  readDecisions,
  saveDecisions,
  splitLine,
} from "./answer.ts";
import { clean } from "./clean.ts";
import { type Draft, readDraft, restoreDraft, room } from "./drafts.ts";
import {
  closing,
  exact,
  FAILURE_HINT,
  failureText,
  NO_NOTE_HINT,
  ownWords,
  QUESTION_HINT,
  questionText,
  SPLIT_HINT,
  splitScreen,
  TEXT_HINT,
  textItem,
  wrap,
} from "./text.ts";

/** What a line leads to: something to say, and the Gate's answer once it has one. */
export interface Turn {
  say?: string;
  answer?: Answer;
  /** A text has just appeared: what is typed right now was not typed about it. */
  settle?: true;
}

export interface Dialog {
  /** What is shown first; an answer here means nothing is left to ask. */
  open(): Turn;
  take(line: string): Turn;
}

function failure(configDir: string, job: JobState, gate: FailureGate): Dialog {
  return {
    open: () => ({ say: failureText(job, gate, jobTotal(configDir, job.issue)) }),
    take(line) {
      const answer = parseAnswer(line);
      if (answer?.answer !== "retry") return { say: wrap(FAILURE_HINT) };
      if (gate.noNote && answer.note !== undefined) return { say: wrap(NO_NOTE_HINT) };
      if ((answer.note?.length ?? 0) > MAX_NOTE_CHARS) {
        return { say: wrap(`The note is over ${MAX_NOTE_CHARS} characters. Shorten it.`) };
      }
      return { answer };
    },
  };
}

/** Answer words of the other kinds: alone, one is more likely a slip than an answer. */
const OTHER_WORDS = /^(retry|r|approve|a|edit|e|redo|drop|d|yes|y|no|n)$/;

/** Another way to name an option, which is more likely a pick than an answer to post. */
const PICK = /^(variant|opt|choice|number|nr|no|#)[\s.:#]*\d+[.)!]?$/i;

function question(gate: QuestionGate): Dialog {
  const count = gate.question.options.length;
  /** An answer in the owner's own words that waits for its yes. */
  let words: string | undefined;
  return {
    open: () => ({ say: questionText(gate) }),
    take(line) {
      const typed = line.trim();
      if (words !== undefined) {
        const text = words;
        words = undefined;
        if (/^y(es)?[.!]?$/i.test(typed)) return { answer: { answer: "free", text } };
        return { say: wrap(`Not sent. ${QUESTION_HINT}`) };
      }
      const number = typed.match(/^(?:option\s*)?(\d+)[.)!]?$/i)?.[1];
      if (number !== undefined) {
        const option = Number(number);
        if (option >= 1 && option <= count) return { answer: { answer: "option", option } };
        return { say: wrap(`There is no option ${number}. ${QUESTION_HINT}`) };
      }
      if (PICK.test(typed))
        return { say: wrap("To take an option, type its number: 1, or option 1.") };
      const [word, rest] = splitLine(line);
      const text = clean(line).trim();
      if (!text || (!rest && OTHER_WORDS.test(word))) return { say: wrap(QUESTION_HINT) };
      if (text.length > MAX_NOTE_CHARS) {
        return { say: wrap(`Your answer is over ${MAX_NOTE_CHARS} characters. Shorten it.`) };
      }
      words = text;
      return { say: ownWords(text) };
    },
  };
}

function texts(configDir: string, job: JobState, gate: TextGate): Dialog {
  const decisions = readDecisions(configDir, job.issue, gate);
  let index = 0;
  /** The text that is on the screen: only this one can be approved. */
  let shown: string | undefined;

  const read = (): Draft => {
    const item = gate.texts[index];
    if (!item) return { problem: "" };
    return readDraft(item.file, room(job.issue, gate, index));
  };

  /** Shows the first text that has no decision, or ends the Gate. */
  function next(said?: string): Turn {
    index = decisions.indexOf(undefined);
    const item = gate.texts[index];
    if (!item) return { ...(said && { say: said }), answer: { answer: "texts" } };
    const draft = read();
    shown = "text" in draft ? draft.text : undefined;
    const screen = textItem(item, index, gate.texts.length, draft);
    return { say: `${said ? `${said}\n` : ""}${screen}`, settle: true };
  }

  function decide(decision: Decision, said: string): Turn {
    decisions[index] = decision;
    saveDecisions(configDir, job.issue, gate, decisions);
    return next(wrap(`Text ${index + 1}: ${said}.`));
  }

  return {
    open: () => next(),
    take(line) {
      const [word, rest] = splitLine(line);
      const item = gate.texts[index];
      if (!item) return next();
      if (word === "redo") {
        if (!rest) return { say: wrap("Say why: redo <why>.") };
        if (rest.length > MAX_NOTE_CHARS) {
          return { say: wrap(`The reason is over ${MAX_NOTE_CHARS} characters. Shorten it.`) };
        }
        const draft = shown ?? item.text;
        return decide({ answer: "redo", reason: rest, draft }, "to be written anew");
      }
      if (rest) return { say: wrap(TEXT_HINT) };
      if (word === "drop" || word === "d") return decide({ answer: "drop" }, "dropped");
      if (word === "edit" || word === "e") {
        const draft = read();
        if ("problem" in draft && draft.missing) {
          try {
            restoreDraft(item.file, shown ?? item.text);
          } catch {
            return { say: wrap(draft.problem) };
          }
        }
        const path = relative(gate.worktree ?? "", item.file);
        return {
          say:
            `${wrap("Edit this file in the worktree, save it, then answer approve:")}\n` +
            // One line, so that it can be copied.
            path,
        };
      }
      if (word !== "approve" && word !== "a") return { say: wrap(TEXT_HINT) };
      if (!item.to) return { say: wrap("This text cannot be sent. Type drop or redo <why>.") };
      const draft = read();
      if ("problem" in draft) return { say: wrap(draft.problem) };
      if (draft.text !== shown) {
        shown = draft.text;
        const now = `The draft changed. This is the text now:`;
        const end = closing(item, index, shown);
        const say = `${wrap(now)}\n${exact(shown)}\n${end}\n${wrap("Answer approve to send it.")}`;
        return { say, settle: true };
      }
      return decide({ answer: "approve", text: shown }, "approved");
    },
  };
}

type Plan = { tickets: SplitTicket[] } | { problem: string; missing?: true };

function split(gate: SplitGate): Dialog {
  /** The plan that is on the screen, in its text form: only this one can be approved. */
  let shown: string | undefined;

  const read = (): Plan => {
    const draft = readDraft(gate.file, MAX_PLAN_CHARS, 4 * MAX_PLAN_CHARS);
    if ("problem" in draft) return draft;
    try {
      return { tickets: parseSplit(draft.text) };
    } catch (error) {
      if (error instanceof PlanProblem) return { problem: error.message };
      throw error;
    }
  };

  const show = (plan: Plan, said?: string): Turn => {
    shown = "tickets" in plan ? splitText(plan.tickets) : undefined;
    const screen = splitScreen(gate, plan);
    return { say: `${said ? `${said}\n` : ""}${screen}`, settle: true };
  };

  return {
    open: () => show(read()),
    take(line) {
      const [word, rest] = splitLine(line);
      if (word === "redo") {
        if (!rest) return { say: wrap("Say why: redo <why>.") };
        if (rest.length > MAX_NOTE_CHARS) {
          return { say: wrap(`The reason is over ${MAX_NOTE_CHARS} characters. Shorten it.`) };
        }
        const plan = read();
        if ("problem" in plan) {
          const why =
            `Not sent: the draft cannot be used. ${plan.problem} ` +
            "Fix the file, or delete it and answer edit, then redo.";
          return { say: wrap(why) };
        }
        return { answer: { answer: "redo", reason: rest, draft: splitText(plan.tickets) } };
      }
      if (rest) return { say: wrap(SPLIT_HINT) };
      if (word === "edit" || word === "e") {
        const plan = read();
        if ("problem" in plan && plan.missing) {
          try {
            restoreDraft(gate.file, shown ?? splitText(gate.tickets));
          } catch {
            return { say: wrap(plan.problem) };
          }
        }
        const path = relative(gate.worktree ?? "", gate.file);
        return {
          say:
            `${wrap("Edit this file in the worktree, save it, then answer approve:")}\n` +
            // One line, so that it can be copied.
            path,
        };
      }
      if (word !== "approve" && word !== "a") return { say: wrap(SPLIT_HINT) };
      const plan = read();
      if ("problem" in plan) return show(plan);
      if (splitText(plan.tickets) !== shown) {
        return show(plan, wrap("The draft changed. This is the plan now:"));
      }
      return { answer: { answer: "split", tickets: plan.tickets } };
    },
  };
}

export function dialogOf(configDir: string, job: JobState, gate: Gate): Dialog {
  if (gate.kind === "outbound-text") return texts(configDir, job, gate);
  if (gate.kind === "ticket-split") return split(gate);
  return gate.kind === "business-question" ? question(gate) : failure(configDir, job, gate);
}
