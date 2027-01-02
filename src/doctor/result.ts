/** What a check says, and how it is printed: narrow, for a phone. */
import { plain, wrap } from "../gate/text.ts";

/** `unknown`: it could not be checked, which never says that something is wrong. */
export type State = "ok" | "problem" | "unknown" | "warning";

export interface Result {
  state: State;
  line: string;
  /** What to do about it. */
  fix?: string;
  /** A command or a page that belongs to the fix. Printed whole, so that it can be copied. */
  run?: string;
}

const MARKS: Record<State, string> = { ok: "ok", problem: "FAIL", unknown: "?", warning: "warn" };

export const ok = (line: string): Result => ({ state: "ok", line });
export const problem = (line: string, fix: string, run?: string): Result => ({
  state: "problem",
  line,
  fix,
  ...(run !== undefined && { run }),
});
export const warning = (line: string, fix?: string, run?: string): Result => ({
  state: "warning",
  line,
  ...(fix !== undefined && { fix }),
  ...(run !== undefined && { run }),
});
export const unknown = (line: string): Result => ({ state: "unknown", line });
/** Of a check that needs what another has found wrong. */
export const needs = (what: string, other: string): Result =>
  unknown(`${what}: not checked, as it needs ${other}.`);

/** Whether the Router may not start a Stage with this. */
export const blocks = ({ state }: Result) => state === "problem" || state === "unknown";

/** A token that got where it does not belong, such as into a path of the Policy, is not shown. */
const hidden = (text: string) => text.replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "sk-ant-…");

const indent = (text: string, first: string) => {
  const rest = " ".repeat(5);
  return wrap(hidden(plain(text, 600)), rest)
    .split("\n")
    .map((line, index) => (index === 0 ? `${first.padEnd(5)}${line.slice(5)}` : line))
    .join("\n");
};

export function show({ state, line, fix, run }: Result): string {
  return [
    indent(line, MARKS[state]),
    ...(fix === undefined ? [] : [indent(fix, "")]),
    // Each on one line, whatever its length.
    ...(run === undefined ? [] : run.split("\n").map((one) => `     ${hidden(plain(one, 2000))}`)),
  ].join("\n");
}
