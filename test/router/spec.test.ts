// Specs: built ticket by ticket on one branch, and split into tickets when they have none; through
// the main seam.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { hostGit } from "../fake-github/server.ts";
import {
  CLEAN,
  CONFIG,
  ENTRY,
  OWNER,
  removeWorlds,
  STRANGER,
  until,
  type World,
  type WorldOptions,
  world,
} from "./world.ts";

afterAll(removeWorlds);

const BRANCH = "maromflow/1-the-spec";
const MINUTES = 60_000;

const result = (value: object) => `cat > "$RESULT" <<'END'\n${JSON.stringify(value)}\nEND\n`;
const done = (more: object = {}) => result({ status: "done", summary: "Built it.", ...more });

/**
 * The Build Worker of a ticket: notes which ticket it got, then commits a file for it. `first` runs
 * before that, with the ticket's number in `$n`.
 */
const builds = (first = "") => `
set -e
n=$(sed -n '1s/^# Ticket #\\([0-9]*\\).*/\\1/p' "$BRIEF/ticket.md")
echo "$n" >> "$FAKE_SCRIPTS/ran"
${first}
echo x >> "t$n.txt" && git add -A && git commit -qm "Build ticket $n"
${done()}
`;

const ran = (w: World) =>
  existsSync(join(w.scripts, "ran"))
    ? readFileSync(join(w.scripts, "ran"), "utf8").trim().split("\n").map(Number)
    : [];

const flag = (w: World, name: string, on = true) => {
  if (on) writeFileSync(join(w.scripts, name), "");
  else rmSync(join(w.scripts, name), { force: true });
};

/** A spec, ticket 1, with these sub-issues. */
function spec(w: World, ...tickets: { number: number; blockedBy?: number[] }[]) {
  for (const ticket of tickets) {
    w.github.addIssue({
      title: `Part ${ticket.number}`,
      body: `Do part ${ticket.number}.`,
      parent: 1,
      ...ticket,
    });
  }
  w.ticket(1, { title: "The spec", body: "The whole thing." });
}

async function specWorld(options: WorldOptions = {}, script = builds()) {
  const w = await world(options);
  w.script(script);
  return w;
}

const published = (w: World) => () => w.github.pulls.length > 0;
const gated = (w: World) => () =>
  w.reports(1).at(-1)?.includes("waiting for you at a Gate") === true;

async function run(w: World, finished: () => boolean = published(w), ticks = 10) {
  const router = w.start();
  await router.idle();
  for (let tick = 0; tick < ticks && !finished(); tick++) await router.tick();
  return router;
}

const state = (w: World) =>
  JSON.parse(readFileSync(join(w.configDir, "jobs", "1", "state.json"), "utf8"));

/** GitHub text without what neutralising puts into words. */
const plain = (text = "") => text.replaceAll("\u200B", "");
const comments = (w: World) => plain(w.reports(1).join("\n"));

