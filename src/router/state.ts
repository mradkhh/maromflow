import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeFolder, replaceFile } from "../durable.ts";
import type { AgentName } from "../settings/policy.ts";
import type { SplitTicket } from "../worker/split.ts";
import type { Finding, OutboundText, Question } from "../worker/stage-result.ts";
import type { Item, WatchState } from "./watch-state.ts";

const STAGE_NAMES = [
  "prepare",
  "split",
  "build",
  "verify",
  "review",
  "fix",
  "publish",
  "watch",
] as const;

export type StageName = (typeof STAGE_NAMES)[number];

interface GateBase {
  /** Its own for every Gate, so that an answer cannot count for another. */
  id: string;
  /** The Stage that stopped or asked. */
  stage: StageName;
  /** The title of the Job's issue. */
  title: string;
  /** The Job's worktree, once it has one. */
  worktree?: string;
  /** The handle of the Gate's latest terminal. */
  terminal?: string;
  /** It has alerted already. */
  silent?: true;
  /** The ticket whose Build this Gate is from, in a Job that is a spec. */
  ticket?: TicketName;
}

export interface TicketName {
  number: number;
  title: string;
}

export interface FailureGate extends GateBase {
  kind: "repeated-failure";
  why: string;
  /** The Job's attempts so far, each with its outcome. */
  tried: string[];
  /** `fromStart`: its start says the most, not its end. */
  error?: { text: string; file: string; fromStart?: true };
  /** The CI workflow files of a refused push; empty when GitHub did not name them. */
  workflow?: string[];
  /** The checkout, where the owner can push such a branch. */
  checkout?: string;
  /** No Worker follows an answer here, so a note is not offered. */
  noNote?: true;
}

/** What the owner said about one outbound text. An approval holds the exact text it was for. */
export type Decision =
  | { answer: "approve"; text: string }
  | { answer: "redo"; reason: string; draft: string }
  | { answer: "drop" };

export interface GateText extends OutboundText {
  /** What GitHub has at `target`; none when there is nothing that can be written on. */
  to?: { kind: "issue" | "pull request"; title: string; closed?: true; locked?: true };
  /** The comment it answers, as GitHub has it. */
  answers?: { author: string; body: string };
  /** What is wrong with `target` or `replyTo`, or why GitHub refused it. */
  problem?: string;
  /** The draft file, which the owner may edit. */
  file: string;
  /** The comment of the pull request that it answers, for which an approval sends it. */
  item?: Item;
  /** Kept here while the Job is on Hold. */
  decision?: Decision;
}

export interface TextGate extends GateBase {
  kind: "outbound-text";
  /** The attempt that asked, which marks its comments. */
  attempt: number;
  texts: GateText[];
  /** The summary of a Worker that ended "blocked". */
  blocked?: string;
  /** A redraft asked for these: that summary may tell of what the owner said. */
  redrafted?: true;
}

export interface QuestionGate extends GateBase {
  kind: "business-question";
  attempt: number;
  question: Question;
}

export interface SplitGate extends GateBase {
  kind: "ticket-split";
  attempt: number;
  tickets: SplitTicket[];
  /** The draft file with the whole plan, which the owner may edit. */
  file: string;
}

/** A point where the Job waits for the owner. The Gate program only reads it. */
export type Gate = FailureGate | TextGate | QuestionGate | SplitGate;

/** The name under which the n-th text of a Gate is marked on GitHub. */
export const textStage = (gate: TextGate, index: number) =>
  `${gate.stage}.text-${gate.id.slice(0, 8)}-${index + 1}`;

/** What a Stage asked for, until its Gate is open. */
export interface Pending {
  stage: StageName;
  attempt: number;
  /** `refused`: why GitHub did not take a text that was to be sent. */
  texts?: (OutboundText & { refused?: string; item?: Item })[];
  question?: Question;
  split?: SplitTicket[];
  blocked?: string;
  redrafted?: true;
}

/** What the Router keeps of a Job that is a spec. */
export interface Spec {
  /** The tickets as the Job knows them, open or built, in the order they are built. */
  tickets: number[];
  /** Those whose Build is done. */
  built: number[];
  /** Those a Worker left commits of on the branch without having built them. */
  partial?: number[];
  /** The ticket of the latest Build. */
  current?: TicketName;
}

