// The Ledger file, what is read from a Worker's transcripts, and the Job total.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { jobTotalText } from "../../src/gate/text.ts";
import {
  appendEntry,
  type Entry,
  jobTotal,
  LEDGER_FILE,
  readLedger,
  record,
} from "../../src/router/ledger.ts";
import type { RunningAttempt } from "../../src/router/state.ts";
import { readUsage } from "../../src/worker/usage.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "maromflow-ledger-"));
  made.push(dir);
  return dir;
}

const entry = (more: Partial<Entry> = {}): Entry => ({
  id: "a",
  job: 1,
  stage: "build",
  attempt: 1,
  durationMs: 1000,
  outcome: "done",
  endedAt: "2027-01-01T00:00:00.000Z",
  ...more,
});

const line = (id: string, usage: object) =>
  `${JSON.stringify({ type: "assistant", message: { id, usage } })}\n`;
const used = (input: number, output: number) => ({ input_tokens: input, output_tokens: output });

/** A Stage's folder, whose Worker left these files in its config folder. */
function stage(files: Record<string, string>): string {
  const dir = folder();
  mkdirSync(join(dir, "out"));
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, "config", "projects", path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
  return dir;
}

describe("the Ledger file", () => {
  test("is the owner's only, and a torn line neither stops reading nor swallows the next", () => {
    const dir = folder();
    appendEntry(dir, entry());
    appendFileSync(join(dir, LEDGER_FILE), '{"id":"torn","job":1,"sta');
    appendEntry(dir, entry({ id: "b" }));
    appendFileSync(join(dir, LEDGER_FILE), "null\n[]\nnonsense\n");
    appendEntry(dir, entry({ id: "c" }));

    expect(statSync(join(dir, LEDGER_FILE)).mode & 0o777).toBe(0o600);
    const { entries, damaged } = readLedger(dir);
    expect(entries.map(({ id }) => id)).toEqual(["a", "b", "c"]);
    expect(damaged).toBe(true);
    expect(jobTotal(dir, 1).incomplete).toBe(true);
  });

  test("gives a script Stage its duration and outcome only", () => {
    const dir = folder();
    const running: RunningAttempt = { id: "x", stage: "verify", attempt: 2, startedAt: 0 };
    record(dir, 7, running, "failed", 5000, 0);
    expect(JSON.parse(readFileSync(join(dir, LEDGER_FILE), "utf8"))).toEqual({
      id: "x",
      job: 7,
      stage: "verify",
      attempt: 2,
      durationMs: 5000,
      outcome: "failed",
      endedAt: "1970-01-01T00:00:00.000Z",
    });
  });

  test.each(["claude", "claude-local"] as const)("records what a Worker of %s used", (agent) => {
    const dir = folder();
    const stageDir = stage({ "p/s.jsonl": line("m1", used(100, 20)) });
    writeFileSync(join(stageDir, "out", "status.json"), '{"cost":{"total_cost_usd":0.5}}');
    const worker = { agent, model: "m", stageDir };
    record(dir, 1, { id: "x", stage: "build", attempt: 1, startedAt: 0, worker }, "done", 1, 0);

    const [found] = readLedger(dir).entries;
    const tokens = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 };
    expect(found).toMatchObject({ agent, model: "m", tokens });
    if (agent === "claude") expect(found?.costEstimateUsd).toBe(0.5);
    else expect(found).not.toHaveProperty("costEstimateUsd");
  });

  test("records unknown usage as unknown, not as 0", () => {
    const dir = folder();
    const worker = { agent: "claude" as const, model: "m", stageDir: stage({}) };
    record(dir, 1, { id: "x", stage: "build", attempt: 1, startedAt: 0, worker }, "killed", 1, 0);

    expect(readLedger(dir).entries[0]).toMatchObject({ tokens: null, costEstimateUsd: null });
    expect(jobTotal(dir, 1)).toMatchObject({ tokens: null, costUsd: null, incomplete: true });
    expect(jobTotalText(jobTotal(dir, 1))).toMatch(/Tokens: unknown\nCost: unknown\n/);
  });
});

