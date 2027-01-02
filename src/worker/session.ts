/**
 * What is needed to go on with a Worker after maromflow stopped: saved in the Stage's folder before
 * the Worker starts, which the Worker cannot write. Nothing that it can write is trusted for this.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFile } from "../durable.ts";
import type { Repo } from "./clone.ts";
import type { StageOutcome } from "./run-stage.ts";
import type { StageResult } from "./worker-file.ts";

export interface Session {
  repo: Repo;
  /** The commit the Worker was given. */
  start: string;
  /** The protected git metadata of the clone, before anything had run in it. */
  metadata: string;
  /** Of the Worker's terminal: its title, and the Orca selector of its worktree. */
  title: string;
  tab: string;
  /** When the Stage's time is up, and when the agent must have started. */
  deadline: number;
  launchDeadline: number;
  /** The Orca that the terminal was opened in. */
  runtime?: string;
  /** The turns the Worker has ended that were looked at, and whether it was reminded. */
  turns?: number;
  reminded?: true;
  /** Saved before the branch takes the commits: they have arrived when it holds `head`. */
  landing?: { result: StageResult; head: string };
  /** How the Stage ended, saved before its clone is deleted. */
  outcome?: StageOutcome;
}

const file = (stageDir: string) => join(stageDir, "session.json");

export function saveSession(stageDir: string, session: Session): void {
  replaceFile(file(stageDir), `${JSON.stringify(session, null, 2)}\n`);
}

/** None of a Stage that had no Worker yet, or when the file cannot be read. */
export function readSession(stageDir: string): Session | undefined {
  try {
    return JSON.parse(readFileSync(file(stageDir), "utf8")) as Session;
  } catch {
    return undefined;
  }
}
