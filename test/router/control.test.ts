// The human's control of a running Job: Hold by label, `maromflow stop` and `maromflow status`
// through the real command, and what a closed issue does.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { Entry } from "../../src/router/ledger.ts";
import { hostGit } from "../fake-github/server.ts";
import { processesWith } from "../worker/fixture.ts";
import { notified, type Router, result, started, state, ticks, workers } from "./watching.ts";
import { CONFIG, ENTRY, OWNER, removeWorlds, until, WORK, type World, world } from "./world.ts";

afterAll(removeWorlds);

const MINUTES = 60_000;

/** A Worker that says it runs, and waits to be released. A Review finds nothing. */
const waits = (issue = "*") => `
# A reading of the limits, without which one Worker runs at a time.
echo "{\\"rate_limits\\":{\\"five_hour\\":{\\"used_percentage\\":1,\\"resets_at\\":$(($(date +%s)+3600))}}}" |
  sh -c "$STATUSLINE"
n=$(sed -n '1s/^# Issue #\\([0-9]*\\).*/\\1/p' "$BRIEF/issue.md")
case "$n" in ${issue}) touch "$FAKE_SCRIPTS/running-$n"; while [ ! -f "$FAKE_SCRIPTS/go-$n" ]; do sleep 0.05; done;; esac
${WORK}`;
const running =
  (w: World, issue = 1) =>
  () =>
    existsSync(join(w.scripts, `running-${issue}`));
const release = (w: World, issue = 1) => writeFileSync(join(w.scripts, `go-${issue}`), "");

const jobOf = (w: World, issue: number) =>
  JSON.parse(readFileSync(join(w.configDir, "jobs", String(issue), "state.json"), "utf8"));