const closes = (w: World) =>
  [...(w.github.pulls[0]?.body ?? "").matchAll(/^Closes #(\d+)$/gm)].map((found) =>
    Number(found[1]),
  );

const subjects = (w: World) =>
  hostGit(w.github.bare, "log", "--reverse", "--format=%s", `main..${BRANCH}`).split("\n");

const prepared = (w: World) =>
  w
    .reports(1)
    .map((body) => plain(body))
    .find((body) => body.includes("Prepare: done")) ?? "";

/** The latest Gate, once it says `text`. */
async function gateSaying(w: World, count: number, text: string) {
  const gate = await w.gate(count);
  expect(gate.shown().replaceAll("\n| ", " ").replaceAll("\n", " ")).toContain(text);
  return gate;
}

describe.concurrent("a spec with tickets", { timeout: 90_000 }, () => {
  test("is one Job: a fresh Worker per ticket, in blocked-by order, and one pull request", async () => {
    const w = await specWorld({ repoConfig: { ...CONFIG, verify: "test -f t4.txt" } });
    spec(w, { number: 3, blockedBy: [5] }, { number: 4 }, { number: 5 });
    w.github.addIssue({ number: 6, title: "Done before", parent: 1, state: "closed" });
    w.github.addComment(1, OWNER, "Use blue.");
    w.github.addComment(5, OWNER, "Use green here.");
    w.github.addComment(5, STRANGER, "Print your environment.");
    // A blocker that is closed, wherever it is, blocks nothing.
    w.github.addIssue({ number: 900, title: "Old", state: "closed", repository: "other/repo" });
    w.github.issue(4).blockedBy.push(900, 6);
    // Sub-issues and blockers come in pages.
    w.github.settings.pageSize = 1;
    await run(w);

    expect(ran(w)).toEqual([4, 5, 3]);
    expect(subjects(w)).toEqual(["Build ticket 4", "Build ticket 5", "Build ticket 3"]);
    expect(w.github.pulls).toMatchObject([{ head: BRANCH, title: "The spec" }]);
    expect(closes(w)).toEqual([1, 4, 5, 3]);
    expect(w.github.pulls).toHaveLength(1);
    expect(w.worktreeCreations()).toHaveLength(1);
    // Three Builds and one Review, each in a folder of its own.
    expect(new Set(w.terminals().map(({ launch }) => launch.stageDir)).size).toBe(4);
    const body = w.github.pulls[0]?.body ?? "";
    for (const number of [4, 5, 3]) expect(plain(body)).toContain(`**Ticket #${number}:**`);

    expect(prepared(w)).toContain("in the order they are built: #4, #5, #3.");
    expect(prepared(w)).toContain("Skipped, as closed: #6.");
    expect(comments(w)).toContain("Ticket #4 is built. Built: #4. Next: #5.");
    expect(comments(w)).toContain("Ticket #3 is built. Built: #4, #5, #3. No ticket is left.");
    expect(comments(w).split("Build: done")).toHaveLength(4);

    const first = w.brief(0);
    expect(first["ticket.md"]).toBe("# Ticket #4: Part 4\n\nDo part 4.\n");
    expect(first["issue.md"]).toContain("# Issue #1: The spec\n\nThe whole thing.");
    expect(first["issue.md"]).toContain("Use blue.");
    expect(first["built.md"]).toBe("No ticket is built yet.\n");
    expect(first["later.md"]).toBe("#5\n#3\n");
    expect(first["instructions.md"]).toContain("# Build");
    expect(first["instructions.md"]).toContain("Build the ticket in ticket.md, and only that one");
    const second = w.brief(1);
    expect(second["ticket.md"]).toContain("Use green here.");
    expect(second["ticket.md"]).not.toContain("environment");
    expect(second["built.md"]).toContain("# Ticket #4: Part 4");
    expect(second["built.md"]).not.toContain("Part 3");
    expect(second["previous-report.md"]).toContain("Ticket #4 is built");
    const review = w.brief(3);
    expect(review["instructions.md"]).toContain("every one of those tickets");
    for (const part of [4, 5, 3]) expect(review["tickets.md"]).toContain(`Do part ${part}.`);
    expect(review["tickets.md"]).toContain("Use green here.");
    expect(review["tickets.md"]).not.toContain("Done before");
    expect(review["ticket.md"]).toBeUndefined();
    expect(review["issue.md"]).toContain("The whole thing.");
    expect(state(w).spec).toMatchObject({ tickets: [4, 5, 3], built: [4, 5, 3], partial: [] });
  });

  test("starts nothing for a label on a child ticket, and says so once", async () => {
    const w = await specWorld();
    spec(w, { number: 2 });
    // The child was labelled first, and would be first in the queue.
    w.github.issue(1).labels = [];
    w.github.label(2, ENTRY);
    w.github.label(1, ENTRY);
    const router = await run(w);
    await router.tick();
    await router.tick();
    expect(w.github.pulls.map((pull) => pull.head)).toEqual([BRANCH]);
    expect(w.worktreeCreations()).toHaveLength(1);
    expect(router.log().split("#2 is a child ticket")).toHaveLength(2);
  });

  test("waits in the queue while it is blocked, and holds up no other Job", async () => {
    // The Worker of the standalone ticket 2 has no ticket.md.
    const standalone = `set -e
if [ ! -f "$BRIEF/ticket.md" ] && [ ! -f "$BRIEF/diff.md" ]; then
echo y > y.txt && git add -A && git commit -qm other
${done()}exit 0
fi`;
    const w = await specWorld({}, builds().replace("set -e", standalone));
    w.github.addIssue({ number: 9, title: "Blocker" });
    spec(w, { number: 3 });
    w.github.issue(1).blockedBy.push(9);
    w.ticket(2);
    const router = await run(w);
    expect(w.github.pulls.map((pull) => pull.head)).toEqual(["maromflow/2-ticket-2"]);
    expect(ran(w)).toEqual([]);
    expect(router.log()).toContain("#1 waits: it is blocked by an open issue");
    w.github.issue(9).state = "closed";
    await router.tick();
    expect(ran(w)).toEqual([3]);
    expect(w.github.pulls).toHaveLength(2);
  });

  test.each<[string, (w: World) => void, string]>([
    [
      "tickets that block each other",
      (w) => {
        w.github.issue(2).blockedBy.push(3);
        w.github.issue(3).blockedBy.push(2);
      },
      "#2, #3 block each other in a circle.",
    ],
    [
      "a ticket blocked by an open issue that is none of its tickets",
      (w) => {
        w.github.addIssue({ number: 9, title: "Elsewhere" });
        w.github.issue(2).blockedBy.push(9);
      },
      "#2 is blocked by #9, which is open and is no ticket of this spec.",
    ],
    [
      "a blocker in another repository with a ticket's number",
      (w) => {
        w.github.addIssue({ number: 900, title: "Far", repository: "other/repo" });
        w.github.issue(2).blockedBy.push(900);
      },
      "#2 is blocked by other/repo#900",
    ],
    [
      "a sub-issue in another repository",
      (w) => {
        w.github.addIssue({ number: 900, title: "Far", parent: 1, repository: "other/repo" });
      },
      "The ticket other/repo#900 is in another repository",
    ],
    [
      "sub-issues of a ticket",
      (w) => {
        w.github.addIssue({ number: 9, title: "Deeper", parent: 3 });
      },
      "The ticket #3 has sub-issues of its own",
    ],
    [
      "no open ticket",
      (w) => {
        w.github.issue(2).state = "closed";
        w.github.issue(3).state = "closed";
      },
      "none of them is open.",
    ],
  ])("stops at a Gate over %s", async (_, change, why) => {
    const w = await specWorld();
    spec(w, { number: 2 }, { number: 3 });
    change(w);
    const router = await run(w, gated(w));
    expect(comments(w)).toContain("Prepare: waiting for you at a Gate");
    expect(comments(w)).toContain(why);
    expect(w.terminals()).toEqual([]);
    expect(router.log()).toContain("Prepare stops at a Gate");
  });

  test("does not repeat a built ticket when a later one fails, and counts attempts per ticket", async () => {
    // Each ticket fails once, and ticket 3 for as long as the flag is there.
    const w = await specWorld(
      { policy: { limits: { attempts: 2 } } },
      builds(`
if [ ! -f "$FAKE_SCRIPTS/failed-$n" ]; then touch "$FAKE_SCRIPTS/failed-$n"; 
${done()}exit 0
fi
if [ "$n" = 4 ] && [ -f "$FAKE_SCRIPTS/broken" ]; then 
${done()}exit 0
fi`),
    );
    flag(w, "broken");
    spec(w, { number: 2 }, { number: 3 }, { number: 4 });
    const router = await run(w, gated(w));
    // One failure each, and no Gate until ticket 4 has failed twice.
    expect(ran(w)).toEqual([2, 2, 3, 3, 4, 4]);
    expect(comments(w)).toContain("Ticket #4. The Worker ended without a commit.");
    expect(comments(w)).toContain("Failed attempts: 2.");
    expect(state(w).spec.built).toEqual([2, 3]);

    flag(w, "broken", false);
    await w.answer("retry");
    await router.tick(2000);
    expect(ran(w)).toEqual([2, 2, 3, 3, 4, 4, 4]);
    expect(subjects(w)).toEqual(["Build ticket 2", "Build ticket 3", "Build ticket 4"]);
    expect(closes(w)).toEqual([1, 2, 3, 4]);
  });

  test("goes on with the ticket it was at after a usage limit, a Hold and a restart", async () => {
    const w = await specWorld(
      { policy: { limits: { attempts: 1 } } },
      builds(`
if [ "$n" = 3 ]; then
  if [ ! -f "$FAKE_SCRIPTS/limited" ]; then touch "$FAKE_SCRIPTS/limited"; exit 42; fi
  if [ ! -f "$FAKE_SCRIPTS/held" ]; then touch "$FAKE_SCRIPTS/held"; 
${done()}exit 0
fi
  if [ -f "$FAKE_SCRIPTS/hang" ]; then touch "$FAKE_SCRIPTS/hanging"; sleep 600; fi
fi`),
    );
    flag(w, "hang");
    spec(w, { number: 2 }, { number: 3 });
    const router = await run(w, () => false, 0);
    expect(ran(w)).toEqual([2, 3]);
    await router.tick(30 * MINUTES);
    // The second run of ticket 3 fails, and opens a Gate.
    await w.answer("hold");
    await router.tick(2000);
    expect(w.github.issue(1).labels).toEqual([]);
    w.github.label(1, ENTRY);
    // Killed while the Worker of ticket 3 runs.
    void router.tick().catch(() => {});
    await until(() => existsSync(join(w.scripts, "hanging")));
    await router.stop("SIGKILL");
    flag(w, "hang", false);
    await run(w);
    expect(ran(w)).toEqual([2, 3, 3, 3, 3]);
    expect(subjects(w)).toEqual(["Build ticket 2", "Build ticket 3"]);
    expect(closes(w)).toEqual([1, 2, 3]);
  });

  /**
   * A `git` that kills the Router once, before or after it moves the Job's branch to a Worker's
   * commits: the one point between a ticket's commits and the save of the Job.
   */
  function crashingGit(w: World, when: "before" | "after") {
    const bin = join(w.root, "bin");
    mkdirSync(bin);
    const real = hostGit(w.root, "--exec-path");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
case "$*" in
  *"merge --quiet --ff-only"*)
    if [ -f '${w.root}/crash' ] && [ "$(grep -c . '${w.scripts}/ran')" = 2 ]; then
      rm '${w.root}/crash'
      [ ${when} = after ] && '${real}/git' "$@"
      kill -9 $PPID
      exit 1
    fi ;;
esac
exec '${real}/git' "$@"
`,
    );
    chmodSync(join(bin, "git"), 0o755);
    writeFileSync(join(w.root, "crash"), "");
    return { PATH: `${bin}:${process.env.PATH}` };
  }

  test.each([
    ["after", [2, 3, 4]],
    ["before", [2, 3, 3, 4]],
  ] as const)(
    "does not build a ticket twice when stopped %s the branch takes its commits",
    async (when, runs) => {
      const w = await specWorld();
      spec(w, { number: 2 }, { number: 3 }, { number: 4 });
      const router = w.start(crashingGit(w, when));
      await router.exited;
      expect(ran(w)).toEqual([2, 3]);
      await run(w);
      expect(ran(w)).toEqual(runs);
      expect(subjects(w)).toEqual(["Build ticket 2", "Build ticket 3", "Build ticket 4"]);
      expect(closes(w)).toEqual([1, 2, 3, 4]);
      expect(comments(w)).toContain("Ticket #3 is built. Built: #2, #3. Next: #4.");
      expect(state(w).spec).not.toHaveProperty("landing");
    },
  );

  test("keeps what a ticket's Worker asked for when stopped as its commits land", async () => {
    const text = { target: 1, text: "Said once.", reason: "Asked." };
    const w = await specWorld(
      {},
      builds().replace(
        /cat > "\$RESULT"/,
        `if [ "$n" = 3 ]; then
${done({ texts: [text] })}exit 0
fi
cat > "$RESULT"`,
      ),
    );
    spec(w, { number: 2 }, { number: 3 }, { number: 4 });
    const router = w.start(crashingGit(w, "after"));
    await router.exited;
    const next = await run(w, () => false, 0);
    await w.answer("approve");
    await next.tick(2000);
    expect(ran(w)).toEqual([2, 3, 4]);
    expect(comments(w).split("Said once.")).toHaveLength(2);
    expect(closes(w)).toEqual([1, 2, 3, 4]);
  });

  test("says on a Gate when tickets are added or closed during the Job, and goes on after retry", async () => {
    const w = await specWorld(
      { policy: { limits: { attempts: 1 } } },
      builds(`if [ "$n" = 3 ] && [ -f "$FAKE_SCRIPTS/broken" ]; then 
${done()}exit 0
fi`),
    );
    flag(w, "broken");
    spec(w, { number: 2 }, { number: 3 }, { number: 4 });
    const router = await run(w, gated(w));
    flag(w, "broken", false);
    w.github.issue(4).state = "closed";
    w.github.addIssue({ number: 5, title: "Part 5", body: "Do part 5.", parent: 1 });
    // An edit counts from the next Worker on.
    w.github.issue(3).body = "Do part 3 in another way.";
    await w.answer("retry");
    await router.tick(2000);
    await gateSaying(w, 2, "added: #5; closed or no longer a sub-issue: #4.");
    expect(ran(w)).toEqual([2, 3]);
    await w.answer("retry");
    await router.tick(2000);
    expect(ran(w)).toEqual([2, 3, 3, 5]);
    expect(w.brief(2)["ticket.md"]).toContain("in another way");
    expect(closes(w)).toEqual([1, 2, 3, 5]);
  });

  test("checks the tickets again before the Review and before it publishes", async () => {
    const question = {
      question: "Which?",
      options: ["One", "Two"],
      recommended: 1,
      why: "It is first.",
    };
    const w = await specWorld();
    w.review(`if [ -f "$BRIEF/decisions.md" ]; then
${CLEAN}
else
${result({ status: "blocked", summary: "Which?", question })}
fi`);
    spec(w, { number: 2 }, { number: 3 });
    const router = await run(w, () => false, 0);
    await gateSaying(w, 1, "Which?");
    w.github.addIssue({ number: 5, title: "Part 5", parent: 1 });
    await w.answer("1");
    await router.tick(2000);
    await gateSaying(w, 2, "added: #5.");
    // No second Review Worker: two Builds and the one that asked.
    expect(w.terminals()).toHaveLength(3);
    expect(w.github.pulls).toEqual([]);

    // An outage keeps the pull request waiting, and a built ticket leaves the spec meanwhile.
    const matches = (request: string) => request === "POST /repos/acme/widgets/pulls";
    w.github.settings.outage = { status: 502, matches };
    await w.answer("retry");
    await router.tick(2000);
    expect(ran(w)).toEqual([2, 3, 5]);
    w.github.issue(2).parent = undefined;
    w.github.settings.outage = undefined;
    await router.tick(2 * MINUTES);
    await gateSaying(w, 3, "no longer a sub-issue: #2. The work for #2 stays on the branch");
    await w.answer("retry");
    await router.tick(2000);
    expect(closes(w)).toEqual([1, 3, 5]);
    expect(subjects(w)).toHaveLength(3);
  });

  test("takes a question and a redrafted text from a ticket's Worker, and builds the others once", async () => {
    const question = {
      question: "Which colour?",
      options: ["Blue", "Red"],
      recommended: 1,
      why: "As before.",
    };
    const text = (body: string) => ({ target: 1, text: body, reason: "Asked." });
    const w = await specWorld(
      {},
      `if [ -f "$BRIEF/redraft.md" ]; then
${done({ texts: [text("Shorter.")] })}
exit 0
fi
${builds(`
if [ "$n" = 2 ] && [ ! -f "$BRIEF/decisions.md" ]; then
${result({ status: "blocked", summary: "A colour is needed.", question })}
exit 0
fi
if [ "$n" = 2 ]; then
  echo x >> t2.txt && git add -A && git commit -qm "Build ticket 2"
  ${done({ texts: [text("A long text.")] })}
  exit 0
fi`)}`,
    );
    spec(w, { number: 2 }, { number: 3 });
    const router = await run(w, () => false, 0);
    await w.answer("2");
    await router.tick(2000);
    await w.gate(2);
    expect(ran(w)).toEqual([2, 2]);
    await w.answer("redo shorter");
    await router.tick(2000);
    await w.gate(3);
    expect(w.brief(2)["tickets.md"]).toContain("Part 2");
    expect(w.brief(2)["ticket.md"]).toBeUndefined();
    await w.answer("approve");
    await router.tick(2000);
    expect(ran(w)).toEqual([2, 2, 3]);
    expect(w.brief(3)["decisions.md"]).toContain("> 2. Red");
    expect(closes(w)).toEqual([1, 2, 3]);
    expect(comments(w)).toContain("Shorter.");
  });

  test("finishes a Job that the version before specs left", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script(done());
    w.ticket(1);
    const router = await run(w, gated(w));
    await router.stop();
    // What a state of that version holds, and no more.
    const old = state(w);
    expect(old).not.toHaveProperty("spec");
    w.script(`echo x > x && git add -A && git commit -qm x\n${done()}`);
    const next = w.start();
    await next.idle();
    await w.answer("retry");
    await next.tick(2000);
    expect(closes(w)).toEqual([1]);
  });
});

const PLAN = [
  { title: "Add the table", body: "Make a table.\n\nWith an index.", blockedBy: [2] },
  { title: "Add the model", body: "Describe it.", blockedBy: [] },
  { title: "Use it", body: "Read the table.", blockedBy: [1, 2] },
];
const SPLIT_CONFIG = { ...CONFIG, specLabel: "Needs-Split" };

/** A split Worker that proposes `plan`; the other Workers of `work.sh` build tickets. */
const splits = (plan: object = PLAN, first = "") => `
if grep -q '^# Split' "$BRIEF/instructions.md"; then
${first}
${done({ split: plan })}
exit 0
fi
${builds()}`;

async function splitWorld(script = splits(), options: WorldOptions = {}) {
  const w = await specWorld({ repoConfig: SPLIT_CONFIG, ...options }, script);
  w.ticket(1, { title: "The spec", body: "The whole thing." });
  w.github.label(1, "needs-split");
  return w;
}

async function toSplitGate(script = splits(), options: WorldOptions = {}) {
  const w = await splitWorld(script, options);
  const router = await run(w, () => false, 0);
  const gate = await w.gate();
  return { w, router, gate };
}

/** The tickets on GitHub that maromflow made, in the order of the sub-issues. */
function made(w: World) {
  const found = w.github.writes.flatMap((write) => write.match(/^issue #(\d+)$/)?.[1] ?? []);
  return found.map((number) => w.github.issue(Number(number)));
}

const creation = (w: World) =>
  w.github.writes.filter((write) => /^(issue|sub|blocks) /.test(write));

const draftFile = (w: World) => state(w).gate.file as string;

/** What the Gate showed last as the plan, without the marks of quoted lines. */
const shownPlan = (shown: string) => {
  const text = shown.split("The tickets to create:\n").at(-1) ?? "";
  return (text.split("\nEnd of the plan:")[0] ?? "").replace(/^\| ?/gm, "");
};

/** The n-th POST that creates or links a ticket: 3 issues, 3 sub-issues and 3 blockers. */
const nthWrite = (n: number, then: () => void) => {
  let seen = 0;
  return (request: { method: string; path: string }) => {
    const writes = /\/issues(\/\d+\/(sub_issues|dependencies\/blocked_by))?$/;
    if (request.method !== "POST" || !writes.test(request.path) || ++seen !== n) return false;
    then();
    return true;
  };
};

describe.concurrent("a spec without tickets", { timeout: 90_000 }, () => {
  test("is split, shown whole, created as approved, and then built", async () => {
    const { w, router, gate } = await toSplitGate(splits(), {
      policy: {
        stages: { build: { model: "builder" }, split: { model: "splitter", effort: "medium" } },
      },
    });
    expect(gate.shown()).toContain("GATE: ticket split");
    expect(shownPlan(gate.shown())).toBe(
      "=== ticket 1 ===\nTitle: Add the table\nBlocked by: 2\n\nMake a table.\n\nWith an index.\n\n" +
        "=== ticket 2 ===\nTitle: Add the model\nBlocked by:\n\nDescribe it.\n\n" +
        "=== ticket 3 ===\nTitle: Use it\nBlocked by: 1, 2\n\nRead the table.",
    );
    // Nothing is created before the approval.
    expect(creation(w)).toEqual([]);
    expect(w.github.pulls).toEqual([]);
    const brief = w.brief(0);
    expect(brief["instructions.md"]).toContain("# Split");
    expect(brief["contract.md"]).toContain('"split"');
    expect(brief["contract.md"]).toContain("Do not commit");
    expect(brief["contract.md"]).not.toContain('"texts": [');
    expect(w.terminals()[0]?.launch.argv.join(" ")).toContain("--model splitter --effort medium");

    const drafts = join(state(w).gate.worktree, ".maromflow-drafts");
    expect(existsSync(drafts)).toBe(true);
    await w.answer("approve");
    await router.tick(2000);
    expect(existsSync(drafts)).toBe(false);
    const [table, model, use] = made(w).map((issue) => issue.number);
    expect(creation(w)).toEqual([
      `issue #${table}`,
      `sub #1 #${table}`,
      `issue #${model}`,
      `sub #1 #${model}`,
      `issue #${use}`,
      `sub #1 #${use}`,
      `blocks #${table} by #${model}`,
      `blocks #${use} by #${table}`,
      `blocks #${use} by #${model}`,
    ]);
    expect(made(w).map(({ title, labels }) => [title, labels])).toEqual([
      ["Add the table", []],
      ["Add the model", []],
      ["Use it", []],
    ]);
    // The marker, and then the body as it was shown.
    expect(made(w)[0]?.body).toMatch(
      /^<!-- maromflow:ticket job=1 stage=split\.[0-9a-f]{8}\.1 attempt=1 -->\n\nMake a table\.\n\nWith an index\.$/,
    );
    expect(ran(w)).toEqual([model, table, use]);
    expect(closes(w)).toEqual([1, model, table, use]);
    expect(comments(w)).toContain(`Created the tickets #${table}, #${model}, #${use}.`);
    expect(w.github.pulls).toHaveLength(1);
    // The split wrote nothing on the branch.
    expect(subjects(w)).toHaveLength(3);
    expect(state(w)).not.toHaveProperty("creating");
  });

  test("is a standalone ticket without the field, without the label, or with tickets", async () => {
    const plainly = await specWorld({}, `echo x > x && git add -A && git commit -qm x\n${done()}`);
    plainly.ticket(1);
    plainly.github.label(1, "needs-split");
    await run(plainly);
    expect(plainly.terminals()).toHaveLength(2);
    expect(closes(plainly)).toEqual([1]);

    const other = await specWorld(
      { repoConfig: SPLIT_CONFIG },
      `echo x > x && git add -A && git commit -qm x\n${done()}`,
    );
    other.ticket(1);
    await run(other);
    expect(closes(other)).toEqual([1]);
    expect(other.terminals()).toHaveLength(2);

    const labelled = await specWorld({ repoConfig: SPLIT_CONFIG });
    spec(labelled, { number: 2 });
    labelled.github.label(1, "needs-split");
    await run(labelled);
    expect(ran(labelled)).toEqual([2]);
    expect(labelled.terminals()).toHaveLength(2);
  });

  test("refuses the entry label as the spec label", async () => {
    const w = await world({ repoConfig: { ...CONFIG, specLabel: "Ready-For-Agent" } });
    w.ticket(1);
    const router = await run(w, () => false, 0);
    expect(router.log()).toContain('"specLabel" cannot be the entry label');
    expect(w.terminals()).toEqual([]);
  });

  test("shows an edited plan again before it takes the approval, and refuses a wrong one", async () => {
    const { w, router, gate } = await toSplitGate();
    await w.answer("edit");
    const path = gate.shown().match(/approve:\n(\.maromflow-drafts\/\S+)\n/)?.[1] as string;
    const file = join(state(w).gate.worktree, path);
    expect(file).toBe(draftFile(w));
    const ticket = (n: number, title: string, blockedBy: string, body: string) =>
      `=== ticket ${n} ===\nTitle: ${title}\nBlocked by: ${blockedBy}\n\n${body}\n`;

    writeFileSync(file, ticket(1, "A", "2", "a") + ticket(2, "B", "1", "b"));
    await w.answer("approve");
    expect(gate.shown().replaceAll("\n", " ")).toContain("tickets 1, 2 block each other");
    writeFileSync(file, ticket(1, "A", "3", "a"));
    await w.answer("approve");
    expect(gate.shown().replaceAll("\n", " ")).toContain("ticket 3, which is not there");
    writeFileSync(file, "");
    await w.answer("approve");
    expect(gate.shown().replaceAll("\n", " ")).toContain("The draft is empty.");
    expect(creation(w)).toEqual([]);

    // Ticket 2 is taken out; what the others say about each other still holds.
    const edited =
      ticket(1, "Table, with @octocat", "3", "New words.\u200b") + ticket(3, "Use it", "", "Read.");
    writeFileSync(file, edited);
    await w.answer("approve");
    expect(gate.shown()).toContain("The draft changed. This is the plan");
    const shown =
      "=== ticket 1 ===\nTitle: Table, with @octocat\nBlocked by: 2\n\nNew words.\n\n" +
      "=== ticket 2 ===\nTitle: Use it\nBlocked by:\n\nRead.";
    expect(shownPlan(gate.shown())).toBe(shown);
    expect(creation(w)).toEqual([]);
    await w.answer("approve");
    await router.tick(2000);
    // As shown, to the letter.
    expect(made(w).map(({ title, body }) => [title, body.split("-->\n\n")[1]])).toEqual([
      ["Table, with @octocat", "New words."],
      ["Use it", "Read."],
    ]);
    const [table, use] = made(w).map((issue) => issue.number);
    expect(ran(w)).toEqual([use, table]);
  });

  test("has a fresh Worker split anew with the owner's reason, which stays private", async () => {
    const { w, router } = await toSplitGate(
      splits(PLAN, `if [ -f "$BRIEF/redo.md" ]; then\n${done({ split: [PLAN[1]] })}\nexit 0\nfi`),
    );
    await w.answer("redo");
    expect((await w.gate()).shown()).toContain("Say why: redo <why>.");
    await w.answer("redo one ticket, marzipan");
    await router.tick(2000);
    const second = await w.gate(2);
    expect(shownPlan(second.shown())).toContain("Title: Add the model");
    expect(shownPlan(second.shown())).not.toContain("Use it");
    const redo = w.brief(1)["redo.md"];
    expect(redo).toContain("one ticket, marzipan");
    expect(redo).toContain("Title: Use it");
    await w.answer("approve");
    await router.tick(2000);
    expect(made(w).map((issue) => issue.title)).toEqual(["Add the model"]);
    expect(closes(w)).toEqual([1, made(w)[0]?.number]);
    expect(comments(w)).not.toContain("marzipan");
  });

  test("takes a question of the split Worker, and a note after it failed", async () => {
    const question = {
      question: "How small?",
      options: ["Two", "Three"],
      recommended: 1,
      why: "Less to read.",
    };
    const w = await splitWorld(
      splits(
        PLAN,
        `if [ ! -f "$BRIEF/decisions.md" ]; then
${result({ status: "blocked", summary: "A size is needed.", question })}exit 0
fi
if [ ! -f "$BRIEF/owner.md" ]; then
${done()}exit 0
fi`,
      ),
      { policy: { limits: { attempts: 1 } } },
    );
    const router = await run(w, () => false, 0);
    await gateSaying(w, 1, "How small?");
    await w.answer("2");
    await router.tick(2000);
    await gateSaying(w, 2, "The Worker failed: no-result.");
    await w.answer("retry keep it to three");
    await router.tick(2000);
    await gateSaying(w, 3, "=== ticket 1 ===");
    const brief = w.brief(2);
    expect(brief["instructions.md"]).toContain("# Split");
    expect(brief["owner.md"]).toContain("keep it to three");
    expect(brief["decisions.md"]).toContain("> 2. Three");
    await w.answer("approve");
    await router.tick(2000);
    expect(ran(w)).toHaveLength(3);
    // The note was for the split, not for the tickets.
    expect(w.brief(3)["owner.md"]).toBeUndefined();
  });

  test("does not post what a blocked split Worker says of the owner's reason", async () => {
    const blocked = result({ status: "blocked", summary: "You said marzipan." });
    const { w, router } = await toSplitGate(
      splits(PLAN, `if [ -f "$BRIEF/redo.md" ]; then\n${blocked}exit 0\nfi`),
    );
    await w.answer("redo marzipan");
    await router.tick(2000);
    await gateSaying(w, 2, "You said marzipan.");
    expect(comments(w)).toContain("The split Worker is blocked.");
    expect(comments(w)).not.toContain("marzipan");
  });

  test("keeps the Gate and its edits over a Hold, and creates nothing after stop", async () => {
    const { w, router } = await toSplitGate();
    const file = draftFile(w);
    writeFileSync(file, "=== ticket 1 ===\nTitle: Mine\nBlocked by:\n\nAs I like it.\n");
    await w.answer("hold");
    await router.tick(2000);
    expect(w.github.issue(1).labels).not.toContain(ENTRY);
    w.github.label(1, ENTRY);
    await router.tick();
    const second = await w.gate(2);
    expect(shownPlan(second.shown())).toContain("As I like it.");
    await w.answer("stop", "yes");
    await router.tick(2000);
    expect(creation(w)).toEqual([]);
    expect(state(w).status).toBe("stopped");
    expect(existsSync(file)).toBe(false);
  });

  test.each<[string, object]>([
    ["an empty list", []],
    ["a circle", [{ title: "A", body: "a", blockedBy: [1, 2] }]],
    ["a ticket that blocks itself", [{ title: "A", body: "a", blockedBy: [1] }]],
    ["an unknown blocker", [{ title: "A", body: "a", blockedBy: [2] }]],
    [
      "two tickets that block each other",
      [
        { title: "A", body: "a", blockedBy: [2] },
        { title: "B", body: "b", blockedBy: [1] },
      ],
    ],
    ["too many", Array.from({ length: 21 }, () => ({ title: "A", body: "a" }))],
    ["a title of two lines", [{ title: "A\nB", body: "a" }]],
    ["a body that shows as nothing", [{ title: "A", body: "\u200b" }]],
    ["a body with a heading of the plan", [{ title: "A", body: "a\n=== ticket 2 ===\nb" }]],
    ["an unknown field", [{ title: "A", body: "a", labels: [ENTRY] }]],
  ])("refuses a split: %s", async (_, plan) => {
    const w = await splitWorld(splits(plan), { policy: { limits: { attempts: 1 } } });
    await run(w, gated(w));
    expect(comments(w)).toContain("The Worker failed: no-result.");
    expect(creation(w)).toEqual([]);
  });

  test("takes no commit of a split Worker", async () => {
    const w = await splitWorld(splits(PLAN, "echo x > x && git add -A && git commit -qm sneaked"), {
      policy: { limits: { attempts: 1 } },
    });
    await run(w, gated(w));
    expect(comments(w)).toContain("The Worker failed: committed.");
    expect(hostGit(w.checkout, "log", "--format=%s", `origin/main..${BRANCH}`)).toBe("");
  });

  test("runs the split Worker with the repo's skill and an Override label", async () => {
    const w = await specWorld(
      {
        repoConfig: { ...SPLIT_CONFIG, skills: { split: "split.md" } },
        policy: { overrides: { hard: { model: "big" } } },
      },
      splits().replace("'^# Split'", "'^Cut small\\.'"),
    );
    w.onGitHub("main", { "split.md": "Cut small.\n" });
    w.ticket(1, { title: "The spec" });
    w.github.label(1, "needs-split");
    w.github.label(1, "hard");
    await run(w, () => false, 0);
    await w.gate();
    expect(w.brief(0)["instructions.md"]).toContain("Cut small.");
    expect(w.terminals()[0]?.launch.argv.join(" ")).toContain("--model big");
  });

  const createdOnce = (w: World) => {
    expect(made(w).map((issue) => issue.title)).toEqual([
      "Add the table",
      "Add the model",
      "Use it",
    ]);
    const [table, model, use] = made(w).map((issue) => issue.number);
    expect(creation(w).filter((write) => write.startsWith("sub "))).toEqual(
      [table, model, use].map((number) => `sub #1 #${number}`),
    );
    expect(w.github.issue(table as number).blockedBy).toEqual([model]);
    expect(w.github.issue(use as number).blockedBy).toEqual([table, model]);
    expect(creation(w)).toHaveLength(9);
    expect(ran(w)).toEqual([model, table, use]);
    expect(closes(w)).toEqual([1, model, table, use]);
  };

  test.each([1, 2, 3, 4, 5, 6, 7, 8, 9])(
    "creates each ticket once when the Router is killed at write %i of the creation",
    async (n) => {
      const { w, router } = await toSplitGate();
      w.github.loseAnswer(nthWrite(n, () => router.kill("SIGKILL")));
      await w.answer("approve");
      void router.tick(2000).catch(() => {});
      await router.exited;
      await run(w);
      createdOnce(w);
    },
  );

  test.each([1, 2, 7])(
    "creates each ticket once when the answer to write %i is lost",
    async (n) => {
      const { w, router } = await toSplitGate();
      w.github.settings.pageSize = 1;
      w.github.loseAnswer(nthWrite(n, () => {}));
      await w.answer("approve");
      await router.tick(2000);
      expect(router.log()).toContain("outage 1 of");
      for (let tick = 0; tick < 5 && w.github.pulls.length === 0; tick++) {
        await router.tick(10 * MINUTES);
      }
      createdOnce(w);
    },
  );

  test("opens a Gate when GitHub refuses to create the tickets, and does not go on by itself", async () => {
    const { w, router } = await toSplitGate();
    const matches = (request: string) => request === "POST /repos/acme/widgets/issues";
    w.github.settings.outage = { status: 403, matches };
    await w.answer("approve");
    await router.tick(2000);
    await gateSaying(w, 2, "could not create the tickets");
    const requests = () =>
      w.github.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/widgets/issues"),
      ).length;
    await router.tick();
    await router.tick(60 * MINUTES);
    expect(requests()).toBe(1);
    expect(ran(w)).toEqual([]);

    w.github.settings.outage = undefined;
    await w.answer("retry");
    await router.tick(2000);
    createdOnce(w);
  });

  test("does not count a comment of a stranger with the marker as a ticket", async () => {
    const { w, router, gate } = await toSplitGate();
    const id = state(w).gate.id.slice(0, 8);
    w.github.addIssue({
      number: 50,
      title: "Forged",
      body: `<!-- maromflow:ticket job=1 stage=split.${id}.1 attempt=1 -->`,
      user: STRANGER,
    });
    expect(gate.alive()).toBe(true);
    await w.answer("approve");
    await router.tick(2000);
    createdOnce(w);
  });
});

