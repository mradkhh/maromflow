/**
 * A proposed split of a spec into tickets: its shape, checked strictly as a Worker or the owner
 * wrote it, and the text form that the owner edits.
 */
import { clean } from "../gate/clean.ts";

export interface SplitTicket {
  title: string;
  body: string;
  /** The tickets of the list that block this one, by their number in it, from 1. */
  blockedBy: number[];
}

export const MAX_TICKETS = 20;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 8000;
/** Room for the longest plan with its headings. */
export const MAX_PLAN_CHARS = MAX_TICKETS * (MAX_BODY_CHARS + MAX_TITLE_CHARS + 200);

/** The line that starts a ticket in the text form, so that no body may hold one. */
const HEADING = /^=== ticket (\d{1,4}) ===$/i;

/** A string that still says something once what nobody sees is out of it. */
function words(value: unknown, what: string, max: number): string {
  const text = typeof value === "string" && value.length <= max ? clean(value) : "";
  if (!text.trim()) throw new PlanProblem(`${what} must be a text of at most ${max} characters`);
  return text;
}

export class PlanProblem extends Error {}

/** Throws a `PlanProblem` that says what is wrong. */
export function checkSplit(value: unknown): SplitTicket[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TICKETS) {
    throw new PlanProblem(`split must be a list of 1 to ${MAX_TICKETS} tickets`);
  }
  const tickets = value.map((one, index): SplitTicket => {
    const at = `ticket ${index + 1}`;
    if (typeof one !== "object" || one === null || Array.isArray(one)) {
      throw new PlanProblem(`${at} must be an object`);
    }
    if (Object.keys(one).some((name) => !["title", "body", "blockedBy"].includes(name))) {
      throw new PlanProblem(`${at} may hold only title, body, blockedBy`);
    }
    const { title, body, blockedBy = [] } = one as Record<string, unknown>;
    const named = words(title, `${at}: its title`, MAX_TITLE_CHARS).trim();
    if (named.includes("\n")) throw new PlanProblem(`${at}: its title must be one line`);
    const described = words(body, `${at}: its body`, MAX_BODY_CHARS);
    if (described.split("\n").some((line) => HEADING.test(line))) {
      throw new PlanProblem(`${at}: its body cannot hold a line like "=== ticket 1 ==="`);
    }
    if (!Array.isArray(blockedBy) || blockedBy.length > MAX_TICKETS) {
      throw new PlanProblem(`${at}: blockedBy must be a list of ticket numbers`);
    }
    for (const other of blockedBy) {
      if (!Number.isInteger(other) || other < 1 || other > value.length) {
        throw new PlanProblem(`${at}: it is blocked by a ticket that is not in the list`);
      }
      if (other === index + 1) throw new PlanProblem(`${at}: it is blocked by itself`);
    }
    return { title: named, body: described, blockedBy: [...new Set<number>(blockedBy)] };
  });
  // Taken out one by one: what is left when none is free waits on itself.
  const done = new Set<number>();
  for (let more = true; more; ) {
    more = false;
    for (const [index, { blockedBy }] of tickets.entries()) {
      if (done.has(index + 1) || !blockedBy.every((other) => done.has(other))) continue;
      done.add(index + 1);
      more = true;
    }
  }
  if (done.size < tickets.length) {
    const left = tickets.map((_, index) => index + 1).filter((number) => !done.has(number));
    throw new PlanProblem(`tickets ${left.join(", ")} block each other in a circle`);
  }
  return tickets;
}

/** The plan as the owner reads and edits it. `parseSplit` gives the same plan back. */
export const splitText = (tickets: SplitTicket[]): string =>
  tickets
    .map(
      ({ title, body, blockedBy }, index) =>
        `=== ticket ${index + 1} ===\nTitle: ${title}\n` +
        `Blocked by: ${blockedBy.join(", ")}`.trimEnd() +
        `\n\n${body}`,
    )
    .join("\n\n");

/**
 * Reads the text form. A ticket's number is the one of its heading, so one that is taken out does
 * not move what the others say about the rest.
 */
export function parseSplit(text: string): SplitTicket[] {
  const lines = clean(text).split("\n");
  const blocks: { number: number; lines: string[] }[] = [];
  for (const line of lines) {
    const heading = line.match(HEADING)?.[1];
    if (heading !== undefined) blocks.push({ number: Number(heading), lines: [] });
    else if (blocks.length > 0) blocks.at(-1)?.lines.push(line);
    else if (line.trim()) throw new PlanProblem('the text must start with "=== ticket 1 ==="');
  }
  const numbers = blocks.map((block) => block.number);
  if (new Set(numbers).size < numbers.length) {
    throw new PlanProblem("two tickets have the same number");
  }
  return checkSplit(
    blocks.map(({ number, lines: [titled = "", blocked = "", ...body] }) => {
      const title = titled.match(/^Title:(.*)$/i)?.[1];
      const list = blocked.match(/^Blocked by:([\d\s,#]*)$/i)?.[1];
      if (title === undefined || list === undefined) {
        throw new PlanProblem(
          `ticket ${number} must start with a "Title:" line and a "Blocked by:" line`,
        );
      }
      const blockedBy = (list.match(/\d+/g) ?? []).map((one) => {
        const position = numbers.indexOf(Number(one)) + 1;
        if (position === 0) {
          throw new PlanProblem(`ticket ${number} is blocked by ticket ${one}, which is not there`);
        }
        return position;
      });
      return { title: title.trim(), body: clean(body.join("\n")), blockedBy };
    }),
  );
}
