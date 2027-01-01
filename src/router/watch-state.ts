/** What the Router keeps of a Job whose pull request it watches. */
import type { StageResult } from "../worker/stage-result.ts";

export interface Message {
  author: string;
  /** "self": maromflow's own reply, which is no instruction and asks for nothing. */
  role: "owner" | "writer" | "self";
  body: string;
}

/** One review thread, review body or conversation comment that a fix Worker is to answer. */
export interface Item {
  /** Its name in the brief of one round, such as "T1". */
  id: string;
  /** Its name for as long as the pull request lives. */
  key: string;
  kind: "thread" | "comment" | "review";
  /** The id of the newest comment it holds: a newer one makes it open again. */
  upTo: number;
  /** The node id of the review thread. */
  thread?: string;
  path?: string;
  line?: number;
  url?: string;
  /** Its answer needs no Gate: the owner's thread or comment, and only the owner's words are new. */
  owners: boolean;
  /** Something of what is new in it is the owner's: the count of the Watch loop starts anew. */
  fromOwner: boolean;
  messages: Message[];
}

export interface RoundCheck {
  name: string;
  /** The file with the end of its log, as data of CI. */
  log: string;
}

/** What one fix Worker is given. */
export interface Round {
  items: Item[];
  checks: RoundCheck[];
  /** The commit of the base branch whose merge conflicts. */
  conflict?: string;
  /** A fix Worker has ended "done" with it. */
  worked?: true;
}

export interface WatchState {
  /** The number of the Job's pull request. */
  pull: number;
  url: string;
  title: string;
  /** The commit maromflow knows GitHub's branch to be at: pushed, or taken in. */
  head: string;
  /** When `head` got there, as the Router's clock has it. */
  since: number;
  /** For each item that was answered, or decided on, the newest comment id it covers. */
  handled: Record<string, number>;
  /** What the rounds since the Job was last merge-ready were started for. */
  tried: string[];
  /** Rounds that left something as it was, and fix Workers that failed. */
  failures?: number;
  /** Errors in looking at the pull request, one after another. */
  errors?: number;
  /** What CI looked like when it was last seen to be green: green must be seen twice. */
  green?: string;
  round?: Round;
  /** What the fix Worker answers, by the id of the item. */
  answers?: Record<string, string>;
  /** The answers the owner sent back, by the key of the item. */
  redo?: Record<string, { reason: string; draft: string }>;
  /** As `Spec.landing`: a fix Worker that is done, saved before the branch takes its commits. */
  landing?: { start: string; head: string; result: StageResult };
  /** maromflow marked the pull request ready, or saw it so: a draft after that is the owner's. */
  marked?: true;
  /** Comments of people who may not write to the repository, and of bots. */
  ignored?: number;
  /** The Exit notice that is out. */
  notice?: { id: string; terminal?: string };
  /** The changed files that make the change risky. */
  risk?: { label: string; files: string[]; missing?: true };
  ended?: "merged" | "closed";
}
