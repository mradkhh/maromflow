// What a Router, Orca or a stop of the computer leaves behind, and how the next one goes on.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { Entry } from "../../src/router/ledger.ts";
import { hostGit } from "../fake-github/server.ts";
import { processesWith } from "../worker/fixture.ts";
import { BRANCH, notified, result, started, state, ticks } from "./watching.ts";
import {
  CLEAN,
  CONFIG,
  ENTRY,
  OWNER,
  removeWorlds,
  until,
  WORK,
  type World,
  type WorldOptions,
  world,
} from "./world.ts";

afterAll(removeWorlds);

/** A Worker that says it runs, and ends once the test lets it. */
const WAITS = `
touch "$FAKE_SCRIPTS/running"
while [ ! -f "$FAKE_SCRIPTS/go" ]; do sleep 0.05; done
${WORK}`;

const ledger = (w: World) =>
  readFileSync(join(w.configDir, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Entry);
const attempts = (w: World) =>
  ledger(w).map(({ stage, attempt, outcome }) => `${stage} ${attempt} ${outcome}`);
const stageDir = (w: World) => w.terminals()[0]?.launch.stageDir as string;
const go = (w: World) => writeFileSync(join(w.scripts, "go"), "");
const builds = (w: World) => w.reports(1).filter((body) => body.includes("Build: done"));

/** A Job whose Build Worker runs, its Router killed. */
async function orphan(options: WorldOptions = {}, worker = WAITS) {
  const w = await world({ policy: { limits: { attempts: 1 } }, ...options });
  w.script(worker);
  w.ticket(1);
  const router = w.start();
  await until(() => existsSync(join(w.scripts, "running")));
  await router.stop("SIGKILL");
  return w;
}

describe("a Worker that outlived its Router", () => {
  test("is watched again, as the same attempt, and its result is taken", async () => {
    const w = await orphan();
    const pids = processesWith(stageDir(w));
    const next = w.start();
    await until(() => next.log().includes("which an earlier run started"));
    // The same Worker: nothing of it was ended, and no other was started.
    expect(processesWith(stageDir(w))).toContain(pids[0]);
    expect(w.terminals()).toHaveLength(1);
    go(w);
    await next.idle();
    await ticks(next, () => w.github.pulls.length === 1);

    expect(attempts(w).slice(0, 2)).toEqual(["prepare 1 done", "build 1 done"]);
    expect(builds(w)).toHaveLength(1);
    expect(w.terminals()).toHaveLength(2);
    expect(w.terminals().every(({ closed }) => closed)).toBe(true);
    expect(existsSync(join(stageDir(w), "clone"))).toBe(false);
    expect(state(w).failures).toBe(0);
  });

  test("is watched again also while Orca is closed", async () => {
    const w = await orphan();
    w.orcaClosed(true);
    const next = w.start();
    await until(() => next.log().includes("which an earlier run started"));
    go(w);
    await until(() => attempts(w).length === 2);
    expect(attempts(w)[1]).toBe("build 1 done");
    w.orcaClosed(false);
    await ticks(next, () => w.github.pulls.length === 1);
    expect(builds(w)).toHaveLength(1);
  });

  test("is found by its title when Orca no longer knows its handle", async () => {
    const w = await orphan({}, `${WAITS.replace(WORK, "")}exit 0`);
    // As after a restart of Orca: the terminal is there under another handle.
    const terminal = w.terminals()[0];
    expect(terminal).toBeDefined();
    w.renameTerminals();
    w.script(WORK);
    writeFileSync(join(w.scripts, "reminder.sh"), WORK);
    const next = w.start();
    await until(() => next.log().includes("which an earlier run started"));
    go(w);
    // The turn ends without a result, so the reminder is typed into the terminal.
    await next.idle();
    await ticks(next, () => w.github.pulls.length === 1);
    expect(attempts(w)[1]).toBe("build 1 done");
    expect(readFileSync(join(w.orcaDir, "sent"), "utf8").match(/Stage result/g)).toHaveLength(1);
  });

  test("that ended with a valid result is not run again", async () => {
    const w = await orphan({}, `${WORK}\ntouch "$FAKE_SCRIPTS/running"\nsleep 100`);
    await w.killWorkers();
    await w.start().idle();

    expect(attempts(w).slice(0, 2)).toEqual(["prepare 1 done", "build 1 done"]);
    expect(builds(w)).toHaveLength(1);
    // Build, and the Review.
    expect(w.terminals()).toHaveLength(2);
    expect(w.github.pulls).toHaveLength(1);
  });

  test("that ended without a result is run again, as no failure, and leaves nothing", async () => {
    const w = await orphan();
    const dir = stageDir(w);
    const { srtTmp } = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8"));
    await w.killWorkers();
    go(w);
    await w.start().idle();

    expect(attempts(w).slice(0, 3)).toEqual(["prepare 1 done", "build 1 killed", "build 2 done"]);
    expect(ledger(w)[1]).toMatchObject({ durationMs: null, partial: true });
    for (const left of ["clone", "home", "tmp"]) expect(existsSync(join(dir, left))).toBe(false);
    expect(existsSync(srtTmp)).toBe(false);
    expect(w.terminals()[0]?.closed).toBe(true);
    expect(w.github.pulls).toHaveLength(1);
  });

  test.each([
    ["the label was removed", (w: World) => w.github.unlabel(1, ENTRY)],
    [
      "the issue was closed",
      (w: World) => {
        w.github.issue(1).state = "closed";
      },
    ],
  ])("is not run again when %s meanwhile", async (what, happen) => {
    const w = await orphan();
    await w.killWorkers();
    go(w);
    happen(w);
    const next = w.start();
    await next.idle();
    await next.tick();

    expect(w.terminals()).toHaveLength(1);
    expect(attempts(w)).toEqual(["prepare 1 done", "build 1 killed"]);
    if (what === "the label was removed") expect(state(w).hold).toBeDefined();
    else expect(state(w).status).toBe("stopped");
  });

  test("is ended by a clean stop before it is taken up, and starts again", async () => {
    const w = await orphan();
    w.github.settings.outage = { status: 502 };
    const next = w.start();
    await until(() => next.log().includes("trying again later"));
    expect(await next.stop()).toBe(0);
    expect(processesWith(stageDir(w))).toEqual([]);
    w.github.settings.outage = undefined;
    go(w);
    await w.start().idle();
    expect(attempts(w)[1]).toBe("build 1 killed");
    expect(w.github.pulls).toHaveLength(1);
    expect(state(w).failures).toBe(0);
  });
});

describe("Orca stopping under a Stage", () => {
  test("is no failure, and the Worker is watched by its processes meanwhile", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script(WAITS);
    w.ticket(1);
    const router = w.start();
    await until(() => existsSync(join(w.scripts, "running")));
    w.orcaClosed(true);
    await router.poll();
    go(w);
    await until(() => attempts(w).length === 2);
    expect(attempts(w)[1]).toBe("build 1 done");
    w.orcaClosed(false);
    await ticks(router, () => w.github.pulls.length === 1);
  });

  test.each([
    ["Orca is closed", false],
    ["Orca was restarted meanwhile", true],
  ])("starts the Stage again, uncounted, when the Worker died: %s", async (_, restarted) => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script(WAITS);
    w.ticket(1);
    const router = w.start();
    await until(() => existsSync(join(w.scripts, "running")));
    if (restarted) writeFileSync(join(w.orcaDir, "runtime"), "another");
    else w.orcaClosed(true);
    await w.killWorkers();
    await until(() => attempts(w).length === 2);
    expect(attempts(w)[1]).toBe("build 1 killed");
    w.orcaClosed(false);
    go(w);
    await ticks(router, () => w.github.pulls.length === 1);
    expect(state(w).failures).toBe(0);
  });
});