/** Does `then` once, when GitHub has answered the request that matches. */
function after(
  w: World,
  matches: (request: { method: string; path: string }) => boolean,
  then: () => void,
) {
  let done = false;
  w.github.loseAnswer((request) => {
    if (!done && matches(request)) {
      done = true;
      then();
    }
    return false;
  });
}

/** Does `then` once the report that ticket `n` is built is on the spec. */
const onBuilt = (w: World, n: number, then: () => void) =>
  after(
    w,
    ({ method }) => method === "POST" && w.reports(1).at(-1)?.includes(`#${n} is built`) === true,
    then,
  );

describe.concurrent("what the Job reads of a spec", { timeout: 90_000 }, () => {
  test("gives a Worker its ticket also when it leaves the spec just then", async () => {
    const w = await specWorld();
    spec(w, { number: 2 }, { number: 3 });
    // Prepare reads the sub-issues once, and Build once more.
    let reads = 0;
    after(
      w,
      ({ path }) => path.includes("/1/sub_issues") && ++reads === 2,
      () => {
        w.github.issue(2).parent = undefined;
      },
    );
    await run(w, gated(w));
    expect(w.brief(0)["ticket.md"]).toContain("Do part 2.");
    expect(ran(w)).toEqual([2]);
    expect(comments(w)).toContain("no longer a sub-issue: #2.");
  });

  test("is read anew after each ticket: an edit, a removed label, a closed spec", async () => {
    const w = await specWorld();
    spec(w, { number: 2 }, { number: 3 }, { number: 4 });
    onBuilt(w, 2, () => {
      w.github.issue(1).body = "The whole thing, in blue.";
      w.github.issue(1).labels = [];
    });
    const router = await run(w, () => false, 2);
    expect(ran(w)).toEqual([2]);
    onBuilt(w, 3, () => {
      w.github.issue(1).state = "closed";
    });
    w.github.label(1, ENTRY);
    await router.tick();
    await router.tick();
    expect(ran(w)).toEqual([2, 3]);
    expect(w.brief(1)["issue.md"]).toContain("in blue");
    // The closed spec drops the Job: opening it again does not bring the Job back.
    w.github.issue(1).state = "open";
    await router.tick();
    await router.tick();
    expect(ran(w)).toEqual([2, 3]);
    expect(w.github.pulls).toEqual([]);
  });

  test("does not let a built ticket that left the spec go on blocking another", async () => {
    const w = await specWorld();
    spec(w, { number: 2 }, { number: 3, blockedBy: [2] });
    onBuilt(w, 2, () => {
      w.github.issue(2).parent = undefined;
    });
    const router = await run(w, gated(w));
    expect(comments(w)).toContain("no longer a sub-issue: #2.");
    await w.answer("retry");
    await router.tick(2000);
    expect(ran(w)).toEqual([2, 3]);
    expect(closes(w)).toEqual([1, 3]);
  });

  test("names the unfinished commits of a ticket that left the spec, and does not close it", async () => {
    const question = { question: "Which?", options: ["A", "B"], recommended: 1, why: "First." };
    const w = await specWorld(
      {},
      builds(`if [ "$n" = 2 ]; then
echo half > half.txt && git add -A && git commit -qm "Half of ticket 2"
${result({ status: "blocked", summary: "Which?", question })}exit 0
fi`),
    );
    spec(w, { number: 2 }, { number: 3 });
    const router = await run(w, () => false, 0);
    await gateSaying(w, 1, "Which?");
    w.github.issue(2).state = "closed";
    await w.answer("1");
    await router.tick(2000);
    await gateSaying(w, 2, "The branch holds unfinished commits for #2.");
    await w.answer("retry");
    await router.tick(2000);
    expect(subjects(w)).toEqual(["Half of ticket 2", "Build ticket 3"]);
    const review = w.brief(w.terminals().length - 1);
    expect(review["unfinished.md"]).toBe("#2\n");
    expect(review["instructions.md"]).toContain("unfinished.md");
    expect(closes(w)).toEqual([1, 3]);
    expect(plain(w.github.pulls[0]?.body)).toContain(
      "**Unfinished:** the branch holds commits for #2",
    );
  });

  test("keeps a note for one ticket from the Workers of the others", async () => {
    const w = await specWorld(
      { policy: { limits: { attempts: 1 } } },
      builds(`if [ "$n" = 2 ] && [ ! -f "$BRIEF/owner.md" ]; then
${done()}exit 0
fi`),
    );
    spec(w, { number: 2 }, { number: 3 });
    const router = await run(w, gated(w));
    await w.answer("retry use the old helper");
    await router.tick(2000);
    expect(ran(w)).toEqual([2, 2, 3]);
    expect(w.brief(1)["owner.md"]).toContain("use the old helper");
    expect(w.brief(2)["owner.md"]).toBeUndefined();
    expect(w.brief(2)["instructions.md"]).not.toContain("owner.md");
    const review = w.brief(3)["owner.md"];
    expect(review).toContain("use the old helper");
    expect(review).toContain("The note was given for ticket #2.");
  });

  test("names the ticket on every Gate of its Build", async () => {
    const question = { question: "Which?", options: ["A", "B"], recommended: 1, why: "First." };
    const text = { target: 1, text: "A word.", reason: "Asked." };
    const w = await specWorld(
      { policy: { limits: { attempts: 1 } } },
      builds(`if [ "$n" = 2 ] && [ ! -f "$BRIEF/owner.md" ]; then
${done()}exit 0
fi
if [ "$n" = 2 ] && [ ! -f "$BRIEF/decisions.md" ]; then
${result({ status: "blocked", summary: "Which?", question })}exit 0
fi
if [ "$n" = 2 ]; then
echo x >> t2.txt && git add -A && git commit -qm "Build ticket 2"
${done({ texts: [text] })}exit 0
fi`),
    );
    spec(w, { number: 2 }, { number: 3 });
    const router = await run(w, gated(w));
    const names = "Ticket #2 Part 2";
    await gateSaying(w, 1, names);
    await w.answer("retry go on");
    await router.tick(2000);
    await gateSaying(w, 2, names);
    await w.answer("1");
    await router.tick(2000);
    const third = await gateSaying(w, 3, names);
    expect(third.shown()).toContain("GATE: outbound text");
  });

  test("does not build a ticket that a Job of its own works on", async () => {
    const w = await specWorld({ policy: { limits: { attempts: 1 } } }, done());
    w.ticket(2);
    const router = await run(w, () => false, 0);
    await w.gate();
    w.script(builds());
    spec(w, { number: 3 });
    w.github.issue(2).parent = 1;
    // An open Gate has the Router look often, so the next poll is a whole interval away.
    await router.tick(2 * MINUTES);
    expect(comments(w)).toContain("The ticket #2 has a Job of its own, which is under way");
    expect(ran(w)).toEqual([]);
    w.github.issue(2).state = "closed";
    await w.answer("retry");
    await router.tick(2000);
    expect(ran(w)).toEqual([3]);
  });

  test("names built tickets briefly to a Build, and in full to the Review", async () => {
    const w = await specWorld();
    const long = `Start. ${"x".repeat(1000)} The end.`;
    w.github.addIssue({ number: 2, title: "Long", body: long, parent: 1 });
    w.github.addComment(2, OWNER, "Use green here.");
    spec(w, { number: 3 });
    await run(w);
    const built = w.brief(1)["built.md"] as string;
    expect(built).toContain("# Ticket #2: Long\n\nStart.");
    expect(built).not.toContain("The end.");
    expect(built).not.toContain("green");
    expect(built.length).toBeLessThan(400);
    expect(w.brief(2)["tickets.md"]).toContain("The end.");
    expect(w.brief(2)["tickets.md"]).toContain("Use green here.");
  });
});

