// What the review of restarts found: branches that are not the Job's, proof that is out of date, a
// Worker whose end nobody saw, and the smaller ones around them.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { gitOk } from "../../src/outbox/git.ts";
import { git as workerGit } from "../../src/worker/git.ts";
import { hostGit } from "../fake-github/server.ts";
import { processesWith } from "../worker/fixture.ts";
import {
  attempts,
  commitOn,
  forget,
  go,
  lost,
  orphan,
  PREPARED,
  published,
  pullOnGitHub,
  report,
  stageDir,
  WAITS,
  worktreeOf,
} from "./restarting.ts";
import { BRANCH, notified, started, state, ticks } from "./watching.ts";
import { CONFIG, ENTRY, OWNER, removeWorlds, until, WORK, type World, world } from "./world.ts";

afterAll(removeWorlds);

const ran = async (w: World) => {
  const router = w.start();
  await router.idle();
  return router;
};

describe("a branch that only has the Job's kind of name", () => {
  test("of the human, in the checkout, is left alone", async () => {
    const w = await world();
    commitOn(w, "maromflow/1-my-notes");
    const tip = hostGit(w.checkout, "rev-parse", "maromflow/1-my-notes");
    w.ticket(1);
    const router = await ran(w);

    expect(router.log()).not.toContain("Rebuilt");
    expect(state(w).branch).toBe(BRANCH);
    expect(w.github.branchHead("maromflow/1-my-notes")).toBeUndefined();
    expect(hostGit(w.checkout, "rev-parse", "maromflow/1-my-notes")).toBe(tip);
  });

  test("of a stranger, on GitHub, is not built on", async () => {
    const w = await world();
    w.onGitHub("maromflow/1-experiment", { "theirs.txt": "x" }, "main");
    w.ticket(1);
    const router = await ran(w);

    expect(router.log()).not.toContain("Rebuilt");
    expect(state(w).branch).toBe(BRANCH);
    expect(hostGit(w.github.bare, "ls-tree", "--name-only", BRANCH)).not.toContain("theirs.txt");
  });

  test.each([
    ["with commits", true],
    ["with none", false],
  ])("with the very name, in a worktree of the human's %s, is not used", async (_, commits) => {
    const w = await world();
    const folder = join(w.root, "mine");
    if (commits) commitOn(w, BRANCH, true);
    else hostGit(w.checkout, "worktree", "add", "-q", "-b", BRANCH, folder, "main");
    const tip = hostGit(w.checkout, "rev-parse", BRANCH);
    w.ticket(1);
    await ran(w);

    expect(w.started()).toBe(0);
    expect(state(w).gate.why).toContain("did not make");
    expect(hostGit(w.checkout, "rev-parse", BRANCH)).toBe(tip);
  });
});

describe("a rebuild that cannot have the worktree", () => {
  test("stops at a Gate, asks Orca once, and goes on with a retry", async () => {
    const w = await lost(published);
    hostGit(w.checkout, "worktree", "remove", "--force", worktreeOf(w) as string);
    const refuse = join(w.orcaDir, "refuse-create");
    writeFileSync(refuse, "");
    const before = w.worktreeCreations().length;
    const router = await ran(w);
    for (let tick = 0; tick < 3; tick++) await router.tick();

    expect(w.worktreeCreations()).toHaveLength(before + 1);
    expect(state(w).gate.why).toContain("worktree");
    rmSync(refuse);
    await w.answer("retry");
    await ticks(router, () => state(w).watch !== undefined && state(w).gate === undefined);
    expect(worktreeOf(w)).toBeDefined();
  });
});