const attempts = (w: World): string[] =>
  readFileSync(join(w.configDir, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Entry)
    .map(({ job, stage, attempt, outcome }) => `${job} ${stage} ${attempt} ${outcome}`);
const held =
  (w: World, issue = 1) =>
  () =>
    jobOf(w, issue).hold !== undefined;
const unlabelled = (w: World) => w.github.writes.filter((write) => write.startsWith("unlabel"));
/** Processes of any Stage of the Job. */
const left = (w: World, issue = 1) =>
  processesWith(`MAROMFLOW_STAGE=${join(w.configDir, "jobs", String(issue), "stages")}`);

/**
 * Polls, also while Stages run, until `done`. The clock is moved again and again: a Router that is
 * under load can be in a poll as it is moved, which then starts no next one.
 */
async function polls(router: Router, done: () => boolean | undefined) {
  for (let poll = 0; !done(); poll++) {
    if (poll > 200) throw new Error("waited too long");
    await router.poll(2 * MINUTES);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** How often GitHub was asked for the issue of #1 alone. */
const looks = (w: World) =>
  w.github.requests.filter(({ path }) => path.endsWith("/issues/1")).length;

/** A Router whose Build of #1 waits. */
async function building(options: Parameters<typeof world>[0] = {}) {
  const w = await world(options);
  w.script(waits());
  w.ticket(1);
  const router = w.start();
  await polls(router, running(w));
  return { w, router };
}

/** The label put on anew, once the old one is off, which ends a Hold. */
async function again(w: World, router: Router, done: () => boolean | undefined) {
  await until(() => jobOf(w, 1).hold?.labelledAt !== undefined);
  await until(() => !w.github.issue(1).labels.includes(ENTRY));
  w.script(WORK);
  w.github.label(1, ENTRY);
  await ticks(router, done);
}

describe.concurrent("maromflow stop", { timeout: 120_000 }, () => {
  test("ends the Worker at once, removes the label and puts the Job on Hold", async () => {
    const { w, router } = await building();
    const said = await w.cli("stop", "1");
    expect(said).toMatchObject({ code: 0 });
    expect(said.out).toContain("#1 is on Hold");
    expect(jobOf(w, 1)).toMatchObject({ status: "open", stage: "build", failures: 0 });
    expect(left(w)).toEqual([]);
    expect(w.terminals()[0]?.closed).toBe(true);
    await until(() => unlabelled(w).length === 1);
    await until(() => router.log().includes("#1: on Hold: stopped"));
    expect(attempts(w)).toEqual(["1 prepare 1 done", "1 build 1 killed"]);
    for (let tick = 0; tick < 3; tick++) await router.tick(2 * MINUTES);
    expect(w.terminals()).toHaveLength(1);
    expect(w.github.pulls).toEqual([]);

    await again(w, router, () => w.github.pulls.length === 1);
    expect(attempts(w)).toContain("1 build 2 done");
  });

  test("leaves the other Jobs alone", async () => {
    const w = await world();
    w.script(waits());
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    await polls(router, () => running(w, 1)() && running(w, 2)());
    expect((await w.cli("stop", "#1")).code).toBe(0);
    expect(left(w, 2)).not.toEqual([]);
    release(w, 2);
    await router.idle();
    await ticks(router, () => w.github.pulls.length === 1);
    expect(w.github.pulls[0]?.head).toBe("maromflow/2-ticket-2");
    expect(jobOf(w, 1).hold).toBeDefined();
  });

  test("says that a Job is on Hold already, is over, or is unknown", async () => {
    const { w, router } = await building();
    await w.cli("stop", "1");
    const twice = await w.cli("stop", "1");
    expect(twice.code).toBe(0);
    expect(twice.out).toContain("already");
    await router.tick(2 * MINUTES);
    expect(unlabelled(w)).toHaveLength(1);
    const unknown = await w.cli("stop", "7");
    expect(unknown.code).toBe(1);
    expect(unknown.out).toContain("no Job for #7");
    expect(existsSync(join(w.configDir, "jobs", "7"))).toBe(false);
    expect((await w.cli("stop", "one")).code).toBe(2);
    expect((await w.cli("stop")).code).toBe(2);

    // Stopped, so that it saves nothing over what is written here.
    await router.stop();
    const file = join(w.configDir, "jobs", "1", "state.json");
    writeFileSync(file, JSON.stringify({ ...jobOf(w, 1), status: "done" }));
    const over = await w.cli("stop", "1");
    expect(over.code).toBe(1);
    expect(over.out).toContain("is over");
  });

  test("waits for the next start without a Router, which leaves nothing running", async () => {
    const { w, router } = await building();
    await router.stop("SIGKILL");
    expect(left(w)).not.toEqual([]);
    const said = await w.cli("stop", "1");
    expect(said.code).toBe(0);
    expect(said.out).toContain("No Router runs");
    expect(jobOf(w, 1).hold).toBeUndefined();

    const next = w.start();
    await next.idle();
    expect(left(w)).toEqual([]);
    expect(jobOf(w, 1).hold).toBeDefined();
    expect(w.terminals()).toHaveLength(1);
    expect(attempts(w)).toEqual(["1 prepare 1 done", "1 build 1 killed"]);
    expect(unlabelled(w)).toHaveLength(1);
  });

  test("is seen while Orca is closed", async () => {
    const { w, router } = await building();
    w.orcaClosed(true);
    expect((await w.cli("stop", "1")).out).toContain("#1 is on Hold");
    expect(left(w)).toEqual([]);
    expect(unlabelled(w)).toEqual([]);
    w.orcaClosed(false);
    await ticks(router, () => unlabelled(w).length === 1);
  });

  test("is seen while a limit of GitHub is waited out", async () => {
    const { w, router } = await building();
    const matches = (request: string) => request.startsWith("GET");
    w.github.settings.outage = { status: 429, headers: { "retry-after": "3600" }, matches };
    await router.poll(2 * MINUTES);
    expect((await w.cli("stop", "1")).out).toContain("#1 is on Hold");
    expect(left(w)).toEqual([]);
    w.github.settings.outage = undefined;
    await ticks(router, () => unlabelled(w).length === 1, 5);
  });

  test("does not let the label that is yet to come off resume the Job", async () => {
    const { w, router } = await building();
    const matches = (request: string) => request.startsWith("DELETE");
    w.github.settings.outage = { status: 502, matches };
    await w.cli("stop", "1");
    for (let tick = 0; tick < 3; tick++) await router.tick(60 * MINUTES);
    expect(w.github.issue(1).labels).toEqual([ENTRY]);
    expect(jobOf(w, 1).hold).toBeDefined();
    expect(w.terminals()).toHaveLength(1);
    w.github.settings.outage = undefined;
    await ticks(router, () => unlabelled(w).length === 1);
    await again(w, router, () => w.github.pulls.length === 1);
  });

  test("puts a Gate away, which comes back when the label does", async () => {
    const question = { question: "Which?", options: ["A", "B"], recommended: 1, why: "First." };
    const w = await world();
    w.script(result({ status: "blocked", summary: "Which?", question }));
    w.ticket(1);
    const router = w.start();
    await router.idle();
    const first = await w.gate();
    expect((await w.cli("stop", "1")).code).toBe(0);
    expect(first.closed()).toBe(true);
    await router.tick(2 * MINUTES);
    expect(jobOf(w, 1).gate).toBeUndefined();
    w.github.label(1, ENTRY);
    await ticks(router, () => w.gates().length === 2);
    expect((await w.gate(2)).shown()).toContain("Which?");
    expect(w.terminals()).toHaveLength(1);
  });

  test("ends the hold of a failure Gate as its retry does", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script("exit 7");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await ticks(router, () => jobOf(w, 1).gate !== undefined);
    await w.cli("stop", "1");
    await again(w, router, () => w.github.pulls.length === 1);
  });

  test("ends the Worker at once while Orca hangs", async () => {
    const { w, router } = await building();
    writeFileSync(join(w.orcaDir, "hang-show"), "");
    await until(() => existsSync(join(w.orcaDir, "hung")));
    const asked = Date.now();
    const said = w.cli("stop", "1");
    await until(() => left(w).length === 0);
    expect(Date.now() - asked).toBeLessThan(10_000);
    await router.stop("SIGKILL");
    await said;
  });

  test("starts no work of a Stage once it is to stop", async () => {
    const w = await world();
    const repo = `GET /api/repos/${w.github.repository}`;
    let asked = 0;
    let answer = () => {};
    w.github.settings.hold = (request) => {
      // The poll reads the Repo config first, and then the Stage reads it anew.
      if (request !== repo || ++asked !== 2) return;
      return new Promise<void>((done) => {
        answer = done;
      });
    };
    w.ticket(1);
    const router = w.start();
    await until(() => asked === 2);
    const said = w.cli("stop", "1");
    await new Promise((done) => setTimeout(done, 1500));
    answer();
    expect((await said).out).toContain("#1 is on Hold");
    await router.idle();
    expect(w.worktreeCreations()).toEqual([]);
    expect(existsSync(join(w.configDir, "ledger.jsonl"))).toBe(false);
  });

  test.each([
    ["before the push", "GET", "/git/ref/heads/maromflow/", 0],
    ["between the push and the pull request", "GET", "/pulls?", 1],
  ])("sends no more of Publish, %s", async (_, method, part, pushed) => {
    const w = await world();
    let answer = () => {};
    let reached = false;
    const pushes = () => w.github.writes.filter((write) => write.startsWith("push")).length;
    w.github.settings.hold = (request) => {
      // The first such request after Review is Publish's.
      const publishing = w.reports(1).join().includes("Review: done");
      if (reached || !publishing || !request.startsWith(method) || !request.includes(part)) return;
      reached = true;
      return new Promise<void>((done) => {
        answer = done;
      });
    };
    w.ticket(1);
    const router = w.start();
    await polls(router, () => reached);
    const said = w.cli("stop", "1");
    await new Promise((done) => setTimeout(done, 1500));
    answer();
    expect((await said).out).toContain("#1 is on Hold");
    await router.tick(2 * MINUTES);
    expect(pushes()).toBe(pushed);
    expect(w.github.pulls).toEqual([]);

    await again(w, router, () => w.reports(1).join().includes("Publish: done"));
    expect(pushes()).toBe(1);
    expect(w.github.pulls).toHaveLength(1);
  });

  test.each([
    ["the first Publish", "work.txt"],
    ["a Publish of Watch", "fixed.txt"],
  ])("sets no label after the write under way, in %s", async (_, path) => {
    const w = await world({
      repoConfig: { ...CONFIG, risk: { label: "risky", paths: [path] } },
      policy: { limits: { ciWaitMinutes: 0 } },
    });
    w.script(workers());
    w.github.repoLabels.add("risky");
    let answer = () => {};
    let reached = false;
    const first = path === "work.txt";
    w.github.settings.hold = (request) => {
      // What the Outbox reads of the label, right before it sets it.
      if (reached || !request.endsWith("/labels/risky")) return;
      reached = true;
      return new Promise<void>((done) => {
        answer = done;
      });
    };
    w.ticket(1);
    const router = w.start();
    if (!first) {
      await router.idle();
      w.github.addComment(w.github.pulls[0]?.number as number, OWNER, "Change it.");
    }
    await polls(router, () => reached);
    const said = w.cli("stop", "1");
    await new Promise((done) => setTimeout(done, 1500));
    answer();
    await said;
    const labels = () => w.github.pulls[0]?.labels ?? [];
    expect(labels()).toEqual([]);
    await again(w, router, () => labels().includes("risky"));
    expect(w.github.pulls).toHaveLength(1);
    if (first) await ticks(router, () => w.reports(1).join().includes("Draft pull request:"));
  });

  test("lets the reply that is under way finish, and starts no next one", async () => {
    const { w, router, pull } = await started();
    const threads = [1, 2].map(() => w.github.addThread(pull.number, OWNER));
    let answer = () => {};
    let reached = false;
    w.github.settings.hold = (request) => {
      if (reached || !request.startsWith("POST") || !request.endsWith("/replies")) return;
      reached = true;
      return new Promise<void>((done) => {
        answer = done;
      });
    };
    await polls(router, () => reached);
    const said = w.cli("stop", "1");
    await new Promise((done) => setTimeout(done, 1500));
    answer();
    await said;
    await router.tick(2 * MINUTES);
    const replies = () => threads.map((thread) => thread.comments.length - 1);
    expect(replies()).toEqual([1, 0]);
    await again(w, router, () => threads.every((thread) => thread.resolved));
    expect(replies()).toEqual([1, 1]);
  });

  test("waits for a full poll when it cannot be carried out, and says so once", async () => {
    const w = await world();
    w.script("exit 42");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    // A folder in the request's place cannot be removed, so carrying it out fails each time.
    mkdirSync(join(w.configDir, "jobs", "1", "stop-request"));
    await until(() => router.log().includes("trying to stop it again later"));
    // The poll that follows the first try ends first.
    await new Promise((done) => setTimeout(done, 2000));
    const requests = w.github.requests.length;
    await new Promise((done) => setTimeout(done, 2500));
    expect(w.github.requests.length - requests).toBeLessThan(10);
    await router.tick(2 * MINUTES);
    await router.tick(2 * MINUTES);
    expect(router.log().split("trying to stop it again later")).toHaveLength(2);
  });

  test("ends the Verify command", async () => {
    const w = await world();
    const file = (name: string) => `'${join(w.scripts, name)}'`;
    const verify = `touch ${file("running-1")}; [ -f ${file("go-1")} ] || sleep 1000`;
    w.onGitHub("main", { ".maromflow.json": JSON.stringify({ ...CONFIG, verify }) });
    w.ticket(1);
    const router = w.start();
    await polls(router, running(w));
    await w.cli("stop", "1");
    expect(left(w)).toEqual([]);
    expect(attempts(w).at(-1)).toBe("1 verify 1 killed");
    release(w);
    await again(w, router, () => w.github.pulls.length === 1);
    expect(jobOf(w, 1).verifyFailures ?? 0).toBe(0);
  });

  test("finishes the write of Publish that is under way", async () => {
    const w = await world();
    let answer = () => {};
    let reached = false;
    w.github.settings.hold = (request) => {
      if (reached || request !== `POST /api/repos/${w.github.repository}/pulls`) return;
      reached = true;
      return new Promise<void>((done) => {
        answer = done;
      });
    };
    w.ticket(1);
    const router = w.start();
    await polls(router, () => reached);
    const stop = w.cli("stop", "1");
    await new Promise((done) => setTimeout(done, 1500));
    expect(jobOf(w, 1).hold).toBeUndefined();
    answer();
    expect((await stop).out).toContain("#1 is on Hold");
    await router.tick(2 * MINUTES);
    expect(w.github.pulls).toHaveLength(1);
    expect(w.reports(1).join()).not.toContain("Publish: done");

    w.github.label(1, ENTRY);
    await ticks(router, () => w.reports(1).join().includes("Publish: done"));
    expect(w.github.pulls).toHaveLength(1);
  });

  test("ends the fix Worker of Watch, and resumes its round", async () => {
    const fix = waits();
    const { w, router, pull } = await started({ fix });
    w.github.addComment(pull.number, OWNER, "Change it.");
    await polls(router, running(w));
    await w.cli("stop", "1");
    expect(left(w)).toEqual([]);
    expect(jobOf(w, 1)).toMatchObject({ stage: "fix", hold: { by: "stop" } });
    w.script(workers());
    await until(() => unlabelled(w).length === 1);
    w.github.label(1, ENTRY);
    await ticks(
      router,
      () => w.github.writes.filter((write) => write.startsWith("push")).length === 2,
    );
  });

  test("holds a Job that is only watched", async () => {
    const { w, router, pull } = await started();
    await ticks(router, notified(w));
    expect((await w.cli("stop", "1")).out).toContain("#1 is on Hold");
    await router.tick(2 * MINUTES);
    w.github.addComment(pull.number, OWNER, "Change it.");
    for (let tick = 0; tick < 3; tick++) await router.tick(2 * MINUTES);
    expect(w.terminals()).toHaveLength(2);
  });

  test("stops a Job that waits for a slot", async () => {
    const question = { question: "Which?", options: ["A", "B"], recommended: 1, why: "First." };
    const w = await world({ policy: { limits: { stages: 1 } } });
    w.script(result({ status: "blocked", summary: "Which?", question }));
    w.ticket(2);
    const router = w.start();
    await router.idle();
    await w.gate();
    w.script(waits("1"));
    w.ticket(1);
    await router.poll(2 * MINUTES);
    await polls(router, running(w));
    // Answered, #2 wants the one slot that #1 has.
    await w.answer("1");
    await router.poll(2000);
    await until(() => jobOf(w, 2).gate === undefined);
    expect((await w.cli("stop", "2")).out).toContain("#2 is on Hold");
    expect(left(w)).not.toEqual([]);
    release(w);
    await polls(router, () => w.github.pulls.length === 1);
    expect(w.github.pulls[0]?.head).toBe("maromflow/1-ticket-1");
    expect(jobOf(w, 2).hold).toBeDefined();
  });

  test("stops a Job that waits out a usage limit, which then starts no Worker", async () => {
    const w = await world();
    w.script("exit 42");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await w.cli("stop", "1");
    await until(() => unlabelled(w).length === 1);
    for (let tick = 0; tick < 3; tick++) await router.tick(60 * MINUTES);
    expect(w.terminals()).toHaveLength(1);
  });

  test("stops a Job that waits to retry", async () => {
    const w = await world();
    const matches = (request: string, body: Record<string, unknown>) =>
      request.endsWith("/comments") && String(body.body).includes("Build: done");
    w.github.settings.outage = { status: 502, matches };
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(jobOf(w, 1).notBefore).toBeDefined();
    await w.cli("stop", "1");
    expect(jobOf(w, 1).notBefore).toBeUndefined();
    w.github.settings.outage = undefined;
    await again(w, router, () => w.github.pulls.length === 1);
    expect(attempts(w).filter((line) => line.includes("build"))).toEqual(["1 build 1 done"]);
  });

  test("is finished by the next Router after a kill in the middle of it", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script("exit 7");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await ticks(router, () => jobOf(w, 1).gate !== undefined);
    const gate = await w.gate();
    writeFileSync(join(w.orcaDir, "slow-close"), "");
    const asked = w.cli("stop", "1");
    await until(() => existsSync(join(w.orcaDir, "closing")));
    await router.stop("SIGKILL");
    expect((await asked).out).toContain("No Router runs");

    const next = w.start();
    await next.idle();
    await until(() => gate.closed());
    expect(existsSync(join(w.configDir, "jobs", "1", "stop-request"))).toBe(false);
    await ticks(next, () => unlabelled(w).length === 1);
    await again(w, next, () => w.github.pulls.length === 1);
  });
});

describe.concurrent("a removed entry label", { timeout: 120_000 }, () => {
  test("lets the Stage finish, then holds the Job until it is back", async () => {
    const { w, router } = await building();
    w.github.unlabel(1, ENTRY);
    await router.poll(2 * MINUTES);
    expect(jobOf(w, 1).hold).toBeUndefined();
    release(w);
    await polls(router, held(w));
    expect(jobOf(w, 1)).toMatchObject({ stage: "verify", hold: { by: "label" } });
    expect(router.log()).toContain("#1: on Hold");
    for (let tick = 0; tick < 2; tick++) await router.tick(2 * MINUTES);
    expect(w.terminals()).toHaveLength(1);
    const status = await w.cli("status");
    expect(status.out.replaceAll("\n", " ")).toContain("Hold (label removed)");

    w.github.label(1, ENTRY);
    await ticks(router, () => w.github.pulls.length === 1);
    expect(attempts(w)).toContain("1 verify 1 done");
    expect(attempts(w).filter((line) => line.includes("build"))).toEqual(["1 build 1 done"]);
  });

  test("changes nothing when it is back before the Stage ends", async () => {
    const { w, router } = await building();
    w.github.unlabel(1, ENTRY);
    await router.poll(2 * MINUTES);
    w.github.label(1, ENTRY);
    release(w);
    await polls(router, () => w.github.pulls.length === 1);
    expect(jobOf(w, 1).hold).toBeUndefined();
  });

  test("leaves a Gate that is open answerable", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script("exit 7");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await ticks(router, () => jobOf(w, 1).gate !== undefined);
    w.github.unlabel(1, ENTRY);
    await router.tick(2 * MINUTES);
    expect(jobOf(w, 1).hold).toBeUndefined();
    await w.answer("retry");
    await ticks(router, held(w));
    expect(w.terminals()).toHaveLength(1);
    await again(w, router, () => w.github.pulls.length === 1);
  });
});

