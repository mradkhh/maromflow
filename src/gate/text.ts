/**
 * What the Gate program prints. The title of the issue, a Worker's summary and the output of
 * commands are untrusted: they are shown without control sequences, and every line of theirs starts
 * with a mark that no line of the program's own has.
 */
import { stripVTControlCharacters } from "node:util";
import type { JobState } from "../router/state.ts";

/** Below the width of a phone, so that the terminal wraps no line by itself. */
const WIDTH = 40;
const MARK = "| ";

const STAGE_TITLES = {
  prepare: "Prepare",
  build: "Build",
  verify: "Verify",
  fix: "Fix",
  publish: "Publish",
} as const;

/** `text` without anything a terminal acts on. Of a long one the start or the end is kept. */
export function plain(text: string, max: number, keep: "start" | "end" = "start"): string {
  // Cut first: stripping takes time that grows with the square of some hostile input.
  const cut = keep === "start" ? text.slice(0, max) : text.slice(-max);
  const clean = stripVTControlCharacters(cut)
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replaceAll("\t", "  ")
    // Controls, and the invisible characters that turn text around.
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, "")
    .toWellFormed()
    .trim();
  if (text.length <= max) return clean;
  return keep === "start" ? `${clean} […]` : `[…] ${clean}`;
}

/** How many columns a character takes, never too few. */
const columns = (char: string) => ((char.codePointAt(0) as number) < 0x1100 ? 1 : 2);

/** Lines of at most `width` columns, each with `mark` before it. */
export function wrap(text: string, mark = "", width = WIDTH): string {
  const room = width - mark.length;
  const lines: string[] = [];
  for (const source of text.split("\n")) {
    let line = "";
    let used = 0;
    for (const char of source) {
      if (used + columns(char) > room) {
        const space = line.lastIndexOf(" ");
        const [full, rest] =
          space > room / 2 ? [line.slice(0, space), line.slice(space + 1)] : [line, ""];
        lines.push(full);
        line = rest;
        used = [...rest].reduce((sum, one) => sum + columns(one), 0);
      }
      line += char;
      used += columns(char);
    }
    lines.push(line);
  }
  return lines.map((line) => `${mark}${line}`.trimEnd()).join("\n");
}

const quoted = (text: string, max: number, keep?: "start" | "end") =>
  wrap(plain(text, max, keep) || "(nothing)", MARK);

export const ANSWERS = `Answers:
retry         try again
retry <note>  send back with a note
hold          pause, label comes off
stop          end the Job`;

export const HINT = "Type retry, retry <note>, hold or stop.";

export function gateText(job: JobState): string {
  const { gate, issue, branch } = job;
  if (!gate) return "";
  const parts = [
    `GATE: repeated failure\nJob #${issue}\n${quoted(gate.title, 200)}\nStage: ${STAGE_TITLES[gate.stage]}`,
    // Room for the longest summary of a Worker, whose question is often at its end.
    `Why it stopped:\n${quoted(gate.why, 10_000)}`,
    `Tried so far:\n${gate.tried.map((line) => quoted(line, 200)).join("\n") || `${MARK}nothing`}`,
  ];
  if (gate.error) {
    parts.push(
      `Last error, its end:\n${quoted(gate.error.text, 700, "end")}\n` +
        `Full output:\n${wrap(plain(gate.error.file, 1000), MARK)}`,
    );
  }
  if (gate.workflow) {
    const shown = gate.workflow.slice(0, 10).map((file) => quoted(file, 200));
    const more = gate.workflow.length - shown.length;
    const files = [...shown, ...(more > 0 ? [`and ${more} more`] : [])].join("\n");
    // The checkout, not the Job's worktree, whose files a Worker wrote.
    const where = gate.checkout
      ? `In the folder\n${wrap(plain(gate.checkout, 1000), MARK)}\nrun`
      : "Run";
    parts.push(
      [
        "CI workflow files were changed.",
        ...(files ? [files] : []),
        "",
        wrap("Either read them and push the branch yourself, then answer retry."),
        `${where}`,
        // One line, however long, so that it can be copied.
        `git push --no-verify origin ${plain(branch, 300)}`,
        wrap("(--no-verify: no git hook should run a Worker's files.)"),
        "",
        wrap(
          "Or answer retry <note> to send the work back. The changes to these files are then " +
            "taken out of the branch.",
        ),
      ].join("\n"),
    );
  }
  return `\n${[...parts, ANSWERS].join("\n\n")}\n`;
}

/** At most `max` bytes of UTF-8, with no half character, as base64. */
function encoded(text: string, max: number): string {
  let cut = plain(text, max).replaceAll("\n", " ");
  while (Buffer.byteLength(cut) > max) cut = [...cut].slice(0, -1).join("");
  return Buffer.from(cut).toString("base64");
}

export const terminalTitle = (issue: number, stage: keyof typeof STAGE_TITLES) =>
  `maromflow gate #${issue} ${STAGE_TITLES[stage]}`;

/** Empties the screen and its scrollback: the login shell may have printed a screenful. */
export const CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H";

export const titleSignal = (job: JobState) =>
  job.gate ? `\x1b]0;${terminalTitle(job.issue, job.gate.stage)}\x07` : "";

/**
 * The reports of the Program Status Protocol (OSC 7501) that have Orca alert its owner: `working`,
 * and then `blocked`, which the alert is for.
 */
export function statusSignals(job: JobState): [string, string] {
  const { gate, issue } = job;
  const report = (body: string) => `\x1b]7501;${body}:app=maromflow\x1b\\`;
  if (!gate) return ["", ""];
  const title = encoded(`#${issue} ${gate.title}`, 192);
  const msg = encoded(`${STAGE_TITLES[gate.stage]} stopped. Answer the Gate.`, 2048);
  return [report("state=working"), report(`state=blocked:kind=question:title=${title}:msg=${msg}`)];
}

export const BELL = "\x07";
export const CLEAR_SIGNAL = "\x1b]7501;state=clear\x1b\\";
