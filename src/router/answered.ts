/** What the owner's answer changes in a Job. */
import { randomUUID } from "node:crypto";
import { type Answer, readDecisions } from "../gate/answer.ts";
import { decisionText } from "./decision.ts";
import { noteOf, resume } from "./gate.ts";
import {
  type Gate,
  type Hold,
  type JobState,
  type QuestionGate,
  type StageName,
  type TextGate,
  textStage,
} from "./state.ts";
import { numbered } from "./tickets.ts";

/** A line for the issue, under a name of its own. */
const report = (job: JobState, gate: Gate, name: string, text: string) => {
  job.unsent = [
    ...(job.unsent ?? []),
    {
      stage: `${gate.stage}.${name}-${gate.id.slice(0, 8)}`,
      attempt: Math.max(job.attempt, 1),
      text,
    },
  ];
};

/** Sets the Job to have a fresh Worker of `stage`. Attempt numbers go on growing. */
function again(job: JobState, stage: StageName): void {
  job.stage = stage;
  job.attempt = job.runs?.[stage] ?? 0;
  job.failures = 0;
  delete job.notBefore;
}

/** Queues the approved texts, and keeps what a fresh Worker is to redraft. */
function takeTexts(configDir: string, job: JobState, gate: TextGate): void {
  const decisions = readDecisions(configDir, job.issue, gate);
  const all = gate.texts.map(({ target, text, reason, replyTo, item }, index) => ({
    target,
    text,
    reason,
    ...(replyTo !== undefined && { replyTo }),
    ...(item && { item }),
    decision: decisions[index] ?? { answer: "drop" as const },
    index,
  }));
  // An answer on the pull request that is sent back is left to the next round of Watch.
  const { watch } = job;
  for (const { item, decision } of all) {
    if (!item || !watch) continue;
    if (decision.answer === "redo") {
      const { reason, draft } = decision;
      watch.redo = { ...watch.redo, [item.key]: { reason, draft } };
    } else {
      watch.handled[item.key] = item.upTo;
      delete watch.redo?.[item.key];
    }
  }
  const texts = all.filter(({ item, decision }) => !item || decision.answer === "approve");
  job.outgoing = [
    ...(job.outgoing ?? []),
    ...texts.flatMap(({ decision, index, ...asked }) =>
      decision.answer === "approve"
        ? [
            {
              ...asked,
              text: decision.text,
              from: gate.stage,
              stage: asked.item
                ? `watch.${asked.item.kind}-${asked.item.upTo}`
                : textStage(gate, index),
              attempt: asked.item ? 1 : gate.attempt,
              ...(asked.item && { approved: true as const }),
            },
          ]
        : [],
    ),
  ];
  const plain = texts.filter(({ item }) => !item).map(({ index: _, ...text }) => text);
  // A redraft of the same round may wait already: this Gate then asked about a refused text.
  const earlier = job.redraft;
  if (!earlier && !plain.some(({ decision }) => decision.answer === "redo")) {
    if (gate.blocked !== undefined) {
      const { blocked: summary, redrafted } = gate;
      job.blocked = { summary, ...(redrafted && { redrafted }) };
    }
    return;
  }
  const askedAnew = (target: number, sent: string) =>
    gate.texts.some((other) => other.target === target && other.text === sent);
  const kept = (earlier?.texts ?? []).filter(
    ({ target, decision }) => decision.answer !== "approve" || !askedAnew(target, decision.text),
  );
  const blocked = gate.blocked ?? earlier?.blocked ?? job.blocked?.summary;
  delete job.blocked;
  job.redraft = { texts: [...kept, ...plain], ...(blocked !== undefined && { blocked }) };
  again(job, gate.stage);
}

/** The answer goes on the issue, and to this and every later Worker. */
function takeDecision(
  job: JobState,
  gate: QuestionGate,
  answer: Answer & { answer: "option" | "free" },
  forIssue: (text: string) => string,
): void {
  const { question, options } = gate.question;
  const given =
    answer.answer === "option" ? `${answer.option}. ${options[answer.option - 1]}` : answer.text;
  const decided = { question, options, answer: given };
  job.decisions = [...(job.decisions ?? []), decided];
  const record = `**maromflow** Decision of the owner\n\n${decisionText(decided)}`;
  report(job, gate, "decision", forIssue(record));
  again(job, gate.stage);
}

