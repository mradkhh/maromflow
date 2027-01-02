/**
 * `maromflow stop` is another process than the Router. It leaves a request in the Job's folder; the
 * Router ends the Job's Stage, and only then, when no Stage writes the state, puts the Job on Hold.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncFolder } from "../durable.ts";
import { killStagesIn } from "../worker/process-tree.ts";
import { holdAtGate } from "./answered.ts";
import { closeGate } from "./gate.ts";
import { type Hold, jobDir, readJob, saveJob } from "./state.ts";

const requestFile = (configDir: string, issue: number) =>
  join(jobDir(configDir, issue), "stop-request");

export const stopRequested = (configDir: string, issue: number) =>
  existsSync(requestFile(configDir, issue));

export function requestStop(configDir: string, issue: number): void {
  const file = requestFile(configDir, issue);
  const next = `${file}.${randomUUID()}`;
  writeFileSync(next, "", { mode: 0o600 });
  renameSync(next, file);
  syncFolder(jobDir(configDir, issue));
}

export interface Stopping {
  configDir: string;
  orcaBin: string;
  checkout: string;
  /** As the Router last read it; unknown before its first poll. */
  entryLabel: string | undefined;
  log: (line: string) => void;
}

/**
 * Carries out a request, for a Job of which no Stage runs. Each step can be done again, and the
 * request goes last, so that a Router that is killed in between finishes it at its next start.
 */
export async function applyStop(stopping: Stopping, issue: number): Promise<void> {
  const { configDir, orcaBin, checkout, entryLabel, log } = stopping;
  const done = () => rmSync(requestFile(configDir, issue), { force: true });
  // What a Router that was killed may have left running.
  const stages = join(jobDir(configDir, issue), "stages");
  if (existsSync(stages) && !(await killStagesIn(realpathSync(stages)))) {
    log(`#${issue}: processes of an earlier Stage did not end`);
  }
  let job: ReturnType<typeof readJob>;
  try {
    job = readJob(configDir, issue);
  } catch (error) {
    log(`#${issue} cannot be put on Hold: ${(error as Error).message}`);
    return done();
  }
  if (job?.status !== "open") {
    if (job) log(`#${issue}: the Job ended before it could be stopped`);
    return done();
  }
  if (!job.hold) {
    const { gate } = job;
    const asked = { by: "stop" as const, ...(entryLabel !== undefined && { label: entryLabel }) };
    // Reads what was answered of the Gate, which `closeGate` removes: saved in between.
    if (gate) holdAtGate(configDir, job, gate, asked);
    else job.hold = { stage: job.stage, ...asked };
    delete job.gate;
    delete job.notBefore;
    saveJob(configDir, job);
    log(`#${issue}: on Hold: stopped with \`maromflow stop\``);
  }
  // The Gate's terminal, also when a Router was killed between the two steps.
  const hold = job.hold as Hold;
  const worktree = job.worktree ?? hold.gate?.worktree;
  const shut = { stage: hold.stage, ...(worktree !== undefined && { worktree }) };
  await closeGate(orcaBin, configDir, checkout, issue, shut);
  done();
}
