// Several Stages at once: slots, Pace stops, limit hits and claude-local, and what the Ledger says
// of them. Workers of the fake agent wait for files, so that a test decides what runs when.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { Entry } from "../../src/router/ledger.ts";
import { gated, ticks } from "./watching.ts";
import { CLEAN, CONFIG, removeWorlds, until, type World, world } from "./world.ts";

const servers: Server[] = [];
afterAll(async () => {
  await removeWorlds();
  for (const server of servers) server.close();
});

/** A stand-in for the server of claude-local. The fake agent does not talk to it. */
async function modelServer() {
  const model = { url: "", up: true };
  const server = createServer((_, response) => response.writeHead(404).end());
  // Down, it keeps its port, which another test could otherwise be given.
  server.on("connection", (socket) => model.up || socket.destroy());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  model.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return model;
}

/** Shell functions of a Worker's script. `$n` is its issue. */
const HELPERS = `
n=$(sed -n '1s/^# Issue #\\([0-9]*\\).*/\\1/p' "$BRIEF/issue.md")
kind=build; [ -f "$BRIEF/diff.md" ] && kind=review
echo "$kind $n" >> "$FAKE_SCRIPTS/ran"
# What Claude Code gives its status line: the 5-hour use in %, and the seconds to the reset.
status() {
  echo "{\\"cost\\":{\\"total_cost_usd\\":0.25},\\"rate_limits\\":{\\"five_hour\\":{\\"used_percentage\\":$1,\\"resets_at\\":$(($(date +%s)+$2))}}}" |
    sh -c "$STATUSLINE"
}
# A transcript with one message, which has two lines as one with two blocks has.
transcript() {
  mkdir -p "$CLAUDE_CONFIG_DIR/projects/p/s/subagents"
  line='{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":1000,"output_tokens":200,"cache_read_input_tokens":30}}}'
  printf '%s\\n%s\\n' "$line" "$line" > "$CLAUDE_CONFIG_DIR/projects/p/s.jsonl"
  echo "\${line/m1/m2}" > "$CLAUDE_CONFIG_DIR/projects/p/s/subagents/a.jsonl"
}
wait_for() { while [ ! -f "$FAKE_SCRIPTS/$1" ]; do sleep 0.05; done; }
`;

const COMMIT = `
echo work > work.txt && git add -A && git commit -qm "Add work.txt"
echo '{"status":"done","summary":"Added work.txt."}' > "$RESULT"
`;

/** Every Worker runs `before`; a Build then commits and a Review finds nothing. */
function scripts(w: World, build = "", review = "") {
  w.script(`${HELPERS}\n${build}\n${COMMIT}`);
  w.review(`${HELPERS}\n${review}\n${CLEAN}`);
}

const ran = (w: World): string[] => {
  const file = join(w.scripts, "ran");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};
const release = (w: World, name: string) => writeFileSync(join(w.scripts, name), "");

