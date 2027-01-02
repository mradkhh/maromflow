/** The Router's side of a Gate: opening it, its terminal, and what follows its answer. */
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Answer, readAnswer, removeAnswer } from "../gate/answer.ts";
import { plain, STAGE_TITLES, terminalTitle } from "../gate/text.ts";
import { orcaTerminals } from "../worker/orca.ts";
import { quote } from "../worker/quote.ts";
import { readWorkerFile } from "../worker/worker-file.ts";
import {
  type FailureGate,
  type Gate,
  type JobState,
  jobDir,
  type Note,
  type StageName,
} from "./state.ts";

/** The most of a command's output that a Gate keeps; the program shows less. */
const ERROR_CHARS = 2000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_TRIED = 12;

export function noteTried(job: JobState, line: string): void {
  job.tried = [...(job.tried ?? []), plain(line.split("\n", 1)[0] ?? "", 200)].slice(-MAX_TRIED);
}

export interface Stopped {
  title: string;
  why: string;
  /** What the issue says in place of `why`, when that holds what the owner said. */
  public?: string | undefined;
  /** What the machine knows beyond `why`; it stays here. */
  detail?: string | undefined;
  /** The file with the whole output, when there is one. */
  output?: string | undefined;
  /** Of `detail`, the start says the most. */
  fromStart?: true | undefined;
  workflow?: string[] | undefined;
  noNote?: true | undefined;
  worktree?: string | undefined;
  checkout: string;
}

/** Says on the issue that the Job waits at its Gate, with `why`, which must be fit to be public. */
export function sayWaiting(
  job: JobState,
  gate: Gate,
  why: string,
  forIssue: (t: string) => string,
) {
  const text =
    `**maromflow** ${STAGE_TITLES[gate.stage]}: waiting for you at a Gate\n\n${why}\n\n` +
    "Answer in the Gate terminal in Orca.";
  const report = {
    stage: `${gate.stage}.gate-${gate.id.slice(0, 8)}`,
    attempt: Math.max(job.attempt, 1),
    text: forIssue(text),
  };
  job.unsent = [...(job.unsent ?? []), report];
}

/** Names the ticket on a Gate that comes from its Build. */
export const ticketOf = ({ spec }: JobState, stage: StageName) =>
  stage === "build" && spec?.current ? { ticket: spec.current } : {};

/** Has the Job wait for the owner because it cannot go on. Its terminal is opened by `keepTerminal`. */
export function openGate(configDir: string, job: JobState, stopped: Stopped): FailureGate {
  const { title, why, workflow, worktree, checkout, noNote } = stopped;
  let { detail, output: file } = stopped;
  if (file !== undefined) {
    try {
      detail = readWorkerFile(file, MAX_OUTPUT_BYTES) ?? detail;
    } catch {}
  } else if (detail !== undefined) {
    file = join(jobDir(configDir, job.issue), "last-error.log");
    writeFileSync(file, `${detail}\n`, { mode: 0o600 });
  }
  const gate: FailureGate = {
    id: randomUUID(),
    kind: "repeated-failure",
    stage: job.stage,
    title,
    why,
    tried: job.tried ?? [],
    ...(detail !== undefined &&
      file !== undefined && {
        error: stopped.fromStart
          ? { text: detail.slice(0, ERROR_CHARS), file, fromStart: true as const }
          : { text: detail.slice(-ERROR_CHARS), file },
      }),
    ...(workflow !== undefined && { workflow, checkout }),
    ...(worktree !== undefined && { worktree }),
    ...(noNote && { noNote }),
    ...ticketOf(job, job.stage),
  };
  job.gate = gate;
  return gate;
}

/** The Orca worktree of the Gate's terminal: the Job's, or while it has none, the checkout's. */
const placeOf = ({ worktree }: Pick<Gate, "worktree">, checkout: string) =>
  `path:${worktree !== undefined && existsSync(worktree) ? worktree : checkout}`;

/**
 * One live terminal for the Job's Gate: a new one when there is none, or when it has closed. What an
 * earlier one left under the same title is closed first.
 */