/** A comment that the Job waits to have sent. */
export interface Outgoing extends OutboundText {
  /** The Stage that asked, and the name under which the comment is marked. */
  from: StageName;
  stage: string;
  attempt: number;
  /** No Gate approved it: the Repo config allows it, and it is sent neutralised. */
  allowed?: true;
  /** An answer on the Job's pull request. Without `approved` only the owner is answered. */
  item?: Item;
  approved?: true;
}

/** What a fresh Worker redrafts from. */
export interface Redraft {
  texts: (OutboundText & { decision: Decision })[];
  /** The Worker that asked for them was blocked: the Stage is not done once they are. */
  blocked?: string;
}

/** A write to GitHub that nothing waits for: it is tried until it gets through or cannot. */
export type Unsent = (
  | { stage: string; attempt: number; text: string }
  | { unlabel: string }
  /** A review thread of the owner's that maromflow answered. */
  | { resolve: string }
) & {
  tries?: number;
  notBefore?: number;
};

/** What the owner sent the Job back with, until a Review has given its verdict. */
export interface Note {
  text: string;
  /** Why maromflow had asked. */
  why: string;
  /** CI workflow files whose changes are to leave the branch before the next Worker. */
  takeOut?: string[];
  tookOut?: string[];
  /** Given at this ticket's Build: no other Build or Fix gets it. */
  ticket?: number;
  /** A Worker that had it has ended "done". The note stays until a Review has given its verdict. */
  had?: true;
}

/** An attempt that has no Ledger entry yet. */
export interface RunningAttempt {
  id: string;
  stage: StageName;
  attempt: number;
  startedAt: number;
  /** Once its Worker is about to start. */
  worker?: { agent: AgentName; model: string; escalated?: true; stageDir: string };
}

/** What the Router keeps of one Job, in the Job's folder under the config folder. */
export interface JobState {
  issue: number;
  /** Of a rebuilt Job: its branch is proven to be its own, by what the App wrote. */
  proven?: true;
  /** The rebuild could not be finished: it is made anew once the Job goes on. */
  rebuildAgain?: true;
  /** What was rebuilt from GitHub and what was lost, of a Job whose state was: for `status`. */
  rebuilt?: string;
  /** The issue's title, as last seen: for `maromflow status`. */
  title?: string;
  /** The entry label that the open issue was last seen to lack: for `status`. */
  unlabelled?: string;
  /** The agent of the Stage that was last to start: for `status`. */
  agent?: AgentName;
  branch: string;
  base: string;
  status: "open" | "done" | "stopped";
  stage: StageName;
  /** The number of the Stage's latest attempt. Saved before the attempt starts. */
  attempt: number;
  /** The latest attempt of each Stage, so that a Stage that runs again does not reuse a number. */
  runs?: Partial<Record<StageName, number>>;
  failures: number;
  /** Failures of the Verify loop: a failed Verify, or a failed fix of one. Over all rounds. */
  verifyFailures?: number;
  /** The same of the Review loop: a Review with findings, or a failed fix of them. */
  reviewFailures?: number;
  /** The open findings of the last Review, for the fix Worker. */
  findings?: Finding[];
  /** The commit that last failed Verify or got findings. A fix Worker's commits lead past it. */
  rejectedAt?: string;
  /** The commit that a Review left no finding open on. Only this one is published. */
  reviewed?: string;
  /** The last failure of Verify, for the fix Worker. */
  failed?: { step: "install" | "verify"; command: string; how: string; output: string };
  /** The commit that passed Verify. */
  verified?: string;
  /** Limit hits in a row with no window nearly full, which alone may open a Gate. */
  limitHits?: number;
  /** Saved before a Stage starts, until its Ledger entry is written. */
  running?: RunningAttempt;
  /** Outages that this Job's work met, since it last got through. */
  outages?: number;
  /** No attempt before this time, in milliseconds since 1970. */
  notBefore?: number;
  /** The summaries of Build and of each Fix, for the pull request. */
  summary?: string;
  /** Set once the Job is known to be a spec with tickets. */
  spec?: Spec;
  /** The tickets a Gate approved, until GitHub has them all. `id` marks them on GitHub. */
  creating?: {
    id: string;
    attempt: number;
    tickets: SplitTicket[];
    /** The issues made for the first of them, saved as GitHub answered. */
    made?: { id: number; number: number }[];
    /** The next one was sent to GitHub, and no answer was saved. */
    trying?: boolean;
    /** How often it was looked for and not seen since. */
    looks?: number;
    /** The owner was asked about it: one may be on GitHub that is not in `made`. */
    unsure?: true;
  };
  /** The owner sent a split back: for the next split Worker. */
  redo?: { reason: string; draft: string };
  /** While there is one, the Job waits for the owner and takes no Stage. */
  gate?: Gate;
  /** On Hold, until the entry label is put on the issue again. */
  hold?: Hold;
  /** What the Job waits for, and since when that has been so. `saveJob` keeps both. */
  waits?: string;
  since?: number;
  /** maromflow asked Orca for the worktree: one that is then there is the Job's. */
  asked?: true;
  /** The worktree maromflow made. Only this one is ever removed. */
  worktree?: string;
  /** What a Job that is over has yet to put away. */
  ending?: { gate?: Gate; drafts: string[] };
  /** Of a merged Job, until its worktree and branch are removed, or kept for good. */
  cleanup?: {
    /** The head of the pull request as it was merged. */
    head: string;
    /** Attempts that did not get through. */
    tries?: number;
    /** Something runs in the worktree: it is looked at again, as long as that takes. */
    waiting?: { why: string; path: string };
    /** Why everything is left as it is. */
    kept?: { why: string; path: string };
  };
  pending?: Pending;
  /** Comments to send before the next Stage. */
  outgoing?: Outgoing[];
  /** A Worker ended "blocked" and asked for texts: its Gate opens once they are dealt with. */
  blocked?: { summary: string; redrafted?: true };
  redraft?: Redraft;
  /** The owner's answers to business questions, for every later Worker. */
  decisions?: { question: string; options: string[]; answer: string }[];
  note?: Note;
  tried?: string[];
  unsent?: Unsent[];
  /** Set from Publish on: the Job stays with its pull request until it is merged or closed. */
  watch?: WatchState;
  /**
   * The Stage report that is not yet on GitHub, and what follows once it is. Saved before it is
   * sent, so that a second send has the same text.
   */
  report?: {
    text: string;
    /** "stopped" is in states that the version without Gates left, with its report unsent. */
    next: StageName | "done" | "stopped";
  };
}

