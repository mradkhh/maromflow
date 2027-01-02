/**
 * What the Gate program prints. The title of the issue, a Worker's words, comments on GitHub and
 * the output of commands are untrusted: they are shown without control sequences, and every line of
 * theirs starts with a mark that no line of the program's own has.
 */
import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Total } from "../router/ledger.ts";
import type {
  FailureGate,
  Gate,
  GateText,
  JobState,
  QuestionGate,
  SplitGate,
  StageName,
} from "../router/state.ts";
import type { WatchState } from "../router/watch-state.ts";
import { type SplitTicket, splitText } from "../worker/split.ts";

/** Below the width of a phone, so that the terminal wraps no line by itself. */
const WIDTH = 40;
const MARK = "| ";

export const STAGE_TITLES = {
  prepare: "Prepare",
  split: "Split",
  build: "Build",
  verify: "Verify",
  review: "Review",
  fix: "Fix",
  publish: "Publish",
  watch: "Watch",
} as const;

const KINDS = {
  "repeated-failure": { name: "repeated failure", push: "stopped" },
  "outbound-text": { name: "outbound text", push: "has text to send" },
  "business-question": { name: "business question", push: "asks a question" },
  "ticket-split": { name: "ticket split", push: "proposes tickets" },
} as const;

export const kindName = (gate: Gate) => KINDS[gate.kind].name;

/** `text` with nothing left that a terminal acts on; only its line breaks stay. */
export const inert = (text: string) =>
  stripVTControlCharacters(text)
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replaceAll("\t", "  ")
    // Controls, and the invisible characters that turn text around.
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, "")
    .toWellFormed();

/** `text` without anything a terminal acts on. Of a long one the start or the end is kept. */
export function plain(text: string, max: number, keep: "start" | "end" = "start"): string {
  // Cut first: stripping takes time that grows with the square of some hostile input.
  const cut = keep === "start" ? text.slice(0, max) : text.slice(-max);
  const clean = inert(cut).trim();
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

export function header(job: JobState, gate: Gate): string {
  return (
    `\nGATE: ${kindName(gate)}\nJob #${job.issue}\n${quoted(gate.title, 200)}\n` +
    `Stage: ${STAGE_TITLES[gate.stage]}\n` +
    (gate.ticket ? `Ticket #${gate.ticket.number}\n${quoted(gate.ticket.title, 200)}\n` : "")
  );
}

export const FAILURE_ANSWERS = `Answers:
retry         try again
retry <note>  send back with a note
hold          pause, label comes off
stop          end the Job`;

export const FAILURE_HINT = "Type retry, retry <note>, hold or stop.";

const NO_NOTE_ANSWERS = FAILURE_ANSWERS.replace(/\nretry <note>.*/, "");

export const NO_NOTE_HINT = "A note is not used here. Type retry, hold or stop.";

export function failureText(job: JobState, gate: FailureGate, total: Total): string {
  const { branch } = job;
  const parts = [
    // Room for the longest summary of a Worker, whose question is often at its end.
    `Why it stopped:\n${quoted(gate.why, 10_000)}`,
    `Tried so far:\n${gate.tried.map((line) => quoted(line, 200)).join("\n") || `${MARK}nothing`}`,
  ];
  if (gate.error) {
    parts.push(
      (gate.error.fromStart
        ? `Findings, the first ones:\n${quoted(gate.error.text, 700)}\n`
        : `Last error, its end:\n${quoted(gate.error.text, 700, "end")}\n`) +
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
          gate.noNote
            ? "Or drop those commits in the Job's worktree, then answer retry."
            : "Or answer retry <note> to send the work back. The changes to these files are then " +
                "taken out of the branch.",
        ),
      ].join("\n"),
    );
  }
  parts.push(jobTotalText(total));
  const answers = gate.noNote ? NO_NOTE_ANSWERS : FAILURE_ANSWERS;
  return `\n${[...parts, answers].join("\n\n")}\n`;
}

export const TEXT_ANSWERS = `Answers:
approve (a)   send it as shown
edit (e)      change it first
redo <why>    have it written anew
drop (d)      send nothing
hold (h)      pause the Job
stop (s)      end the Job`;

export const TEXT_HINT = "Type approve, edit, redo <why>, drop, hold or stop.";

/** A text to be sent is shown whole, as it is: `clean` has taken out what would not show. */
export const exact = (text: string) => wrap(text, MARK);