describe.concurrent("a closed issue", { timeout: 120_000 }, () => {
  const stateOfGit = (w: World) => ({
    branches: hostGit(w.checkout, "branch", "--list", "maromflow/*"),
    worktrees: hostGit(w.checkout, "worktree", "list"),
  });

  test.each(["closed", 404, 410, 301] as const)(
    "(%s) drops the Job and ends its Worker, and keeps worktree and branch",
    async (how) => {
      const { w, router } = await building();
      if (how === "closed") w.github.issue(1).state = "closed";
      else Object.assign(w.github.issue(1), { state: "closed", gone: how });
      await polls(router, () => jobOf(w, 1).status === "stopped");
      expect(left(w)).toEqual([]);
      expect(w.terminals()[0]?.closed).toBe(true);
      expect(attempts(w).at(-1)).toBe("1 build 1 killed");
      const git = stateOfGit(w);
      expect(git.branches).toContain("maromflow/1-ticket-1");
      expect(git.worktrees).toContain("1-ticket-1");
      expect(w.reports(1).join().includes("Job is dropped")).toBe(how === "closed");
      expect(existsSync(join(w.configDir, "jobs", "1", "cache"))).toBe(false);
    },
  );

  test("takes one answer that the issue is gone for none", async () => {
    const { w, router } = await building();
    const issue = w.github.issue(1);
    for (let time = 0; time < 2; time++) {
      let seen = looks(w);
      Object.assign(issue, { state: "closed", gone: 404 });
      await polls(router, () => looks(w) > seen);
      expect(left(w)).not.toEqual([]);
      delete issue.gone;
      issue.state = "open";
      seen = looks(w);
      // The label is off, so that the issue is asked for again, and found.
      w.github.unlabel(1, ENTRY);
      await polls(router, () => looks(w) > seen);
      w.github.label(1, ENTRY);
    }
    expect(jobOf(w, 1).status).toBe("open");
    release(w);
    await polls(router, () => w.github.pulls.length === 1);
  });

  test("is not taken for gone while the repository does not answer", async () => {
    const { w, router } = await building();
    const repo = `/repos/${w.github.repository}`;
    let asked = 0;
    let refused = 0;
    let armed = false;
    const matches = (request: string) => {
      if (request.endsWith(`${repo}/issues/1`) && ++asked >= 2) armed = true;
      if (!request.endsWith(repo) || !armed) return false;
      armed = false;
      refused++;
      return true;
    };
    w.github.settings.outage = { status: 404, matches };
    w.github.unlabel(1, ENTRY);
    Object.assign(w.github.issue(1), { gone: 404 });
    await polls(router, () => refused >= 2);
    expect(jobOf(w, 1).status).toBe("open");
    expect(left(w)).not.toEqual([]);
  });

  test("closes the Gate, and the Job stays dropped when the issue opens again", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script("exit 7");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await ticks(router, () => jobOf(w, 1).gate !== undefined);
    const gate = await w.gate();
    w.github.issue(1).state = "closed";
    await router.tick(2 * MINUTES);
    await until(() => jobOf(w, 1).ending === undefined && gate.closed());
    expect(jobOf(w, 1).status).toBe("stopped");
    w.github.issue(1).state = "open";
    w.script(WORK);
    for (let tick = 0; tick < 3; tick++) await router.tick(2 * MINUTES);
    expect(w.terminals()).toHaveLength(1);
  });

  test("is not assumed from an outage or a refusal", async () => {
    const { w, router } = await building();
    w.github.unlabel(1, ENTRY);
    for (const status of [502, 403, 401]) {
      const matches = (request: string) => request.endsWith("/issues/1");
      w.github.settings.outage = { status, matches };
      await router.poll(2 * MINUTES);
      await router.poll(2 * MINUTES);
      expect(jobOf(w, 1).status).toBe("open");
      expect(left(w)).not.toEqual([]);
    }
    w.github.settings.outage = undefined;
    release(w);
    await polls(router, held(w));
  });

  test("drops a Job whose pull request is open, and keeps that", async () => {
    const { w, router, pull } = await started();
    await ticks(router, notified(w));
    w.github.issue(1).state = "closed";
    await ticks(router, () => state(w).status === "stopped");
    expect(w.notices()[0]?.closed()).toBe(true);
    expect(pull.state).toBe("open");
    expect(stateOfGit(w).worktrees).toContain("1-ticket-1");
  });

  test("is finished once by the next Router, after a kill in the middle of it", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script("exit 7");
    w.ticket(1);
    const router = w.start();
    await router.idle();
    await ticks(router, () => jobOf(w, 1).gate !== undefined);
    const gate = await w.gate();
    w.github.issue(1).state = "closed";
    writeFileSync(join(w.orcaDir, "slow-close"), "");
    router.advance(2 * MINUTES);
    await until(() => existsSync(join(w.orcaDir, "closing")));
    await router.stop("SIGKILL");
    expect(jobOf(w, 1).ending).toBeDefined();

    const next = w.start();
    await next.idle();
    await ticks(next, () => jobOf(w, 1).ending === undefined);
    await until(() => gate.closed());
    expect(w.reports(1).filter((body) => body.includes("Job is dropped"))).toHaveLength(1);
    expect(existsSync(join(w.configDir, "jobs", "1", "cache"))).toBe(false);
  });
});