/** Puts the Job of a Gate on Hold. The Gate is put away, and comes back when the Hold ends. */
export function holdAtGate(
  configDir: string,
  job: JobState,
  gate: Gate,
  asked: Pick<Hold, "by" | "labelledAt" | "label">,
): void {
  job.hold = { stage: gate.stage, ...asked };
  if (gate.kind === "repeated-failure") {
    job.hold.retry = true;
    return;
  }
  // The same Gate again, under a name of its own, with what has been answered of it.
  const { terminal: _, ...rest } = gate;
  const kept = { ...rest, id: randomUUID(), silent: true as const };
  if (kept.kind === "outbound-text") {
    const decisions = readDecisions(configDir, job.issue, gate as TextGate);
    kept.texts = kept.texts.map((text, index) => {
      const decision = decisions[index];
      return decision ? { ...text, decision } : text;
    });
  }
  job.hold.gate = kept;
}

export interface Taking {
  configDir: string;
  job: JobState;
  gate: Gate;
  answer: Answer;
  /** When the entry label was last put on; only for "hold". */
  labelledAt: number;
  entryLabel: string;
  /** Whether the issue is open with the label, without which nothing runs. */
  listed: boolean;
  forIssue: (text: string) => string;
}

/** Changes the Job as the answer says, and takes its Gate away. Returns a note for the log. */
export function applyAnswer(taking: Taking): string | undefined {
  const { configDir, job, gate, answer, entryLabel, forIssue } = taking;
  const idle =
    taking.listed || answer.answer === "hold" || answer.answer === "stop"
      ? undefined
      : `Nothing runs for now: the issue is not open with the \`${entryLabel}\` label. ` +
        "Put it back to go on.";
  const say = (record: string) => {
    const tail = idle ? ` ${idle}` : "";
    report(job, gate, "answer", `**maromflow** Gate: the owner answered ${record}.${tail}`);
  };

  delete job.limitHits;
  if (answer.answer === "hold") {
    say("hold. Put the label back to go on");
    const { labelledAt } = taking;
    holdAtGate(configDir, job, gate, { by: "gate", labelledAt, label: entryLabel });
  } else if (answer.answer === "stop") {
    const made = job.creating?.made?.map((ticket) => ticket.number) ?? [];
    const may = job.creating?.unsure || job.creating?.trying;
    say(
      "stop. The Job is stopped" +
        (made.length > 0 ? `. The tickets ${numbered(made)} were created already` : "") +
        (may ? ". One more may have been created" : ""),
    );
    job.status = "stopped";
    delete job.report;
    delete job.creating;
    delete job.outgoing;
  } else if (answer.answer === "retry" && gate.kind === "repeated-failure") {
    say(answer.note === undefined ? "retry" : "retry, with a note");
    resume(job, gate.stage, noteOf(gate, answer));
  } else if (answer.answer === "texts" && gate.kind === "outbound-text") {
    say("the outbound texts");
    takeTexts(configDir, job, gate);
  } else if (answer.answer === "split" && gate.kind === "ticket-split") {
    say("the ticket split: approve");
    job.creating = { id: gate.id, attempt: gate.attempt, tickets: answer.tickets };
    again(job, gate.stage);
    // The report of the Stage that creates them has the number of the attempt that proposed them.
    job.attempt = gate.attempt;
  } else if (answer.answer === "redo" && gate.kind === "ticket-split") {
    say("the ticket split: redo");
    job.redo = { reason: answer.reason, draft: answer.draft };
    again(job, gate.stage);
  } else if (
    (answer.answer === "option" || answer.answer === "free") &&
    gate.kind === "business-question"
  ) {
    takeDecision(job, gate, answer, forIssue);
    if (idle) say("the question");
  }
  if (answer.answer === "hold" || answer.answer === "stop") {
    job.unsent = [...(job.unsent ?? []), { unlabel: entryLabel }];
  }
  delete job.gate;
  return idle;
}