/** The line after a text: that it ends here, how long it is, and where it goes. */
export function closing({ target, to }: GateText, index: number, text: string): string {
  const shut = [to?.closed && "closed", to?.locked && "locked"].filter(Boolean).join(" and ");
  return wrap(
    `End of text ${index + 1}: ${[...text].length} characters, to #${target}.` +
      (shut ? ` It is ${shut}.` : ""),
  );
}

/** One text of a Gate. `draft` is the text as it is now, or why there is none. */
export function textItem(
  item: GateText,
  index: number,
  count: number,
  draft: { text: string } | { problem: string },
): string {
  const to = item.to
    ? `On ${item.to.kind} #${item.target}:\n${quoted(item.to.title, 200)}`
    : `On #${item.target}`;
  const parts = [
    `Text ${index + 1} of ${count}\n${to}`,
    `Why:\n${quoted(item.reason, 2000)}`,
    ...(item.answers
      ? [
          `It answers comment ${item.replyTo}\nof:\n${quoted(item.answers.author, 100)}\n` +
            `which says:\n${quoted(item.answers.body, 4000)}`,
        ]
      : []),
    ...(item.item?.kind === "thread" ? [wrap("Approving also resolves the thread.")] : []),
    ...(item.item && item.item.kind !== "thread" && item.item.url
      ? [wrap(`Sent with a first line that links what it answers: ${plain(item.item.url, 500)}`)]
      : []),
    ...(item.problem ? [wrap(`NOTE: ${item.problem}`)] : []),
    "text" in draft
      ? `The text to send:\n${exact(draft.text)}\n${closing(item, index, draft.text)}`
      : wrap(draft.problem),
  ];
  return `\n${[...parts, TEXT_ANSWERS].join("\n\n")}`;
}

export const SPLIT_ANSWERS = `Answers:
approve (a)   create them as shown
edit (e)      change them first
redo <why>    have them proposed anew
hold (h)      pause the Job
stop (s)      end the Job`;

export const SPLIT_HINT = "Type approve, edit, redo <why>, hold or stop.";

/**
 * The titles first, as a long plan may be cut by the scrollback; then the whole plan, exactly as it
 * would be created; or why the draft cannot be used.
 */
export function splitScreen(
  { file, worktree }: SplitGate,
  draft: { tickets: SplitTicket[] } | { problem: string },
): string {
  // One line, so that it can be copied.
  const where = `The full plan is in the file\n${plain(relative(worktree ?? "", file), 1000)}`;
  if (!("tickets" in draft)) {
    const why = wrap(`The draft cannot be used: ${draft.problem}\nFix the file.`);
    return `\n${why}\n${where}\n\n${SPLIT_ANSWERS}`;
  }
  const { tickets } = draft;
  const count = tickets.length === 1 ? "1 ticket" : `${tickets.length} tickets`;
  const titles = tickets.map(({ title }, index) => exact(`${index + 1}. ${title}`)).join("\n");
  const end = wrap(
    `End of the plan: ${count}, as sub-issues of this one. ` +
      "They will be public, and @names in them will notify.",
  );
  return (
    `\n${count}:\n${titles}\n${where}\n\n` +
    `The tickets to create:\n${exact(splitText(tickets))}\n${end}\n\n${SPLIT_ANSWERS}`
  );
}

/** An answer in the owner's own words, before it goes out. */
export const ownWords = (text: string) => {
  const ask = wrap("It will be public on the issue. Type yes to send it.");
  return `\nYour answer:\n${exact(text)}\n${ask}`;
};

export const QUESTION_HINT = "Type an option's number, your own answer, hold or stop.";

export function questionText({ question }: QuestionGate): string {
  const options = question.options.map((option, index) => `Option ${index + 1}:\n${exact(option)}`);
  return `\n${[
    `The question:\n${exact(question.question)}`,
    ...options,
    `The Worker recommends option ${question.recommended}:\n${exact(question.why)}`,
    wrap("Your answer and the question will be public on the issue."),
    `Answers:
<number>      take that option
<your words>  answer in your own
hold (h)      pause the Job
stop (s)      end the Job`,
  ].join("\n\n")}\n`;
}

/** At most `max` bytes of UTF-8, with no half character, as base64. */
function encoded(text: string, max: number): string {
  let cut = plain(text, max).replaceAll("\n", " ");
  while (Buffer.byteLength(cut) > max) cut = [...cut].slice(0, -1).join("");
  return Buffer.from(cut).toString("base64");
}