describe.concurrent("maromflow status", { timeout: 120_000 }, () => {
  /** All but the link of a pull request, which stays whole. */
  const narrow = (text: string) =>
    text.split("\n").every((line) => [...line].length <= 40 || line.startsWith("http"));

  test("shows the Router, each open Job and what it waits for, on 40 columns", async () => {
    const title = `Make the widget \u001b[31mred\u001b[0m and \u202eblue, ${"very ".repeat(30)}long`;
    const w = await world({ policy: { limits: { stages: 1 } } });
    w.script(waits("1"));
    w.ticket(1, { title });
    w.ticket(2);
    const router = w.start();
    await polls(router, running(w));
    const { code, out } = await w.cli("status");
    expect(code).toBe(0);
    expect(out).toContain("Router: running");
    expect(out).toContain("#1\n| Make the widget red and blue");
    expect(out).toContain("Build, attempt 1\nsince ");
    expect(out).toContain("Running.");
    expect([...out].some((char) => char === "\u001b" || char === "\u202e")).toBe(false);
    expect(narrow(out)).toBe(true);
    await router.stop();

    const after = await w.cli("status");
    expect(after.out).toContain("Router: not running");
    expect(after.out).toContain("Waits for the Router.");
  });

  test("shows a Gate, a Hold, a Pace stop, a stop that is asked for and the link", async () => {
    const { w, router, pull } = await started();
    await ticks(router, notified(w));
    await router.stop();
    const jobs = join(w.configDir, "jobs");
    const add = (issue: number, job: object) => {
      mkdirSync(join(jobs, String(issue)), { recursive: true });
      const base = { issue, branch: "b", base: "main", status: "open", stage: "build" };
      writeFileSync(join(jobs, String(issue), "state.json"), JSON.stringify({ ...base, ...job }));
    };
    add(2, { attempt: 1, failures: 0, gate: { kind: "business-question", stage: "build" } });
    add(3, { hold: { stage: "build", by: "gate", label: ENTRY } });
    add(4, { notBefore: Date.now() + 60 * MINUTES });
    add(5, { status: "done" });
    writeFileSync(join(jobs, "4", "stop-request"), "");
    mkdirSync(join(jobs, "6"));
    writeFileSync(join(jobs, "6", "state.json"), "{ half");
    const until = new Date(2031, 2, 4, 5, 6).getTime();
    const stop = { reason: "the 5-hour limit is at 85 %", until };
    writeFileSync(join(w.configDir, "pace.json"), JSON.stringify({ stop }));

    const before = statSync(join(jobs, "1", "state.json")).mtimeMs;
    const { out } = await w.cli("status");
    const one = out.replaceAll("\n", " ");
    expect(one).toContain("Pace stop: the 5-hour limit is at 85 % until 2031-03-04 05:06");
    expect(pull.html_url.length).toBeGreaterThan(40);
    expect(out.split("\n")).toContain(pull.html_url);
    expect(one).toContain("Gate: business question. Answer it in Orca.");
    expect(one).toContain(`To end it, put the label ${ENTRY} on the issue again.`);
    expect(one).toContain("Stop requested.");
    expect(out).toContain("#6: its state cannot be read");
    expect(out).not.toContain("#5");
    expect(narrow(out)).toBe(true);
    expect(statSync(join(jobs, "1", "state.json")).mtimeMs).toBe(before);
    expect(existsSync(join(jobs, "4", "stop-request"))).toBe(true);
  });

  test("shows the attempt of the Gate's own Stage, and what claude-local waits for", async () => {
    const w = await world();
    // Asleep before there is anything to poll: it is only there to be seen running.
    const router = w.start();
    await router.idle();
    const add = (issue: number, job: object) => {
      mkdirSync(join(w.configDir, "jobs", String(issue)), { recursive: true });
      const base = { issue, branch: "b", base: "main", status: "open", failures: 0 };
      const file = join(w.configDir, "jobs", String(issue), "state.json");
      writeFileSync(file, JSON.stringify({ ...base, ...job }));
    };
    const gate = { kind: "outbound-text", stage: "build", attempt: 3 };
    add(1, { stage: "verify", attempt: 0, gate });
    add(2, { stage: "fix", attempt: 0, runs: { verify: 2 }, hold: { stage: "verify" } });
    add(3, { stage: "build", attempt: 0, agent: "claude-local" });
    add(4, { stage: "build", attempt: 0, agent: "claude" });
    const stop = { reason: "the 5-hour limit is at 85 %", until: Date.now() + 60 * MINUTES };
    writeFileSync(join(w.configDir, "pace.json"), JSON.stringify({ stop }));
    const { out } = await w.cli("status");
    const job = (issue: number) =>
      out
        .split("\n\n")
        .find((part) => part.startsWith(`#${issue}\n`))
        ?.replaceAll("\n", " ") ?? "";
    expect(job(1)).toContain("Build, attempt 3");
    expect(job(2)).toContain("Verify, attempt 2");
    expect(job(3)).not.toContain("usage limit");
    expect(job(4)).toContain("usage limit");
  });

  test("says that the issue lacks the label when GitHub has no event of it", async () => {
    const { w, router } = await started();
    w.github.issue(1).labels = [];
    await router.tick(2 * MINUTES);
    const said = `lacks the label ${ENTRY}. Put it on again.`;
    expect((await w.cli("status")).out.replaceAll("\n", " ")).toContain(said);
    w.github.label(1, ENTRY);
    await router.tick(2 * MINUTES);
    expect((await w.cli("status")).out.replaceAll("\n", " ")).not.toContain("lacks");
  });

  test("needs no config folder to say that there is nothing", async () => {
    const w = await world();
    const { code, out } = await w.cli("status");
    expect(code).toBe(0);
    expect(out).toContain("Router: not running");
    expect(out).toContain("No open Job.");
  });
});