describe("reports from before a loss of commits", () => {
  test("do not count a ticket of a spec as built", async () => {
    const w = await world();
    for (const number of [2, 3]) {
      w.github.addIssue({ number, title: `Part ${number}`, body: "Do.", parent: 1 });
    }
    w.ticket(1);
    const listed = `${PREPARED}\n\nTickets, in the order they are built: #2, #3.`;
    report(w, "prepare", listed);
    report(w, "build", "Ticket #2 is built. Built: #2. Next: #3.\n\nDone.\n\nCommits: 1");
    report(w, "prepare", listed, 2);
    commitOn(w);
    await ran(w);

    expect(w.brief(0)["ticket.md"]).toContain("# Ticket #2");
  });

  test("do not count a plain ticket as built", async () => {
    const w = await world();
    w.ticket(1);
    report(w, "prepare", PREPARED);
    report(w, "build", "Done.\n\nCommits: 1");
    report(w, "prepare", PREPARED, 2);
    commitOn(w);
    const router = await ran(w);

    expect(router.log()).toContain("goes on at Build");
  });

  test("and an edited Prepare report leave a half-made split at a Gate", async () => {
    const w = await world({ repoConfig: { ...CONFIG, specLabel: "spec" } });
    w.ticket(1, { labels: ["spec"] });
    const marker = "<!-- maromflow:ticket job=1 stage=split.abcd1234.1 attempt=1 -->";
    w.github.addIssue({ number: 101, title: "One", body: marker, user: w.github.bot });
    report(w, "prepare", `${PREPARED}\n\nThe spec has no tickets yet.`).editor = OWNER;
    await ran(w);

    expect(w.started()).toBe(0);
    expect(state(w).gate.why).toContain("#101");
  });
});