export const terminalTitle = (issue: number, stage: StageName) =>
  `maromflow gate #${issue} ${STAGE_TITLES[stage]}`;

/** Empties the screen and its scrollback: the login shell may have printed a screenful. */
export const CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H";

export const titleSignal = (job: JobState, gate: Gate) =>
  `\x1b]0;${terminalTitle(job.issue, gate.stage)}\x07`;

/**
 * The reports of the Program Status Protocol (OSC 7501) that have Orca alert its owner: `working`,
 * and then `blocked`, which the alert is for.
 */
export function statusSignals(job: JobState, gate: Gate): [string, string] {
  return signals(
    `#${job.issue} ${gate.title}`,
    `${STAGE_TITLES[gate.stage]} ${KINDS[gate.kind].push}. Answer the Gate.`,
  );
}

function signals(title: string, message: string): [string, string] {
  const report = (body: string) => `\x1b]7501;${body}:app=maromflow\x1b\\`;
  const blocked = `state=blocked:kind=question:title=${encoded(title, 192)}:msg=${encoded(message, 2048)}`;
  return [report("state=working"), report(blocked)];
}

const short = (count: number) =>
  count < 1000
    ? String(count)
    : count < 100_000
      ? `${Number((count / 1000).toFixed(1))}k`
      : count < 1_000_000
        ? `${Math.round(count / 1000)}k`
        : `${Number((count / 1_000_000).toFixed(1))}M`;

function time(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under a minute";
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

/** What the Ledger has of a Job. For the local terminals only: none of it goes to GitHub. */
export function jobTotalText(total: Total): string {
  const { tokens, costUsd, attempts, escalations } = total;
  const cost =
    costUsd === undefined
      ? "none recorded"
      : costUsd === null
        ? "unknown"
        : `about $${costUsd.toFixed(2)} (estimate)`;
  return [
    "Job total",
    ...(tokens
      ? [
          `Tokens: ${short(tokens.input)} in, ${short(tokens.output)} out`,
          `Cache: ${short(tokens.cacheRead)} read, ${short(tokens.cacheWrite)} written`,
        ]
      : [total.workers ? "Tokens: unknown" : "Tokens: none"]),
    `Cost: ${cost}`,
    `Time: ${time(total.durationMs)}`,
    `Attempts: ${attempts}, Escalations: ${escalations}`,
    ...(total.incomplete ? ["Incomplete: some of it is unknown."] : []),
  ].join("\n");
}

export const noticeTitle = (issue: number) => `maromflow exit #${issue}`;

export function noticeText(
  issue: number,
  watch: WatchState,
  summary: string | undefined,
  total: Total,
): string {
  const { risk, ignored = 0 } = watch;
  const risky = risk
    ? [
        wrap(`This change is RISKY (label ${plain(risk.label, 100)}). It changes:`),
        ...risk.files.slice(0, 10).map((file) => quoted(file, 200)),
        ...(risk.files.length > 10 ? [`and ${risk.files.length - 10} more`] : []),
        ...(risk.missing
          ? [wrap("The repository has no such label, so it is not on the pull request. Create it.")]
          : []),
      ].join("\n")
    : watch.ruled
      ? "Risk: nothing of the risk rule matched."
      : undefined;
  return `\n${[
    `EXIT NOTICE\nJob #${issue}\n${quoted(watch.title, 200)}`,
    // One line, so that it can be opened or copied.
    `The pull request is merge-ready:\n${plain(watch.url, 500)}`,
    `What was done:\n${quoted(summary ?? "", 3000)}`,
    ...(risky ? [risky] : []),
    `Comments of others, ignored: ${ignored}`,
    ...(watch.cut
      ? [
          wrap(
            `Long comments or threads that a Worker saw only in part: ${watch.cut.length}. Read them yourself.`,
          ),
        ]
      : []),
    jobTotalText(total),
    wrap("Nothing to answer. Review and merge it. Closing this changes nothing."),
  ].join("\n\n")}\n`;
}

/** As `statusSignals`, for an Exit notice. */
export function noticeSignals(issue: number, title: string): [string, string] {
  return signals(`#${issue} ${title}`, "The pull request is merge-ready.");
}

export const BELL = "\x07";
export const CLEAR_SIGNAL = "\x1b]7501;state=clear\x1b\\";
