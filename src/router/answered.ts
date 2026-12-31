/** What the owner's answer changes in a Job. */
import { randomUUID } from "node:crypto";
import { type Answer, readDecisions } from "../gate/answer.ts";
import { noteOf, resume } from "./gate.ts";
import {
  type Gate,
  type JobState,
  type QuestionGate,
  type StageName,
  type TextGate,
  textStage,
} from "./state.ts";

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
  job.limitHits = 0;
  delete job.notBefore;
}

/** Queues the approved texts, and keeps what a fresh Worker is to redraft. */
function takeTexts(configDir: string, job: JobState, gate: TextGate): void {
  const decisions = readDecisions(configDir, job.issue, gate);
  const texts = gate.texts.map(({ target, text, reason, replyTo }, index) => ({
    target,
    text,
    reason,
    ...(replyTo !== undefined && { replyTo }),
    decision: decisions[index] ?? { answer: "drop" as const },
  }));
  job.outgoing = [
    ...(job.outgoing ?? []),
    ...texts.flatMap(({ target, decision }, index) =>
      decision.answer === "approve"
        ? [{ target, text: decision.text, stage: textStage(gate, index), attempt: gate.attempt }]
        : [],
    ),
  ];
  if (texts.some(({ decision }) => decision.answer === "redo")) {
    job.redraft = { texts, ...(gate.blocked !== undefined && { blocked: gate.blocked }) };
    again(job, gate.stage);
  } else {
    delete job.redraft;
    if (gate.blocked !== undefined) job.blocked = gate.blocked;
  }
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
  job.decisions = [...(job.decisions ?? []), { question, answer: given }];
  report(
    job,
    gate,
    "decision",
    forIssue(`**maromflow** Decision of the owner\n\nQuestion: ${question}\n\nAnswer: ${given}`),
  );
  again(job, gate.stage);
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

  if (answer.answer === "hold") {
    say("hold. Put the label back to go on");
    job.hold = { stage: gate.stage, labelledAt: taking.labelledAt };
    if (gate.kind !== "repeated-failure") {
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
  } else if (answer.answer === "stop") {
    say("stop. The Job is stopped");
    job.status = "stopped";
    delete job.report;
    delete job.outgoing;
  } else if (answer.answer === "retry" && gate.kind === "repeated-failure") {
    say(answer.note === undefined ? "retry" : "retry, with a note");
    resume(job, gate.stage, noteOf(gate, answer));
  } else if (answer.answer === "texts" && gate.kind === "outbound-text") {
    say("the outbound texts");
    takeTexts(configDir, job, gate);
  } else if (
    (answer.answer === "option" || answer.answer === "free") &&
    gate.kind === "business-question"
  ) {
    takeDecision(job, gate, answer, forIssue);
    if (idle) say(`the question. ${idle}`);
  }
  if (answer.answer === "hold" || answer.answer === "stop") {
    job.unsent = [...(job.unsent ?? []), { unlabel: entryLabel }];
  }
  delete job.gate;
  return idle;
}