export async function keepTerminal(
  orcaBin: string,
  configDir: string,
  checkout: string,
  job: JobState,
): Promise<boolean> {
  const { gate } = job;
  // An answered Gate is waiting to be taken, and needs no terminal.
  if (!gate || readAnswer(configDir, job.issue, gate)) return false;
  const orca = orcaTerminals(orcaBin);
  if (gate.terminal !== undefined && !(await orca.isClosed(gate.terminal))) return false;
  // The program ends once it has the answer, which can be since the look above.
  if (readAnswer(configDir, job.issue, gate)) return false;
  const worktree = placeOf(gate, checkout);
  const title = terminalTitle(job.issue, gate.stage);
  await orca.closeTitled(worktree, title);
  const cli = join(import.meta.dirname, "..", `cli${import.meta.filename.slice(-3)}`);
  const words = [process.execPath, cli, "gate", "--config-dir", configDir];
  words.push("--job", String(job.issue), "--id", gate.id);
  // A Gate alerts once: a terminal that is opened again is silent.
  if (gate.terminal === undefined && !gate.silent) words.push("--alert");
  const command = `exec ${words.map(quote).join(" ")}`;
  gate.terminal = await orca.create(worktree, title, command).catch(async (error) => {
    // The terminal may be open although the answer did not come.
    await orca.closeTitled(worktree, title).catch(() => {});
    throw error;
  });
  return true;
}

/** Removes what an answered Gate leaves: its answer and its terminal. */
export async function closeGate(
  orcaBin: string,
  configDir: string,
  checkout: string,
  issue: number,
  gate: Pick<Gate, "stage" | "worktree">,
): Promise<void> {
  removeAnswer(configDir, issue);
  const worktree = placeOf(gate, checkout);
  // A terminal that cannot be closed holds a program that has ended.
  await orcaTerminals(orcaBin)
    .closeTitled(worktree, terminalTitle(issue, gate.stage))
    .catch(() => {});
}

/**
 * Sets an open Job to go on after the owner's "retry", with fresh counts of failures. Attempt
 * numbers go on growing, so that every write keeps a marker of its own.
 */
export function resume(job: JobState, stage: StageName, note?: Note): void {
  job.failures = 0;
  job.verifyFailures = 0;
  job.reviewFailures = 0;
  job.outages = 0;
  delete job.notBefore;
  if (job.watch) {
    job.watch.failures = 0;
    job.watch.tried = [];
    delete job.watch.errors;
    delete job.watch.green;
  }
  if (note) {
    // A new note does not undo what an earlier one still has to do.
    const { takeOut, tookOut } = job.note ?? {};
    job.note = { ...(takeOut && { takeOut }), ...(tookOut && { tookOut }), ...note };
  }
  if (job.redraft) {
    // The redraft is left to do, by a Worker of the Stage that asked: a Fix does not turn to Verify.
    job.attempt = job.runs?.[job.stage] ?? 0;
    return;
  }
  if (job.report) {
    // The Stage is done and only its report is missing. A note still needs a Worker.
    const { next } = job.report;
    if (!note || next === "split" || next === "build" || next === "fix") {
      // The Worker that follows is not the one of the ticket whose report is missing.
      delete job.note?.ticket;
      return;
    }
    delete job.report;
    job.stage = "fix";
  } else if (job.note && !job.note.had) {
    // A note that no Worker has finished with yet goes to the next one. A Review that left
    // nothing open, being blocked or having failed, runs again with it.
    const same =
      stage === "prepare" ||
      stage === "split" ||
      stage === "build" ||
      (stage === "review" && !job.findings);
    job.stage = same ? stage : "fix";
  } else {
    // The owner may have repaired what the check ran on, so it runs before any Worker.
    job.stage = stage === "fix" ? "verify" : stage;
  }
  job.attempt = job.runs?.[job.stage] ?? 0;
}

/** The note a "retry" answer brings, with what the Gate asked. */
export function noteOf(gate: FailureGate, answer: Answer): Note | undefined {
  if (answer.answer !== "retry" || answer.note === undefined) return undefined;
  const takeOut = gate.workflow;
  const ticket = gate.ticket?.number;
  return {
    text: answer.note,
    why: gate.why,
    ...(takeOut?.length && { takeOut }),
    ...(ticket !== undefined && { ticket }),
  };
}