export interface Hold {
  stage: StageName;
  /** Only a label put on after this resumes the Job. Unknown until GitHub is asked after a stop. */
  labelledAt?: number;
  /** A Gate that was open, which opens again. */
  gate?: TextGate | QuestionGate | SplitGate;
  /** What asked for it. None in a state that an earlier version wrote, which a Gate did. */
  by?: "gate" | "label" | "stop";
  /** A failure Gate was put away: the end of the Hold counts as its "retry". */
  retry?: boolean;
  /** The entry label, once it is known. */
  label?: string;
}

/** The draft files of a Gate, which go when it will not open again. */
export const draftsOf = (gate: Gate) =>
  gate.kind === "outbound-text"
    ? gate.texts.map((text) => text.file)
    : gate.kind === "ticket-split"
      ? [gate.file]
      : [];

export const jobDir = (configDir: string, issue: number) => join(configDir, "jobs", String(issue));

export function readJob(configDir: string, issue: number): JobState | undefined {
  const path = join(jobDir(configDir, issue), "state.json");
  try {
    const job = JSON.parse(readFileSync(path, "utf8")) as Partial<JobState> | null;
    const known =
      ["open", "done", "stopped"].includes(job?.status ?? "") &&
      (STAGE_NAMES as readonly string[]).includes(job?.stage ?? "") &&
      typeof job?.branch === "string";
    if (!known) throw new Error("it does not hold a Job");
    return job as JobState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read the Job state ${path}: ${(error as Error).message}`);
  }
}

export function saveJob(configDir: string, job: JobState): void {
  const dir = jobDir(configDir, job.issue);
  makeFolder(dir);
  const { status, stage, attempt, gate, hold } = job;
  const waits = [status, stage, attempt, gate?.id, hold?.stage].join(" ");
  if (waits !== job.waits) {
    job.waits = waits;
    job.since = Date.now();
  }
  replaceFile(join(dir, "state.json"), `${JSON.stringify(job, null, 2)}\n`);
}

/** The issue numbers that have a Job folder. */
export function jobNumbers(configDir: string): number[] {
  try {
    return readdirSync(join(configDir, "jobs"))
      .filter((name) => /^[1-9]\d*$/.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