describe("the transcripts of a Worker", () => {
  test("count each message once, those of sub-agents among them", () => {
    const dir = stage({
      "p/s.jsonl": [
        line("m1", { ...used(10, 1), cache_read_input_tokens: 5, cache_creation_input_tokens: 3 }),
        // A line per block of one message, each with its usage.
        line("m1", { ...used(10, 4), cache_read_input_tokens: 5, cache_creation_input_tokens: 3 }),
        '{"type":"user","message":{"content":"say \\"usage\\""}}\n',
        line("m2", used(20, 2)),
      ].join(""),
      "p/s/subagents/agent-1.jsonl": line("m3", used(100, 10)),
    });
    expect(readUsage(join(dir, "config"))).toEqual({
      tokens: { input: 130, output: 16, cacheRead: 5, cacheWrite: 3 },
      partial: false,
    });
  });

  test("give nothing but finite counts from 0", () => {
    const dir = stage({
      "p/s.jsonl": [
        line("good", used(1, 2)),
        line("negative", used(-5, 2)),
        line("text", { input_tokens: "9", output_tokens: 1 }),
        line("huge", used(1e300, 1)),
        line("part", used(1.5, 1)),
        '{"type":"assistant","message":{"id":"torn","usage":{"input_tokens":1\n',
        '{"type":"assistant","message":null,"usage":1}\n',
        'null "usage"\n',
      ].join(""),
    });
    expect(readUsage(join(dir, "config"))).toEqual({
      tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      partial: true,
    });
  });

  test("are looked for among a bounded number of entries", () => {
    const many = Object.fromEntries(
      Array.from({ length: 5001 }, (_, index) => [`p/${index}.txt`, ""]),
    );
    expect(readUsage(join(stage(many), "config")).partial).toBe(true);
  });

  test("are regular files reached through no link", () => {
    const outside = folder();
    writeFileSync(join(outside, "s.jsonl"), line("theirs", used(999, 999)));
    const dir = stage({ "p/s.jsonl": line("m1", used(1, 1)) });
    symlinkSync(join(outside, "s.jsonl"), join(dir, "config", "projects", "p", "linked.jsonl"));
    symlinkSync(outside, join(dir, "config", "projects", "linked"));
    expect(readUsage(join(dir, "config"))).toEqual({
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      partial: true,
    });

    const all = stage({});
    mkdirSync(join(all, "config"));
    symlinkSync(outside, join(all, "config", "projects"));
    expect(readUsage(join(all, "config")).tokens).toBeNull();
  });
});

test("a Job total sums its own entries, in lines that fit a phone", () => {
  const dir = folder();
  const tokens = { input: 1_200_000, output: 34_000, cacheRead: 5_100_000, cacheWrite: 900 };
  const worker = { agent: "claude" as const, model: "m", tokens, costEstimateUsd: 0.61 };
  appendEntry(dir, entry({ id: "a", ...worker, durationMs: 60 * 60_000 }));
  appendEntry(dir, entry({ id: "b", ...worker, durationMs: 12 * 60_000, escalated: true }));
  appendEntry(dir, entry({ id: "c", stage: "verify", durationMs: 1000 }));
  appendEntry(dir, entry({ id: "d", job: 2, ...worker }));

  const text = jobTotalText(jobTotal(dir, 1));
  expect(text).toBe(
    [
      "Job total",
      "Tokens: 2.4M in, 68k out",
      "Cache: 10.2M read, 1.8k written",
      "Cost: about $1.22 (estimate)",
      "Time: 1 h 12 min",
      "Attempts: 3, Escalations: 1",
    ].join("\n"),
  );
  for (const each of text.split("\n")) expect(each.length).toBeLessThanOrEqual(40);

  appendEntry(dir, entry({ id: "e", durationMs: null, outcome: "killed" }));
  expect(jobTotalText(jobTotal(dir, 1))).toMatch(/\nIncomplete: some of it is unknown\.$/);
});