/** The Job's local state is lost: all that is in its folder. */
const forget = (w: World, issue = 1) => {
  rmSync(join(w.configDir, "jobs", String(issue)), { recursive: true, force: true });
  rmSync(join(w.configDir, "ledger.jsonl"), { force: true });
};

const count = (w: World, write: string) =>
  w.github.writes.filter((one) => one.startsWith(write)).length;

/** A world, its Router run until `done`, then stopped and its Job forgotten. */
async function lost(done: (w: World) => boolean | undefined, options: WorldOptions = {}) {
  const w = await world(options);
  w.ticket(1);
  const router = w.start();
  await until(() => done(w));
  await router.stop();
  forget(w);
  return w;
}

/** A Job that stopped in its Review, before it has published anything, and was forgotten. */
async function reviewing() {
  const w = await world();
  const started = join(w.scripts, "reviewing");
  w.review(`touch '${started}'; sleep 100`);
  w.ticket(1);
  const router = w.start();
  await until(() => existsSync(started));
  await router.stop();
  forget(w);
  w.review(CLEAN);
  return { w };
}

const published = (w: World) =>
  w.github.comments(1).some((comment) => comment.body.includes("Publish: done"));

describe("a labelled issue whose Job state is gone", () => {
  test("with an open pull request is watched, and nothing is sent twice", async () => {
    const w = await lost(published);
    const writes = w.github.writes.length;
    const head = w.github.branchHead(BRANCH);
    const next = w.start();
    await next.idle();
    await ticks(next, () => w.notices().length > 0);

    expect(next.log()).toContain("Rebuilt from GitHub: its pull request");
    expect(next.log()).toContain("the Ledger's entries");
    expect((await w.cli("status")).out).toContain("Rebuilt from GitHub");
    expect(w.github.pulls).toHaveLength(1);
    expect(w.github.branchHead(BRANCH)).toBe(head);
    // No Build and no Review anew: Verify ran, and reported under a new attempt.
    expect(w.started()).toBe(2);
    expect(count(w, "push")).toBe(1);
    expect(w.github.writes.slice(writes).filter((one) => one === "comment #1")).not.toEqual([]);
    const marks = w.reports(1).map((body) => body.split("\n")[0]);
    expect(new Set(marks).size).toBe(marks.length);
  });

  test.each([
    ["merged", true],
    ["closed", false],
  ])("with a %s pull request has ended, and is not started", async (_, merged) => {
    const w = await lost(published);
    const pull = w.github.pulls[0];
    if (pull) {
      pull.state = "closed";
      pull.merged = merged;
    }
    const writes = w.github.writes.length;
    const next = w.start();
    await next.idle();

    expect(state(w).status).toBe("done");
    expect(next.log()).toContain("the Job has ended");
    expect(w.github.writes).toHaveLength(writes);
    expect(w.started()).toBe(2);
  });

  test("does not answer again what it has answered on the pull request", async () => {
    const { w, router, pull } = await started();
    const comment = w.github.addComment(pull.number, OWNER, "Change it.");
    const thread = w.github.addThread(pull.number, OWNER);
    await ticks(router, () => thread.resolved && notified(w)());
    await router.stop();
    forget(w);
    const [workers, writes] = [w.started(), w.github.writes.length];
    const next = w.start();
    await next.idle();
    await ticks(next, () => w.notices().some((notice) => !notice.closed()));
    for (let tick = 0; tick < 3; tick++) await next.tick();

    expect(comment.id).toBeGreaterThan(0);
    expect(w.started()).toBe(workers);
    expect(w.github.writes.slice(writes).filter((one) => one !== "comment #1")).toEqual([]);
  });

  test.each([
    ["dropped", "drop.end", "**maromflow** The issue is closed. The Job is dropped."],
    [
      "stopped",
      "build.answer-1a2b3c4d",
      "**maromflow** Gate: the owner answered stop. The Job is stopped.",
    ],
  ])("of a Job that was %s is not started", async (_, stage, text) => {
    const w = await world();
    w.ticket(1);
    const marker = `<!-- maromflow:report job=1 stage=${stage} attempt=1 -->`;
    w.github.addComment(1, w.github.bot, `${marker}\n\n${text}`);
    await w.start().idle();
    expect(state(w).status).toBe("stopped");
    expect(w.started()).toBe(0);
  });

  test("builds again what is no longer in the checkout, above the used attempts", async () => {
    const { w } = await reviewing();
    const worktree = hostGit(w.checkout, "worktree", "list", "--porcelain").match(
      /worktree (.*maromflow-widgets-1)\n/,
    )?.[1] as string;
    hostGit(w.checkout, "worktree", "remove", "--force", worktree);
    hostGit(w.checkout, "branch", "-D", BRANCH);
    const next = w.start();
    await next.idle();

    expect(next.log()).toContain("no commits of it are left");
    expect(w.github.pulls).toHaveLength(1);
    const marks = w.reports(1).map((body) => body.split("\n")[0]);
    expect(marks.filter((mark) => mark?.includes("stage=build attempt=2"))).toHaveLength(1);
    expect(new Set(marks).size).toBe(marks.length);
  });

  test.each([
    ["is gone on at Verify", false],
    ["is built again when the report was edited", true],
  ])("with its commits in the checkout %s", async (_, edited) => {
    const { w } = await reviewing();
    if (edited) {
      const report = w.github.comments(1).find((one) => one.body.includes("Build: done"));
      if (report) report.editor = OWNER;
      w.script(result({ status: "done", summary: "Nothing to add." }));
    }
    const before = w.started();
    const next = w.start();
    await next.idle();
    if (edited) {
      expect(next.log()).toContain("goes on at Build");
    } else {
      expect(next.log()).toContain("goes on at Verify");
      // Only the Review.
      expect(w.started()).toBe(before + 1);
      expect(w.github.pulls).toHaveLength(1);
      const marks = w.reports(1).map((body) => body.split("\n")[0]);
      expect(new Set(marks).size).toBe(marks.length);
    }
  });

  test("does not count a report that another account wrote", async () => {
    const w = await world();
    w.ticket(1);
    const marker = "<!-- maromflow:report job=1 stage=watch.end attempt=1 -->";
    w.github.addComment(1, OWNER, `${marker}\n\n**maromflow** Watch: over.`);
    await w.start().idle();
    expect(w.github.pulls).toHaveLength(1);
  });

  test("waits while GitHub cannot be asked", async () => {
    const w = await lost(published);
    w.github.settings.outage = { status: 502, matches: (r) => r.includes("matching-refs") };
    const next = w.start();
    await next.idle();
    await next.tick();
    expect(existsSync(join(w.configDir, "jobs", "1", "state.json"))).toBe(false);
    expect(w.started()).toBe(2);
    w.github.settings.outage = undefined;
    await ticks(next, () => next.log().includes("Rebuilt from GitHub"));
  });

  test("is not rebuilt over a state that cannot be read", async () => {
    const w = await lost(published);
    w.mkdir("jobs/1");
    writeFileSync(join(w.configDir, "jobs", "1", "state.json"), "{");
    const next = w.start();
    await next.idle();
    expect(next.log()).toContain("delete it: the Job is then rebuilt");
    expect(readFileSync(join(w.configDir, "jobs", "1", "state.json"), "utf8")).toBe("{");
  });

  test("keeps the tickets of its spec, and makes none twice", async () => {
    const w = await world({ repoConfig: { ...CONFIG, specLabel: "spec" } });
    w.ticket(1, { labels: ["spec"] });
    const split = [{ title: "One", body: "Do.", blockedBy: [] }];
    w.script(
      `if [ -f "$BRIEF/diff.md" ]; then :; elif [ ! -f "$FAKE_SCRIPTS/split" ]; then touch "$FAKE_SCRIPTS/split"
${result({ status: "done", summary: "One ticket.", split })}
else
${WORK}
fi`,
    );
    // Killed once the ticket is made, and before maromflow hears of it.
    const router = w.start();
    await router.idle();
    await w.gate();
    w.github.loseAnswer(({ method, path }) => {
      if (method !== "POST" || !path.endsWith("/issues")) return false;
      router.kill("SIGKILL");
      return true;
    });
    await w.answer("approve");
    void router.tick(2000).catch(() => {});
    await router.exited;
    forget(w);
    const next = w.start();
    await next.idle();
    expect(next.log()).toContain("for the tickets of the spec");
    expect(state(w).gate.why).toContain("#101");
    await until(() => w.gates().some((gate) => !gate.closed() && gate.alive()));
    expect(count(w, "issue #")).toBe(1);
  });

  test("starts anew without a trace", async () => {
    const w = await world();
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(router.log()).not.toContain("Rebuilt");
  });
});

describe("a second Router on the checkout", () => {
  test("is refused, and changes nothing", async () => {
    const w = await world();
    w.ticket(1);
    const first = w.start();
    await first.idle();
    const other = await w.otherConfig();
    const writes = w.github.writes.length;
    const second = w.start({}, other);
    expect(await second.exited).toBe(2);
    expect(second.log()).toContain("another Router is running on the checkout");
    expect(w.github.writes).toHaveLength(writes);
    expect(w.filesOf(other)).toEqual(["claude-token", "github-app.pem", "policy.json"]);
  });
});