const ledger = (w: World): Entry[] =>
  readFileSync(join(w.configDir, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const attempts = (w: World, job: number) =>
  ledger(w)
    .filter((entry) => entry.job === job)
    .map(({ stage, attempt, outcome }) => `${stage} ${attempt} ${outcome}`);
const pace = (w: World) => {
  const file = join(w.configDir, "pace.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
};

/** Polls until `done`, while Stages run. */
async function polls(router: ReturnType<World["start"]>, done: () => boolean, most = 5) {
  for (let poll = 0; poll < most && !done(); poll++) await router.poll();
  await until(done);
}

const report = (w: World, issue: number, text: string) =>
  w.reports(issue).some((body) => body.includes(text));

describe.concurrent("Stages side by side", { timeout: 120_000 }, () => {
  test("run two at once, and a free slot goes to the Job under way before a new one", async () => {
    const w = await world();
    scripts(w, 'status 10 3600; wait_for "go-$n"');
    w.ticket(1);
    w.ticket(2);
    w.ticket(3);
    const router = w.start();
    await polls(router, () => ran(w).length === 2);
    await router.poll();
    await router.poll();
    // Only two, and no Worker of the third Job yet. The two start side by side.
    expect(ran(w).sort()).toEqual(["build 1", "build 2"]);

    release(w, "go-1");
    await polls(router, () => ran(w).includes("build 3"));
    // Job 1 went through Verify, Review and Publish first.
    expect(ran(w).slice(2)).toEqual(["review 1", "build 3"]);
    expect(w.github.pulls.map((pull) => pull.head)).toEqual(["maromflow/1-ticket-1"]);
    release(w, "go-2");
    release(w, "go-3");
    await router.idle();
    await ticks(router, () => w.github.pulls.length === 3);
  });

  test("start one subscription Worker alone until a status line tells of the limits", async () => {
    const w = await world();
    scripts(w, 'wait_for "say-$n"; status 10 3600; wait_for "go-$n"');
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    // Whichever Job is ready first has its Worker. The other's script Stage runs; its Worker waits.
    const ready = () => [1, 2].every((issue) => report(w, issue, "Prepare: done"));
    await polls(router, () => ran(w).length === 1 && ready());
    await router.poll();
    await router.poll();
    expect(ran(w)).toHaveLength(1);
    const first = ran(w)[0]?.at(-1);

    // No poll is needed: the reading itself lets the next one start.
    release(w, `say-${first}`);
    await until(() => ran(w).length === 2);
    expect(ran(w).sort()).toEqual(["build 1", "build 2"]);
    expect(pace(w).fiveHour).toMatchObject({ used: 10 });
    for (const name of ["say-1", "say-2", "go-1", "go-2"]) release(w, name);
    await router.idle();
  });

  test("keep polling: an answer given while another Job's Stage runs is taken", async () => {
    const w = await world();
    scripts(
      w,
      `status 10 3600
if [ "$n" = 1 ] && [ ! -f "$BRIEF/owner.md" ]; then
echo '{"status":"blocked","summary":"Which colour?"}' > "$RESULT"; exit 0
fi
[ "$n" = 2 ] && wait_for go-2`,
    );
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    await polls(router, () => ran(w).includes("build 2"));
    await polls(router, () => w.gates().length === 1);
    await w.answer("retry blue");
    await polls(router, () => w.github.pulls.length === 1);
    expect(w.github.pulls[0]?.head).toBe("maromflow/1-ticket-1");
    expect(ran(w).filter((line) => line === "build 2")).toHaveLength(1);
    release(w, "go-2");
    await router.idle();
    await ticks(router, () => w.github.pulls.length === 2);
  });

  test("keep watching a pull request while a Build runs", async () => {
    const w = await world({ policy: { limits: { ciWaitMinutes: 0 } } });
    scripts(w, 'status 10 3600; [ "$n" = 2 ] && wait_for go-2');
    w.ticket(1);
    const router = w.start();
    await router.idle();
    w.ticket(2);
    await polls(router, () => ran(w).includes("build 2"));
    await polls(router, () => w.notices().length === 1);
    expect(ran(w).at(-1)).toBe("build 2");
    release(w, "go-2");
    await router.idle();
  });

  test("of one Job stop at its Gate while the other goes on", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    scripts(w, 'status 10 3600; [ "$n" = 1 ] && exit 7; wait_for "go-$n"');
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    await polls(router, () => w.gates().length === 1 && ran(w).includes("build 2"));
    release(w, "go-2");
    await router.idle();
    expect(w.github.pulls.map((pull) => pull.head)).toEqual(["maromflow/2-ticket-2"]);
    const gate = await w.gate();
    // The Gate shows what the Job used; none of it goes to GitHub.
    expect(gate.shown()).toContain("Job total\n");
    expect(gate.shown()).toContain("Cost: about $0.25 (estimate)");
    expect(gate.shown()).toContain("Attempts: 2, Escalations: 0");
    expect(w.reports(1).join()).not.toContain("Job total");
    expect(attempts(w, 1)).toEqual(["prepare 1 done", "build 1 failed"]);
  });

  test("send nothing while GitHub limits the App, and no running Worker is stopped", async () => {
    const w = await world();
    scripts(w, 'status 10 3600; wait_for "go-$n"');
    const matches = (request: string, body: Record<string, unknown>) =>
      request.endsWith("/issues/2/comments") && String(body.body).includes("Prepare");
    w.github.settings.outage = { status: 429, headers: { "retry-after": "600" }, matches };
    w.ticket(1);
    const router = w.start();
    await polls(router, () => ran(w).length === 1);
    w.ticket(2);
    await polls(router, () => router.log().includes("trying again later"));
    // Job 1's Build ends in the middle of the limit: its report waits.
    expect(w.terminals()[0]?.closed).toBe(false);
    const sent = w.github.writes.length;
    release(w, "go-1");
    await router.idle();
    expect(report(w, 1, "Build: done")).toBe(false);
    expect(w.github.writes).toHaveLength(sent);

    w.github.settings.outage = undefined;
    release(w, "go-2");
    await router.tick(600_000);
    await ticks(router, () => w.github.pulls.length === 2);
    expect(attempts(w, 1)[1]).toBe("build 1 done");
  });

  test("of two Jobs are never two Verify Stages", async () => {
    const w = await world();
    const verify = `d='${w.scripts}'; mkdir "$d/lock" || touch "$d/overlap"; echo x >> "$d/verifying"
      while [ ! -f "$d/verified" ]; do sleep 0.05; done; rmdir "$d/lock"`;
    w.onGitHub("main", { ".maromflow.json": JSON.stringify({ ...CONFIG, verify }) });
    scripts(w, "status 10 3600");
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    const verifying = () => {
      const file = join(w.scripts, "verifying");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
    };
    await polls(router, () => verifying() === 1 && ran(w).includes("build 2"));
    for (let poll = 0; poll < 4; poll++) await router.poll();
    expect(verifying()).toBe(1);
    release(w, "verified");
    await router.idle();
    await ticks(router, () => w.github.pulls.length === 2);
    expect(existsSync(join(w.scripts, "overlap"))).toBe(false);
  });

  test("keep to a lower number of the Policy", async () => {
    const w = await world({ policy: { limits: { stages: 1 } } });
    scripts(w, 'status 10 3600; wait_for "go-$n"');
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    await polls(router, () => ran(w).length === 1);
    await router.poll();
    await router.poll();
    expect(w.worktreeCreations()).toHaveLength(1);
    release(w, "go-1");
    release(w, "go-2");
    await router.idle();
  });
});

describe.concurrent("a Pace stop", { timeout: 120_000 }, () => {
  test("lets the running Worker finish and scripts run, also over a restart, then ends", async () => {
    const w = await world();
    scripts(w, '[ "$n" = 1 ] && { status 85 3600; wait_for go-1; }');
    w.ticket(1);
    const router = w.start();
    await polls(router, () => pace(w).stop !== undefined);
    expect(pace(w).stop).toMatchObject({ reason: "the 5-hour limit is at 85 %" });
    w.ticket(2);
    // Prepare is a script: it runs.
    await polls(router, () => report(w, 2, "Prepare: done"));
    release(w, "go-1");
    await router.idle();
    await router.tick();
    // Job 1's Build ended and its Verify ran; no Worker was started since.
    expect(report(w, 1, "Build: done")).toBe(true);
    expect(report(w, 1, "Verify: done")).toBe(true);
    expect(ran(w)).toEqual(["build 1"]);
    expect(router.log().split("Pace stop:")).toHaveLength(2);
    await router.stop();

    const next = w.start();
    await next.idle();
    expect(ran(w)).toEqual(["build 1"]);
    expect(pace(w).stop.until).toBeGreaterThan(Date.now());
    await next.tick(61 * 60_000);
    await ticks(next, () => w.github.pulls.length === 2);
    expect(pace(w)).not.toHaveProperty("stop");
    expect(next.log().split("Pace stop over")).toHaveLength(2);
  });

  test("of the week ends when the Pace line catches up", async () => {
    const w = await world();
    // 6 days of the week are left: the line is at about 14 %.
    const week = `echo "{\\"rate_limits\\":{\\"seven_day\\":{\\"used_percentage\\":26,\\"resets_at\\":$(($(date +%s)+518400))}}}" | sh -c "$STATUSLINE"`;
    scripts(w, week);
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(ran(w)).toEqual(["build 1"]);
    expect(pace(w).stop.reason).toContain("ahead of the Pace line");
    // The line reaches 16 % after some 3 hours.
    await router.tick(4 * 60 * 60_000);
    await ticks(router, () => w.github.pulls.length === 1);
  });

  test("of a limit hit holds every Job, over a restart, and counts no failure", async () => {
    const w = await world({ policy: { limits: { attempts: 1, limitWaitMinutes: 30 } } });
    scripts(w, '[ -f "$FAKE_SCRIPTS/hit" ] || { transcript; touch "$FAKE_SCRIPTS/hit"; exit 42; }');
    w.ticket(1);
    const router = w.start();
    await router.idle();
    w.ticket(2);
    await router.tick();
    await router.tick();
    expect(ran(w)).toEqual(["build 1"]);
    expect(report(w, 2, "Prepare: done")).toBe(true);
    await router.stop();

    const next = w.start();
    await next.idle();
    await next.tick();
    expect(ran(w)).toEqual(["build 1"]);
    await next.tick(30 * 60_000);
    await ticks(next, () => w.github.pulls.length === 2);
    expect(w.gates()).toEqual([]);
    expect(attempts(w, 1).slice(0, 3)).toEqual(["prepare 1 done", "build 1 limit", "build 2 done"]);
  });
});

describe.concurrent("the Ledger", { timeout: 120_000 }, () => {
  test("has one entry per attempt, and the Exit notice its total", async () => {
    const w = await world({ policy: { limits: { ciWaitMinutes: 0 } } });
    const both = "transcript; status 10 3600";
    scripts(w, both, both);
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(attempts(w, 1)).toEqual([
      "prepare 1 done",
      "build 1 done",
      "verify 1 done",
      "review 1 done",
      "publish 1 done",
    ]);
    const tokens = { input: 2000, output: 400, cacheRead: 60, cacheWrite: 0 };
    const [prepare, build] = ledger(w);
    expect(build).toMatchObject({ agent: "claude", model: "test-model", tokens });
    expect(build?.costEstimateUsd).toBe(0.25);
    expect(build?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(build?.endedAt ?? "")).toBeGreaterThan(0);
    for (const field of ["agent", "model", "tokens", "costEstimateUsd"]) {
      expect(prepare).not.toHaveProperty(field);
    }

    await ticks(router, () => w.notices().length === 1);
    await until(() => w.notices()[0]?.shown().includes("Nothing to answer") === true);
    const shown = w.notices()[0]?.shown();
    expect(shown).toContain(
      "Job total\nTokens: 4k in, 800 out\nCache: 120 read, 0 written\n" +
        "Cost: about $0.50 (estimate)\nTime: under a minute\nAttempts: 5, Escalations: 0\n",
    );
    expect(shown).not.toContain("Incomplete");
    const sent = [...w.reports(1), w.github.pulls[0]?.body].join("\n");
    expect(sent).not.toMatch(/Job total|Tokens|\$0\./);
  });

  test("keeps the attempts that a stop of the Router ends, two at once", async () => {
    const w = await world();
    scripts(w, 'transcript; status 10 3600; wait_for "go-$n"');
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    await polls(router, () => ran(w).length === 2);
    expect(await router.stop()).toBe(0);
    expect(router.log()).toContain("stopped");
    expect(w.terminals().map(({ closed }) => closed)).toEqual([true, true]);
    for (const job of [1, 2]) {
      expect(attempts(w, job)).toEqual(["prepare 1 done", "build 1 killed"]);
    }
    expect(ledger(w).at(-1)?.tokens).toMatchObject({ input: 2000 });

    release(w, "go-1");
    release(w, "go-2");
    await ticks(w.start(), () => w.github.pulls.length === 2);
    expect(attempts(w, 1).slice(1, 3)).toEqual(["build 1 killed", "build 2 done"]);
  });

  test("gets the attempt of a Router that was killed, once", async () => {
    const w = await world();
    scripts(w, 'transcript; status 10 3600; wait_for "go-$n"');
    w.ticket(1);
    const router = w.start();
    await polls(router, () => ran(w).length === 1);
    await router.stop("SIGKILL");
    release(w, "go-1");
    const next = w.start();
    await ticks(next, () => w.github.pulls.length === 1);
    expect(attempts(w, 1).slice(0, 3)).toEqual([
      "prepare 1 done",
      "build 1 killed",
      "build 2 done",
    ]);
    // Nobody saw it end.
    expect(ledger(w)[1]).toMatchObject({ durationMs: null, partial: true, agent: "claude" });
    await next.stop();
    const third = w.start();
    await third.idle();
    expect(ledger(w).filter((entry) => entry.stage === "build")).toHaveLength(2);
  });
});

describe.concurrent("claude-local", { timeout: 120_000 }, () => {
  const stages = {
    build: { model: "local-model", agent: "claude-local" },
    review: { model: "test-model" },
  };

  test("runs a Stage with the model at every alias, with no login and no cost", async () => {
    const { url } = await modelServer();
    const w = await world({ policy: { stages, claudeLocal: { url, contextTokens: 32_000 } } });
    scripts(w, 'env > "$OUT/env"; cp "$BRIEF/../control/settings.json" "$OUT/"; transcript');
    w.ticket(1);
    await ticks(w.start(), () => w.github.pulls.length === 1);

    const [build, review] = w.terminals();
    const launch = build?.launch as unknown as Record<string, unknown>;
    expect(launch).not.toHaveProperty("login");
    expect(launch.api).toMatchObject({ host: new URL(url).host, plain: true });
    expect(review?.launch).toHaveProperty("login.credentialEnv", "CLAUDE_CODE_OAUTH_TOKEN");
    const out = (name: string) =>
      readFileSync(join(build?.launch.stageDir as string, "out", name), "utf8");
    const env = out("env").split("\n");
    for (const name of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]) {
      expect(env).toContain(`${name}=local-model`);
    }
    expect(env).toContain(`ANTHROPIC_BASE_URL=${url}`);
    expect(env).toContain("CLAUDE_CODE_MAX_CONTEXT_TOKENS=32000");
    expect(env).toContain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1");
    expect(JSON.parse(out("settings.json"))).not.toHaveProperty("statusLine");

    const entry = ledger(w).find(({ stage }) => stage === "build");
    expect(entry).toMatchObject({ agent: "claude-local", model: "local-model" });
    expect(entry?.tokens).toMatchObject({ input: 2000 });
    expect(entry).not.toHaveProperty("costEstimateUsd");
  });

  test("runs one Worker at a time, and also in a Pace stop", async () => {
    const { url } = await modelServer();
    const w = await world({ policy: { stages, claudeLocal: { url } } });
    // The Review of Job 1 reads 95 %. A Build writes what it likes: it gives no reading.
    scripts(w, 'status 99 3600; [ "$n" = 1 ] || wait_for "go-$n"', "status 95 3600");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(pace(w).stop.reason).toContain("5-hour limit is at 95 %");
    w.ticket(2);
    w.ticket(3);
    // Whichever of the two is ready first has the one place for claude-local.
    const later = () => ran(w).slice(2);
    const ready = () => [2, 3].every((issue) => report(w, issue, "Prepare: done"));
    await polls(router, () => later().length === 1 && ready());
    await router.poll();
    await router.poll();
    expect(later()).toHaveLength(1);
    release(w, `go-${later()[0]?.at(-1)}`);
    await polls(router, () => later().length === 2);
    release(w, "go-2");
    release(w, "go-3");
    await router.idle();
    // Their Reviews, on the subscription, wait.
    expect(ran(w).sort()).toEqual(["build 1", "build 2", "build 3", "review 1"]);
  });

  test("waits while its server does not answer, says so once, and counts nothing", async () => {
    const model = await modelServer();
    model.up = false;
    const claudeLocal = { url: model.url };
    const w = await world({ policy: { stages, claudeLocal, limits: { attempts: 1 } } });
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await router.tick();
    await router.tick();
    expect(w.terminals()).toEqual([]);
    expect(w.gates()).toEqual([]);
    expect(router.log().split("nothing answers at")).toHaveLength(2);

    model.up = true;
    await router.tick();
    await ticks(router, () => w.github.pulls.length === 1);
  });

  test("that says it is rate limited has failed, like any error", async () => {
    const { url } = await modelServer();
    const claudeLocal = { url };
    const w = await world({ policy: { stages, claudeLocal, limits: { attempts: 1 } } });
    scripts(w, "exit 42");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await ticks(router, gated(w));
    expect(attempts(w, 1)).toEqual(["prepare 1 done", "build 1 failed"]);
    expect(router.log()).not.toContain("Pace stop");
  });
});

describe("the Policy", () => {
  test.each([
    [{ stages: { build: { model: "m", agent: "codex" } } }, '"stages.build.agent" must be'],
    [{ stages: { build: { model: "m", agent: "claude-local" } } }, 'needs "claudeLocal"'],
    [{ claudeLocal: { url: "http://10.0.0.5:1234" } }, '"claudeLocal.url" must be'],
    [{ claudeLocal: { url: "https://api.anthropic.com" } }, '"claudeLocal.url" must be'],
    [{ claudeLocal: { url: "http://127.0.0.1.example.com:1" } }, '"claudeLocal.url" must be'],
    [{ claudeLocal: { url: "http://localhost:99999" } }, '"claudeLocal.url" has no such port'],
    [{ limits: { stages: 0 } }, '"limits.stages" must be'],
    [{ limits: { fiveHourStopPercent: 101 } }, '"limits.fiveHourStopPercent" is a percentage'],
  ])("refuses %j", async (policy, problem) => {
    const w = await world({ policy });
    const router = w.start();
    expect(await router.exited).toBe(2);
    expect(router.log()).toContain(problem);
  });
});
