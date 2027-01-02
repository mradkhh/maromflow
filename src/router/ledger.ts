/**
 * The Ledger: one line per Stage attempt in the config folder, appended and never changed. It
 * stays on this machine.
 */
import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { syncFolder } from "../durable.ts";
import type { AgentName } from "../settings/policy.ts";
import { MAX_STATUS_BYTES, readUsage, STATUS_FILE, type Tokens } from "../worker/usage.ts";
import { readWorkerFile } from "../worker/worker-file.ts";
import { statusCost } from "./pace.ts";
import type { RunningAttempt, StageName } from "./state.ts";

export const LEDGER_FILE = "ledger.jsonl";
export type Outcome = "done" | "failed" | "gate" | "limit" | "killed";

export interface Entry {
  /** Of the attempt: a second entry with it is not written. */
  id: string;
  job: number;
  stage: StageName;
  attempt: number;
  /** This and what follows up to `costEstimateUsd`: of a Worker only. */
  agent?: AgentName;
  model?: string;
  escalated?: true;
  /** Null: unknown. */
  tokens?: Tokens | null;
  partial?: true;
  /** Claude only, as its status line figured it: not what the subscription costs. */
  costEstimateUsd?: number | null;
  /** Null: the Router was not there to see the end. */
  durationMs: number | null;
  outcome: Outcome;
  endedAt: string;
}

/** The entries, without the lines that are torn or not entries. */
export function readLedger(configDir: string): { entries: Entry[]; damaged: boolean } {
  let text: string;
  try {
    text = readFileSync(join(configDir, LEDGER_FILE), "utf8");
  } catch (error) {
    // A Gate or an Exit notice is shown all the same, with a total that says it is incomplete.
    const damaged = (error as NodeJS.ErrnoException).code !== "ENOENT";
    return { entries: [], damaged };
  }
  const entries: Entry[] = [];
  let damaged = false;
  for (const line of text.split("\n").filter(Boolean)) {
    try {
      const entry = JSON.parse(line) as Partial<Entry> | null;
      if (typeof entry?.id !== "string" || typeof entry.job !== "number") throw new Error();
      entries.push(entry as Entry);
    } catch {
      damaged = true;
    }
  }
  return { entries, damaged };
}

/** Whether the file ends in the middle of a line. */
function torn(fd: number): boolean {
  const { size } = fstatSync(fd);
  const last = Buffer.alloc(1);
  return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
}

export function appendEntry(configDir: string, entry: Entry): void {
  const fd = openSync(join(configDir, LEDGER_FILE), "a+", 0o600);
  try {
    // A line that a crash cut off must not swallow this one.
    const lead = torn(fd) ? "\n" : "";
    appendFileSync(fd, `${lead}${JSON.stringify(entry)}\n`, { flush: true });
  } finally {
    closeSync(fd);
  }
  // Of a Ledger that this line made.
  syncFolder(configDir);
}

/** Writes the one entry of an attempt that has ended, with what its Worker used. */
export function record(
  configDir: string,
  job: number,
  running: RunningAttempt,
  outcome: Outcome,
  /** Undefined: when it ended is not known, and `endedAt` is when that was noticed. */
  durationMs: number | undefined,
  endedAt: number,
): void {
  const { id, stage, attempt, worker } = running;
  // A Router that was stopped between this and the save of the Job comes by again.
  if (readLedger(configDir).entries.some((entry) => entry.id === id)) return;
  let used: Partial<Entry> = {};
  if (worker) {
    const { agent, model, escalated, stageDir } = worker;
    const { tokens, partial } = readUsage(join(stageDir, "config"));
    let status: string | null = null;
    try {
      status = readWorkerFile(join(stageDir, "out", STATUS_FILE), MAX_STATUS_BYTES);
    } catch {}
    used = {
      agent,
      model,
      ...(escalated && { escalated }),
      tokens,
      // A Worker whose end was not seen may still have run on.
      ...((partial || durationMs === undefined) && { partial: true }),
      ...(agent === "claude" && {
        costEstimateUsd: (status === null ? undefined : statusCost(status)) ?? null,
      }),
    };
  }
  appendEntry(configDir, {
    id,
    job,
    stage,
    attempt,
    ...used,
    durationMs: durationMs ?? null,
    outcome,
    endedAt: new Date(endedAt).toISOString(),
  });
}

export interface Total {
  tokens: Tokens | null;
  /** Undefined when no Worker of the Job has a cost: it ran on claude-local alone. */
  costUsd: number | null | undefined;
  durationMs: number;
  attempts: number;
  /** Of the attempts, those of a Worker. */
  workers: number;
  escalations: number;
  /** Something is unknown, so a sum may be too low. */
  incomplete: boolean;
}

export function jobTotal(configDir: string, job: number): Total {
  const ledger = readLedger(configDir);
  const entries = ledger.entries.filter((entry) => entry.job === job);
  const total: Total = {
    tokens: null,
    costUsd: undefined,
    durationMs: 0,
    attempts: entries.length,
    workers: entries.filter((entry) => entry.agent !== undefined).length,
    escalations: entries.filter((entry) => entry.escalated).length,
    incomplete: ledger.damaged,
  };
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  for (const { agent, tokens, partial, costEstimateUsd, durationMs } of entries) {
    const duration = number(durationMs);
    total.durationMs += duration ?? 0;
    if (duration === undefined || partial) total.incomplete = true;
    if (agent === undefined) continue;
    if (tokens) {
      const sum = total.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const name of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        sum[name] += number(tokens[name]) ?? 0;
      }
      total.tokens = sum;
    } else {
      total.incomplete = true;
    }
    if (agent !== "claude") continue;
    const cost = number(costEstimateUsd);
    if (cost === undefined) {
      total.incomplete = true;
      total.costUsd ??= null;
    } else {
      total.costUsd = (total.costUsd ?? 0) + cost;
    }
  }
  return total;
}