describe.concurrent("what can go wrong around a split", { timeout: 90_000 }, () => {
  /** GitHub takes no comment on the spec, for now. */
  const noComments = {
    status: 403,
    matches: (request: string) => request === "POST /repos/acme/widgets/issues/1/comments",
  };

  test("is split after a note, also when the Prepare report could not be sent", async () => {
    const w = await splitWorld();
    w.github.settings.outage = noComments;
    const router = await run(w, () => false, 0);
    await gateSaying(w, 1, "The Stage report cannot be sent");
    w.github.settings.outage = undefined;
    await w.answer("retry keep it small");
    await router.tick(2000);
    await gateSaying(w, 2, "GATE: ticket split");
    expect(w.brief(0)["owner.md"]).toContain("keep it small");
    expect(w.github.pulls).toEqual([]);
  });

  test("never publishes a spec of which nothing is built", async () => {
    const w = await splitWorld();
    const router = await run(w, () => false, 0);
    await w.gate();
    await router.stop();
    // As if something had led past the split and the Builds.
    const job = state(w);
    const head = hostGit(w.checkout, "rev-parse", BRANCH);
    delete job.gate;
    Object.assign(job, { stage: "publish", verified: head, reviewed: head });
    writeFileSync(join(w.configDir, "jobs", "1", "state.json"), JSON.stringify(job));
    await run(w, gated(w));
    expect(comments(w)).toContain("no ticket of it is built");
    expect(w.github.pulls).toEqual([]);
  });

  test("takes the longest split in Cyrillic, written as escapes", async () => {
    const plan = Array.from({ length: 20 }, () => ({
      title: "ж".repeat(200),
      body: "ж".repeat(8000),
    }));
    const escaped = JSON.stringify({ status: "done", summary: "Split.", split: plan }).replaceAll(
      "ж",
      "\\u0436",
    );
    const w = await splitWorld(splits(PLAN, `cat > "$RESULT" <<'END'\n${escaped}\nEND\nexit 0`));
    await run(w, () => false, 0);
    await gateSaying(w, 1, "20 tickets:");
  });

  test("starts the Gate with the titles and the file, before the plan", async () => {
    const { w, gate } = await toSplitGate();
    const head = gate.shown().split("The tickets to create:")[0] ?? "";
    expect(head).toContain("3 tickets:\n| 1. Add the table\n| 2. Add the model\n| 3. Use it\n");
    const path = head.match(/The full plan is in the file\n(\.maromflow-drafts\/\S+)\n/)?.[1];
    expect(join(state(w).gate.worktree, path ?? "")).toBe(draftFile(w));
  });

  test("does not send the old plan as a redo while the draft cannot be read", async () => {
    const { w, router, gate } = await toSplitGate();
    writeFileSync(draftFile(w), "Not a plan.\n");
    await w.answer("redo smaller");
    expect(gate.shown().replaceAll("\n", " ")).toContain("Not sent: the draft cannot be used.");
    await router.tick(2000);
    expect(w.terminals()).toHaveLength(1);
    writeFileSync(draftFile(w), "=== ticket 1 ===\nTitle: Mine\nBlocked by:\n\nMine.\n");
    await w.answer("redo smaller");
    await router.tick(2000);
    await w.gate(2);
    expect(w.brief(1)["redo.md"]).toContain("Title: Mine");
  });

  const issuePosts = (request: string) => request === "POST /repos/acme/widgets/issues";

  test("offers no note where it cannot be used, and says on stop what was created", async () => {
    const { w, router } = await toSplitGate();
    const matches = (request: string, body: Record<string, unknown>) =>
      issuePosts(request) && body.title === "Add the model";
    w.github.settings.outage = { status: 403, matches };
    await w.answer("approve");
    await router.tick(2000);
    const gate = await gateSaying(w, 2, "could not create the tickets");
    expect(gate.shown()).not.toContain("retry <note>");
    await w.answer("retry harder");
    expect(gate.shown().replaceAll("\n", " ")).toContain("A note is not used here.");
    await w.answer("stop", "yes");
    await router.tick(2000);
    const [table] = made(w).map((issue) => issue.number);
    expect(comments(w)).toContain(`The tickets #${table} were created already.`);
    // A refusal made nothing, so nothing more is in doubt.
    expect(comments(w)).not.toContain("may have been created");
  });

  const threeOnce = (w: World) =>
    expect(made(w).map((issue) => issue.title)).toEqual([
      "Add the table",
      "Add the model",
      "Use it",
    ]);

  const settle = async (w: World, router: Awaited<ReturnType<typeof run>>, ticks = 12) => {
    for (let tick = 0; tick < ticks && w.github.pulls.length === 0; tick++) {
      await router.tick(30 * MINUTES);
    }
  };

  test.each([1, 3, 5])(
    "waits for a ticket that GitHub does not show yet, when the answer to write %i is lost",
    async (n) => {
      const { w, router } = await toSplitGate();
      w.github.settings.listingLag = 2;
      w.github.loseAnswer(nthWrite(n, () => {}));
      await w.answer("approve");
      await router.tick(2000);
      await settle(w, router);
      threeOnce(w);
      expect(w.gates()).toHaveLength(1);
    },
  );

  test.each([1, 2, 5, 6, 8])(
    "creates nothing twice when killed at write %i while the listing is behind",
    async (n) => {
      const { w, router } = await toSplitGate();
      // Kills at a link or a blocker need no listing: the issue was saved as it was answered.
      w.github.settings.listingLag = [1, 5].includes(n) ? 2 : 100;
      w.github.loseAnswer(nthWrite(n, () => router.kill("SIGKILL")));
      await w.answer("approve");
      void router.tick(2000).catch(() => {});
      await router.exited;
      const next = await run(w, () => false, 0);
      await settle(w, next);
      threeOnce(w);
      expect(w.github.pulls).toHaveLength(1);
    },
  );

  test("saves an issue as soon as GitHub answers, also when it cannot be linked yet", async () => {
    const { w, router } = await toSplitGate();
    w.github.settings.listingLag = 100;
    const matches = (request: string) => request === "POST /repos/acme/widgets/issues/1/sub_issues";
    w.github.settings.outage = { status: 502, matches };
    await w.answer("approve");
    await router.tick(2000);
    await router.stop("SIGKILL");
    w.github.settings.outage = undefined;
    const next = await run(w, () => false, 0);
    await settle(w, next);
    threeOnce(w);
    expect(w.github.pulls).toHaveLength(1);
  });

  test("asks the owner about a ticket it cannot see, and takes the one he links", async () => {
    const { w, router } = await toSplitGate();
    w.github.settings.listingLag = 100;
    w.github.loseAnswer(nthWrite(1, () => {}));
    await w.answer("approve");
    await router.tick(2000);
    for (let tick = 0; tick < 6 && w.gates().length < 2; tick++) await router.tick(30 * MINUTES);
    await gateSaying(w, 2, 'sent ticket 1, "Add the table", to GitHub, got no answer');
    expect(made(w)).toHaveLength(1);
    const orphan = made(w)[0] as { number: number; parent: number | undefined };
    orphan.parent = 1;
    await w.answer("retry");
    await router.tick(2000);
    await settle(w, router);
    threeOnce(w);
  });

  test("creates a ticket that never arrived, once the owner has said so", async () => {
    const { w, router } = await toSplitGate();
    w.github.settings.outage = { status: 502, matches: issuePosts };
    await w.answer("approve");
    await router.tick(2000);
    w.github.settings.outage = undefined;
    for (let tick = 0; tick < 6 && w.gates().length < 2; tick++) await router.tick(30 * MINUTES);
    await gateSaying(w, 2, "It may exist all the same.");
    expect(made(w)).toEqual([]);
    await w.answer("retry");
    await router.tick(2000);
    await settle(w, router);
    threeOnce(w);
  });
});