describe("a Worker whose end nobody saw", () => {
  const WRITES = (before: string) => `${before}
echo '{"status":"done","summary":"x"}' > "$RESULT"
touch "$FAKE_SCRIPTS/running"; sleep 100`;
  const COMMITS = `${WORK}\ntouch "$FAKE_SCRIPTS/running"; sleep 100`;

  test.each([
    ["ended without a commit", WRITES(""), () => {}],
    [
      "left a clone that is broken",
      COMMITS,
      (w: World) =>
        writeFileSync(join(stageDir(w), "clone", ".git", "refs", "heads", BRANCH), "broken\n"),
    ],
  ])("and %s is run again, as no failure", async (_, worker, harm) => {
    const w = await orphan({}, worker);
    await w.killWorkers();
    harm(w);
    w.script(WORK);
    await ran(w);

    expect(attempts(w).slice(0, 3)).toEqual(["prepare 1 done", "build 1 killed", "build 2 done"]);
    expect(state(w).failures).toBe(0);
  });

  test("and changed the git metadata of its clone is still refused", async () => {
    const w = await orphan({}, COMMITS);
    await w.killWorkers();
    appendFileSync(join(stageDir(w), "clone", ".git", "config"), "[core]\n\tpager = x\n");
    const head = hostGit(w.checkout, "rev-parse", BRANCH);
    await ran(w);

    expect(attempts(w)[1]).toBe("build 1 failed");
    expect(hostGit(w.checkout, "rev-parse", BRANCH)).toBe(head);
  });

  test("leaves nothing that a terminal opening late would start", async () => {
    const w = await orphan();
    const dir = stageDir(w);
    await w.killWorkers();
    go(w);
    await ran(w);
    expect(existsSync(join(dir, "over"))).toBe(true);
  });

  test("of an agent that the Policy no longer has is ended, uncounted", async () => {
    const w = await orphan();
    const file = join(w.configDir, "jobs", "1", "state.json");
    const job = JSON.parse(readFileSync(file, "utf8"));
    job.running.worker.agent = "claude-local";
    writeFileSync(file, JSON.stringify(job));
    const dir = stageDir(w);
    go(w);
    await ran(w);

    expect(attempts(w).slice(0, 3)).toEqual(["prepare 1 done", "build 1 killed", "build 2 done"]);
    expect(processesWith(dir)).toEqual([]);
  });

  test("is not ended by one answer that its issue is gone", async () => {
    const w = await orphan();
    w.github.unlabel(1, ENTRY);
    w.github.issue(1).gone = 404;
    const next = w.start();
    await until(() => next.log().includes("which an earlier run started"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(processesWith(stageDir(w))).not.toEqual([]);
    delete w.github.issue(1).gone;
    go(w);
    await until(() => attempts(w).length === 2);
    expect(attempts(w)[1]).toBe("build 1 done");
  });

  test("is noticed although Orca still shows its tab as running", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script(WAITS);
    w.ticket(1);
    w.start();
    await until(() => existsSync(join(w.scripts, "running")));
    writeFileSync(join(w.orcaDir, "immortal"), "");
    writeFileSync(join(w.orcaDir, "runtime"), "another");
    await w.killWorkers();
    await until(() => attempts(w).length === 2);
    expect(attempts(w)[1]).toBe("build 1 killed");
    rmSync(join(w.orcaDir, "immortal"));
  });
});

describe("a rebuild keeps and says", () => {
  test("no ref aside and the worktree its own, after a kill between the two", async () => {
    const w = await world();
    w.ticket(1);
    report(w, "prepare", PREPARED);
    const folder = commitOn(w, BRANCH, true);
    const aside = `refs/maromflow/rebuild/1/${BRANCH}`;
    hostGit(w.checkout, "update-ref", aside, BRANCH);
    await ran(w);

    expect(hostGit(w.checkout, "for-each-ref", aside)).toBe("");
    expect(state(w).worktree).toBe(folder);
  });

  test("a commit that only the reflog of the branch named", async () => {
    const w = await world();
    w.ticket(1);
    report(w, "prepare", PREPARED);
    const folder = commitOn(w, BRANCH, true);
    const amended = hostGit(folder, "rev-parse", "HEAD");
    hostGit(folder, "commit", "-q", "--amend", "-m", "Amended");
    hostGit(w.checkout, "worktree", "remove", folder);
    await ran(w);

    expect(hostGit(w.checkout, "for-each-ref", "--contains", amended)).not.toBe("");
  });

  test("a draft that the owner made of a ready pull request", async () => {
    const { w, router, pull } = await started();
    await ticks(router, notified(w));
    expect(pull.draft).toBe(false);
    await router.stop();
    pull.draft = true;
    forget(w);
    const next = await ran(w);
    for (let tick = 0; tick < 6; tick++) await next.tick();
    expect(pull.draft).toBe(true);
  });

  test("that the summaries and findings are lost, in a description that says so", async () => {
    const w = await world();
    w.ticket(1);
    report(w, "prepare", PREPARED);
    report(w, "build", "Done.\n\nCommits: 1");
    commitOn(w);
    const router = await ran(w);

    expect(router.log()).toContain("summaries");
    expect(router.log()).toContain("findings");
    expect(w.github.pulls[0]?.body).toContain("rebuilt");
  });

  test("the built tickets as the reports have them, not the description", async () => {
    const w = await world();
    w.github.addIssue({ number: 2, title: "Part 2", body: "Do.", parent: 1 });
    w.ticket(1);
    report(w, "prepare", `${PREPARED}\n\nTickets, in the order they are built: #2.`);
    report(w, "build", "Ticket #2 is built. Built: #2. No ticket is left.\n\nDone.\n\nCommits: 1");
    pullOnGitHub(w, "Closes #1\nCloses #99");
    await ran(w);

    expect(state(w).spec.built).toEqual([2]);
  });

  test("and resolves the owner's thread that was answered and not resolved", async () => {
    const w = await world();
    w.ticket(1);
    report(w, "prepare", PREPARED);
    const pull = pullOnGitHub(w);
    const thread = w.github.addThread(pull.number, OWNER);
    const upTo = thread.comments[0]?.id;
    const marker = `<!-- maromflow:comment job=1 stage=watch.thread-${upTo} attempt=1 -->`;
    w.github.addReply(thread, w.github.bot, `${marker}\n\nDone.`);
    const router = await ran(w);
    await ticks(router, () => thread.resolved, 5);
    expect(thread.comments).toHaveLength(2);
  });

  test("the App's closed pull request whose marker was edited away", async () => {
    const w = await lost(published);
    const pull = w.github.pulls[0];
    if (pull) Object.assign(pull, { body: "Mine now.", state: "closed" });
    await ran(w);

    expect(state(w).status).toBe("done");
    expect(w.github.pulls).toHaveLength(1);
  });
});

test("git flushes what it writes before maromflow says that it landed", async () => {
  const w = await world();
  const wanted = "committed,loose-object,reference";
  expect(await workerGit(w.checkout, ["config", "--get", "core.fsync"])).toBe(wanted);
  expect((await gitOk(["-C", w.checkout, "config", "--get", "core.fsync"])).trim()).toBe(wanted);
});

test("a second Router on another clone of the same repository is refused", async () => {
  const w = await world();
  w.ticket(1);
  const first = await ran(w);
  const other = await w.otherConfig();
  const clone = join(w.root, "checkout-2");
  hostGit(w.root, "clone", "--quiet", w.github.bare, clone);
  const file = join(other, "policy.json");
  const policy = { ...JSON.parse(readFileSync(file, "utf8")), checkout: clone };
  writeFileSync(file, JSON.stringify(policy));
  const second = w.start({}, other);

  expect(await second.exited).toBe(2);
  expect(second.log()).toContain("another Router is running for acme/widgets");
  await first.tick();
});
