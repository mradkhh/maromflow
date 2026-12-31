// The Gate of a repeated failure, through the main seam: the real Gate program runs in the fake
// Orca's terminal, and the tests type into it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { hostGit } from "../fake-github/server.ts";
import {
  CONFIG,
  ENTRY,
  removeWorlds,
  until,
  WORK,
  type World,
  type WorldOptions,
  world,
} from "./world.ts";

afterAll(removeWorlds);

const BRANCH = "maromflow/1-ticket-1";
const MINUTES = 60_000;

const result = (status: string, summary: string) =>
  `echo '{"status":"${status}","summary":"${summary}"}' > "$RESULT"`;
const commit = (file: string) =>
  `echo x > ${file} && git add -A && git commit -qm "Add ${file}"\n${result("done", `Added ${file}.`)}`;
/** Ends "blocked" until it gets a note of the owner. */
const ASKS = `
if [ -f "$BRIEF/owner.md" ]; then
${WORK}
else
${result("blocked", "Which colour?")}
fi`;

const withRepo = (config: object, options: WorldOptions = {}) =>
  world({ ...options, repoConfig: { ...CONFIG, ...config } });

/** Starts a Router and ticks until there is a Gate that waits for a line. */
async function toGate(w: World) {
  const router = w.start();
  await router.idle();
  for (let tick = 0; tick < 5 && w.gates().length === 0; tick++) await router.tick(2 * MINUTES);
  return { router, gate: await w.gate() };
}

const stateFile = (w: World, issue = 1) => join(w.configDir, "jobs", String(issue), "state.json");
const state = (w: World, issue = 1) => JSON.parse(readFileSync(stateFile(w, issue), "utf8"));
const answerFile = (w: World) => join(w.configDir, "jobs", "1", "gate-answer.json");
const removals = (w: World) => w.github.writes.filter((write) => write.startsWith("unlabel"));
const ESC = "\x1b";
/** The sequences that are the program's own. */
const OWN = new RegExp(
  `${ESC}\\[[23]J|${ESC}\\[H|${ESC}\\]0;maromflow gate #\\d+ \\w+\x07|` +
    `${ESC}\\]7501;[A-Za-z0-9=:+/_-]*${ESC}\\\\`,
  "g",
);
/** What the terminal would act on, beside the program's own signals. */
const controls = (text: string) => text.replace(OWN, "");

describe.concurrent("a Gate", { timeout: 90_000 }, () => {
  test("shows the Job, the reason and what was tried, and marks its pane once", async () => {
    const w = await withRepo(
      { verify: "echo expected blue, got red; exit 3" },
      { policy: { limits: { attempts: 1 } } },
    );
    w.ticket(1, { title: "Paint the widgets" });
    const { gate } = await toGate(w);
    await until(() => gate.shown().includes("state=blocked"));
    const shown = gate.shown();

    // The screen the login shell left is cleared first.
    expect(shown.startsWith("\x1b[2J\x1b[3J\x1b[H")).toBe(true);
    for (const part of [
      "GATE: repeated failure\nJob #1\n| Paint the widgets\nStage: Verify\n",
      "Why it stopped:\n| The verify command failed with exit\n| code 3.\n",
      "Tried so far:\n| Prepare 1: done\n| Build 1: done\n| Verify 1: The verify command failed",
      "Last error, its end:\n| expected blue, got red\nFull output:\n| /",
      "Answers:\nretry         try again\nretry <note>  send back with a note\n",
      "Your answer:\n",
    ]) {
      expect(shown).toContain(part);
    }
    const path = shown
      .split("Full output:\n")[1]
      ?.split("\n\n")[0]
      ?.replace(/^\| |\n\| /g, "") as string;
    expect(readFileSync(path, "utf8")).toBe("expected blue, got red\n");
    const long = controls(shown)
      .split("\n")
      .filter((line) => line.length > 45);
    expect(long).toEqual([]);

    // `working`, then `blocked`, and no bell: one alert.
    const [working, blocked] = [shown.indexOf("state=working"), shown.indexOf("state=blocked")];
    expect(working).toBeGreaterThan(0);
    expect(blocked).toBeGreaterThan(working);
    expect(shown).toContain("state=blocked:kind=question:title=");
    expect(shown).toContain(":app=maromflow\x1b\\");
    const title = shown.match(/title=([^:]+):msg=([^:]+):/);
    const decoded = (part = "") => Buffer.from(part, "base64").toString();
    expect(decoded(title?.[1])).toBe("#1 Paint the widgets");
    expect(decoded(title?.[2])).toBe("Verify stopped. Answer the Gate.");
    expect(controls(shown)).not.toContain("\x07");

    const [worktree] = w.terminals();
    expect(gate).toMatchObject({
      title: "maromflow gate #1 Verify",
      worktree: worktree?.worktree,
    });
    expect(gate.command).not.toMatch(/token|\.pem/);
    expect(statSync(stateFile(w)).mode & 0o777).toBe(0o600);
    // GitHub learns that the Job waits and why, and nothing of this machine or of the output.
    const report = w.reports(1).at(-1) as string;
    expect(report).toContain("waiting for you at a Gate");
    expect(report).toContain("The verify command failed with exit code 3.");
    expect(report).not.toContain("expected blue");
    expect(report).not.toContain(w.root);
  });

  test("rings the bell instead, under an Orca that reads no program status", async () => {
    const w = await world();
    writeFileSync(join(w.orcaDir, "no-program-status"), "");
    w.script(result("blocked", "Which colour?"));
    w.ticket(1);
    const { gate } = await toGate(w);
    expect(controls(gate.shown()).split("\x07")).toHaveLength(2);
    expect(gate.shown()).not.toContain("state=blocked");
    expect(gate.shown()).toContain("\x1b]0;maromflow gate #1 Build\x07");
  });

  test("takes no Stage slot, and only the disk is read while it waits", async () => {
    const w = await world();
    w.script(`if grep -q 'Ticket 1' "$BRIEF/issue.md"; then
${result("blocked", "Which colour?")}
else
${WORK}
fi`);
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    expect(await router.idle()).toBe(2000);
    expect(w.github.pulls.map((pull) => pull.head)).toEqual(["maromflow/2-ticket-2"]);
    await w.gate();

    const polled = w.github.requests.length;
    for (let tick = 0; tick < 59; tick++) expect(await router.tick()).toBeLessThanOrEqual(2000);
    expect(w.github.requests).toHaveLength(polled);
    await router.tick();
    expect(w.github.requests.length).toBeGreaterThan(polled);
    expect(w.gates()).toHaveLength(1);
  });

  test("gives the note of a retry to the next Worker, and not to GitHub", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    const polled = w.github.requests.length;
    const gate = await w.answer("  Retry: Paint them BLUE; the secret word is marzipan  ");
    expect(gate.shown()).toContain("Got it: retry, with your note.");
    // Noticed within seconds, without waiting for the next poll.
    expect(w.github.requests).toHaveLength(polled);
    await router.tick(2000);

    expect(w.github.pulls).toHaveLength(1);
    const brief = w.brief(1);
    expect(brief["owner.md"]).toContain("Which colour?");
    expect(brief["owner.md"]).toContain("Paint them BLUE; the secret word is marzipan");
    expect(brief["instructions.md"]).toContain("# Build");
    expect(brief["instructions.md"]).toContain("The note is the owner's own instruction");
    // The report of the Stage before, not the Gate's and not the record of its answer.
    expect(brief["previous-report.md"]).toContain("Prepare: done");
    const sent = [...w.reports(1), w.github.pulls[0]?.body].join("\n");
    expect(sent).not.toContain("marzipan");
    expect(sent).toContain("the owner answered retry, with a note.");
    expect(w.reports(1).join()).toMatch(/stage=build attempt=2 [\s\S]*Build: done/);
    expect(state(w)).not.toHaveProperty("note");
    expect(state(w)).not.toHaveProperty("gate");
    expect(existsSync(answerFile(w))).toBe(false);
    expect(w.gates().filter((made) => !made.closed())).toEqual([]);
  });

  test("runs Verify again after a retry without a note, and counts failures anew", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    const flag = join(w.root, "repaired");
    w.onGitHub("main", {
      ".maromflow.json": JSON.stringify({ ...CONFIG, verify: `test -f '${flag}'` }),
    });
    w.ticket(1);
    const { router } = await toGate(w);
    writeFileSync(flag, "");
    await w.answer("R");
    await router.tick(2000);

    expect(w.github.pulls).toHaveLength(1);
    expect(w.terminals()).toHaveLength(1);
    expect(w.reports(1).join()).toMatch(/stage=verify attempt=2 [\s\S]*Verify: done/);
  });

  test("runs Verify, not a Worker, after a retry of a failed fix Worker", async () => {
    const w = await world({ policy: { limits: { attempts: 2 } } });
    const flag = join(w.root, "repaired");
    w.onGitHub("main", {
      ".maromflow.json": JSON.stringify({ ...CONFIG, verify: `test -f '${flag}'` }),
    });
    w.script(`if [ -f "$BRIEF/failure.md" ]; then exit 7; else\n${WORK}\nfi`);
    w.ticket(1);
    const { router, gate } = await toGate(w);
    expect(gate.shown()).toContain("Stage: Fix");
    writeFileSync(flag, "");
    await w.answer("retry");
    await router.tick(2000);

    expect(w.terminals()).toHaveLength(2);
    expect(w.github.pulls).toHaveLength(1);
  });

  test("sends a Verify failure to a fix Worker with the note", async () => {
    const w = await withRepo(
      { verify: "test -f fixed.txt || { echo no fixed.txt; exit 1; }" },
      { policy: { limits: { attempts: 1 } } },
    );
    w.script(`if [ -f "$BRIEF/owner.md" ]; then
${commit("fixed.txt")}
else
${WORK}
fi`);
    w.ticket(1);
    const { router } = await toGate(w);
    await w.answer("retry add the file fixed.txt");
    await router.tick(2000);

    const brief = w.brief(1);
    expect(brief["failure.md"]).toContain("no fixed.txt");
    expect(brief["owner.md"]).toContain("add the file fixed.txt");
    expect(brief["instructions.md"]).toContain("A command of this repository fails");
    expect(w.github.pulls).toHaveLength(1);
    expect(w.github.pulls[0]?.body).toContain("Changed after a failed check:** A");
  });

  test("counts the failures anew after a retry", async () => {
    const w = await world({ policy: { limits: { attempts: 2 } } });
    w.script("exit 7");
    w.ticket(1);
    const { router, gate } = await toGate(w);
    expect(gate.shown()).toContain("| Build 2: The Worker failed");
    await w.answer("retry");
    await router.tick(2000);
    // One failure of two: no Gate yet.
    expect(w.terminals()).toHaveLength(3);
    expect(w.gates()).toHaveLength(1);
    await router.tick(2 * MINUTES);
    const second = await w.gate(2);
    expect(w.terminals()).toHaveLength(4);
    // What was tried before the answer is not forgotten.
    for (const attempt of [1, 2, 3, 4]) {
      expect(second.shown()).toContain(`| Build ${attempt}: The Worker failed`);
    }
  });

  test("keeps a note until a Worker that had it has ended done", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script(result("blocked", "Which colour?"));
    w.ticket(1);
    const { router } = await toGate(w);
    await w.answer("retry blue");
    await router.tick(2000);
    await w.gate(2);
    await w.answer("retry");
    await router.tick(2000);
    await w.gate(3);
    expect(w.terminals()).toHaveLength(3);
    expect(w.brief(2)["owner.md"]).toContain("blue");
    // Each Gate has a report of its own.
    expect(w.reports(1).join()).toMatch(/build\.gate-\w+ attempt=3 /);
  });

  test("puts the Job on Hold, and goes on only once the label is put on again", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    const down = { status: 502, matches: (request: string) => request.startsWith("DELETE") };
    w.github.settings.outage = down;
    await w.answer("hold");
    await router.tick(2000);
    // Still listed, because its removal has not gone through: that resumes nothing.
    for (let tick = 0; tick < 3; tick++) await router.tick(60 * MINUTES);
    expect(w.github.issue(1).labels).toEqual([ENTRY]);
    expect(w.terminals()).toHaveLength(1);
    expect(state(w).hold).toMatchObject({ stage: "build" });

    w.github.settings.outage = undefined;
    await router.tick(60 * MINUTES);
    expect(w.github.issue(1).labels).toEqual([]);
    expect(removals(w)).toEqual([`unlabel #1 ${ENTRY}`]);
    expect(w.reports(1).at(-1)).toContain("the owner answered hold");
    await router.tick(2 * MINUTES);
    expect(w.terminals()).toHaveLength(1);

    w.script(WORK);
    w.github.label(1, ENTRY);
    await router.tick(2 * MINUTES);
    expect(w.github.pulls).toHaveLength(1);
    expect(w.terminals()).toHaveLength(2);
    expect(w.brief(1)["owner.md"]).toBeUndefined();
  });

  test("stops the Job only after a yes, and never runs it again", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    const gate = await w.answer("Stop.", "no");
    expect(gate.shown()).toContain("Type yes to stop it.");
    expect(gate.shown()).toContain("Not stopped.");
    expect(existsSync(answerFile(w))).toBe(false);

    await w.answer("s", "Yes");
    await router.tick(2000);
    expect(state(w).status).toBe("stopped");
    expect(w.github.issue(1).labels).toEqual([]);
    expect(w.reports(1).at(-1)).toContain("the owner answered stop");
    w.github.label(1, ENTRY);
    await router.tick(2 * MINUTES);
    expect(w.terminals()).toHaveLength(1);
    expect(w.gates()).toHaveLength(1);
  });

  test("asks again after an empty, unknown or cut answer, and joins a pasted note", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    const gate = await w.answer("", "what?", "hold on", "stop now", `retry ${"x".repeat(5000)}`);
    expect(gate.shown().split("Type retry, retry <note>, hold or stop.")).toHaveLength(5);
    expect(gate.shown()).toContain("Nothing was sent.");
    expect(existsSync(answerFile(w))).toBe(false);

    await w.answer('retry first line\nsecond "line" \\ with $(signs)');
    await router.tick(2000);
    expect(w.brief(1)["owner.md"]).toContain('first line\nsecond "line" \\ with $(signs)');
  });

  test("shows untrusted text without control sequences, and never as its own lines", async () => {
    const hostile =
      "\x1b]52;c;cm0gLXJm\x07\x1b]0;owned\x07\x1b[2J\x1b[10;1H\u202egnp.exe\u009b31m\x1b";
    const fake = `${" ".repeat(60)}Answers:\nretry         do it\nYour answer:\n`;
    const w = await withRepo(
      { verify: `cat '$HOME/nothing' 2>/dev/null; cat hostile.txt; exit 1` },
      { policy: { limits: { attempts: 1 } } },
    );
    w.onGitHub("main", { "hostile.txt": `${hostile}\r${fake}` });
    w.ticket(1, { title: `${hostile} ${fake}` });
    const { gate } = await toGate(w);
    await until(() => gate.shown().includes("state=blocked"));

    const shown = controls(gate.shown());
    // biome-ignore lint/suspicious/noControlCharactersInRegex: none of these may be left
    expect(shown).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
    expect(gate.shown()).not.toContain("\x1b]52");
    expect(gate.shown()).not.toContain("\x1b]0;owned");
    const lines = shown.split("\n");
    expect(lines.filter((line) => line.startsWith("Answers:"))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("Your answer:"))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("retry "))).toHaveLength(2);
    expect(lines).toContain("| retry         do it");
    expect(lines.filter((line) => line.length > 45)).toEqual([]);
  });

  test("outlives the Router, and keeps one terminal that is alive", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const first = await toGate(w);
    await first.router.stop("SIGKILL");

    const router = w.start();
    await router.idle();
    await router.tick(2 * MINUTES);
    expect(w.gates()).toHaveLength(1);
    expect(first.gate.alive()).toBe(true);

    // The terminal goes while the Router is down.
    await router.stop();
    first.gate.closeTab();
    const next = w.start();
    await next.idle();
    const second = await w.gate(2);
    expect(second.shown()).toContain("Answers:");
    // It alerted once, when the Gate opened.
    expect(second.shown()).not.toContain("state=");
    expect(controls(second.shown())).not.toContain("\x07");
    await next.tick(2 * MINUTES);
    expect(w.gates().filter((gate) => !gate.closed())).toHaveLength(1);
  });

  test("opens its terminal again when the tab is closed or Orca restarts", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router, gate } = await toGate(w);
    gate.closeTab();
    await router.tick(2000);
    expect(w.gates()).toHaveLength(1);
    await router.tick(2 * MINUTES);
    const second = await w.gate(2);

    w.orcaClosed(true);
    process.kill(Number(second.handle.slice("term_".length)), "SIGKILL");
    await router.tick(2 * MINUTES);
    await router.tick(2 * MINUTES);
    expect(w.gates()).toHaveLength(2);
    expect(state(w).gate).toBeDefined();
    w.orcaClosed(false);
    await router.tick(2 * MINUTES);
    await w.gate(3);
    expect(w.gates().filter((made) => !made.closed())).toHaveLength(1);
    await w.answer("retry blue");
    await router.tick(2000);
    expect(w.github.pulls).toHaveLength(1);
  });

  test("takes an answer that was given while the Router was down", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    await router.stop();
    await w.answer("retry blue");
    await w.start().idle();
    expect(w.github.pulls).toHaveLength(1);
    expect(w.gates()).toHaveLength(1);
  });

  test("ignores an answer file that is not a sound answer for this Gate", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    const { id } = state(w).gate;
    const stop = JSON.stringify({ gate: id, answer: "stop" });
    const elsewhere = join(w.root, "elsewhere.json");
    writeFileSync(elsewhere, stop);
    const bad = [
      JSON.stringify({ gate: "another", answer: "stop" }),
      JSON.stringify({ gate: id, answer: "merge" }),
      JSON.stringify({ gate: id, answer: "stop", note: "x" }),
      JSON.stringify({ gate: id, answer: "retry", note: 7 }),
      JSON.stringify({ gate: id, answer: "stop", more: true }),
      `${stop}${" ".repeat(200_000)}`,
      "{",
      "null",
    ];
    for (const content of bad) {
      writeFileSync(answerFile(w), content);
      await router.tick(2 * MINUTES);
    }
    spawnSync("rm", ["-f", answerFile(w)]);
    symlinkSync(elsewhere, answerFile(w));
    await router.tick(2 * MINUTES);
    expect(state(w)).toMatchObject({ status: "open", gate: { id } });

    // The program takes the place of what is there, and leaves what a link led to.
    await w.answer("retry blue");
    await router.tick(2000);
    expect(w.github.pulls).toHaveLength(1);
    expect(readFileSync(elsewhere, "utf8")).toBe(stop);
  });

  test("uses the checkout's worktree for a Job that has none", async () => {
    const w = await world({ policy: { limits: { attempts: 1 } } });
    const head = hostGit(w.checkout, "rev-parse", "HEAD");
    writeFileSync(join(w.checkout, ".git", "shallow"), `${head}\n`);
    w.ticket(1);
    const { gate } = await toGate(w);
    expect(gate.worktree).toBe(`path:${w.checkout}`);
    expect(gate.shown()).toContain("Stage: Prepare");
  });

  test("takes the first answer only, and none at the end of the input", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router, gate } = await toGate(w);
    await router.stop();
    const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    const run = (input: string) =>
      spawnSync(
        process.execPath,
        [cli, "gate", "--config-dir", w.configDir, "--job", "1", "--id", state(w).gate.id],
        { input, encoding: "utf8", timeout: 30_000 },
      );
    expect(run("").status).toBe(0);
    expect(existsSync(answerFile(w))).toBe(false);

    await w.answer("hold");
    expect(run("retry\n").stdout).toContain("This Gate has its answer.");
    // The program in the terminal that waits cannot answer a second time either.
    expect(gate.alive()).toBe(false);
    expect(JSON.parse(readFileSync(answerFile(w), "utf8"))).toMatchObject({ answer: "hold" });
  });

  test("opens at once for a changed CI workflow, and publishes what the owner pushed", async () => {
    const w = await world();
    w.script(`mkdir -p .github/workflows && echo x > .github/workflows/ci.yml
${commit("work.txt")}`);
    w.ticket(1);
    const { router, gate } = await toGate(w);
    expect(w.terminals()).toHaveLength(1);
    const shown = gate.shown();
    expect(shown).toContain("Stage: Publish");
    expect(shown).toContain("| .github/workflows/ci.yml");
    // From the checkout, not from the worktree with the Worker's files, and past the hooks.
    expect(shown.replaceAll("\n| ", "")).toContain(`In the folder${w.checkout}\nrun\n`);
    expect(shown).toContain(`\ngit push --no-verify origin ${BRANCH}\n`);
    expect(shown.replaceAll("\n", " ")).toContain("no git hook should run a Worker's files.");
    expect(w.reports(1).at(-1)).toContain(".github/workflows/ci.yml");
    expect(w.github.branchHead(BRANCH)).toBeUndefined();

    hostGit(w.checkout, "push", "-q", "origin", BRANCH);
    await w.answer("retry");
    await router.tick(2000);
    expect(w.github.pulls).toMatchObject([{ head: BRANCH }]);
    expect(w.terminals()).toHaveLength(1);
  });

  test("sends a changed CI workflow back, and takes the change off the branch", async () => {
    const w = await world();
    w.onGitHub("main", {
      ".github/workflows/old.yml": "old\n",
      ".github/workflows/gone.yml": "gone\n",
    });
    w.script(`if [ -f "$BRIEF/owner.md" ]; then
${result("done", "Nothing more to do.")}
else
mkdir -p .github/workflows && echo x > .github/workflows/ci.yml && echo new > .github/workflows/old.yml && git rm -q .github/workflows/gone.yml
${commit("work.txt")}
fi`);
    w.ticket(1);
    const { router } = await toGate(w);
    const before = hostGit(w.checkout, "rev-parse", BRANCH);
    await w.answer("retry no CI changes, please");
    await router.tick(2000);

    expect(w.github.pulls).toHaveLength(1);
    expect(w.brief(1)["owner.md"]).toContain("Taken out of the branch");
    expect(w.brief(1)["instructions.md"]).toContain(
      "The owner of this repository sends the branch",
    );
    const files = hostGit(w.github.bare, "diff", "--name-only", `main..${BRANCH}`);
    expect(files).toBe("work.txt");
    expect(hostGit(w.github.bare, "log", "--format=%s", `main..${BRANCH}`)).not.toContain("\n");
    const kept = hostGit(w.checkout, "for-each-ref", "--format=%(objectname)", "refs/maromflow/1");
    expect(kept).toBe(before);
  });

  test("opens when a report cannot be sent, and a retry sends it without a second Build", async () => {
    const w = await world();
    const matches = (request: string, body: Record<string, unknown>) =>
      request.endsWith("/comments") && String(body.body).includes("Build: done");
    w.github.settings.outage = { status: 410, matches };
    w.ticket(1);
    const { router, gate } = await toGate(w);
    expect(gate.shown()).toContain("Stage: Build");
    expect(gate.shown()).toContain("| The Stage report cannot be sent to");
    w.github.settings.outage = undefined;
    await w.answer("retry");
    await router.tick(2000);
    expect(w.github.pulls).toHaveLength(1);
    expect(w.terminals()).toHaveLength(1);
    expect(w.reports(1).join()).toContain("Build: done");
  });

  test("reads the states that the version without Gates left", async () => {
    const w = await world();
    w.ticket(1);
    w.ticket(2);
    for (const [number, status] of [
      [1, "stopped"],
      [2, "open"],
    ] as const) {
      mkdirSync(join(w.configDir, "jobs", String(number)), { recursive: true });
      writeFileSync(
        stateFile(w, number),
        JSON.stringify({
          issue: number,
          branch: `maromflow/${number}-ticket-${number}`,
          base: "main",
          status,
          stage: "prepare",
          attempt: 0,
          failures: 0,
          limitHits: 0,
        }),
      );
    }
    w.ticket(3);
    mkdirSync(join(w.configDir, "jobs", "3"));
    const report = { text: "**maromflow** Build: the Job is stopped", next: "stopped" };
    writeFileSync(
      stateFile(w, 3),
      JSON.stringify({ ...state(w, 1), issue: 3, status: "open", attempt: 1, report }),
    );
    await w.start().idle();
    expect(w.github.pulls.map((pull) => pull.head)).toEqual(["maromflow/2-ticket-2"]);
    expect(w.gates()).toEqual([]);
    expect(w.reports(1)).toEqual([]);
    // A stop report that was still unsent is sent, and the Job is over.
    expect(w.reports(3).join()).toContain("the Job is stopped");
    expect(state(w, 3).status).toBe("stopped");
  });

  test("shows a long summary to its end", async () => {
    const w = await world();
    w.script(`long=$(printf 'word %.0s' $(seq 1 1500))
echo "{\\"status\\":\\"blocked\\",\\"summary\\":\\"$long Which colour, at the very end?\\"}" > "$RESULT"`);
    w.ticket(1);
    const { gate } = await toGate(w);
    expect(gate.shown().replaceAll("\n| ", " ")).toContain("Which colour, at the very end?");
  });

  test("keeps this machine's folders out of the Gate's report", async () => {
    const w = await world();
    w.script(result("blocked", `See ${w.checkout}/notes`));
    w.ticket(1);
    await toGate(w);
    expect(w.reports(1).at(-1)?.replaceAll("\u200B", "")).toContain("See <checkout>/notes");
    expect(w.reports(1).join()).not.toContain(w.root);
  });

  test("has its terminal and takes its answer while GitHub limits what is sent", async () => {
    const w = await world();
    w.script(ASKS);
    const limited = (request: string, body: Record<string, unknown>) =>
      request.endsWith("/comments") && String(body.body).includes("waiting for you");
    w.github.settings.outage = { status: 429, headers: { "retry-after": "600" }, matches: limited };
    w.ticket(1);
    const router = w.start();
    // The limit is about every Job: the Router waits as long as GitHub asks, and counts nothing.
    for (let waited = await router.idle(); waited < 600_000; ) waited = await router.tick();
    await router.tick();
    await w.gate();
    expect(state(w).unsent[0]).not.toHaveProperty("tries");

    await w.answer("retry blue");
    expect(await router.tick(600_000)).toBeGreaterThanOrEqual(600_000);
    expect(state(w)).not.toHaveProperty("gate");
    expect(existsSync(answerFile(w))).toBe(false);

    w.github.settings.outage = undefined;
    await router.tick();
    expect(w.github.pulls).toHaveLength(1);
  });

  test("looks at an answer that cannot be taken yet at the usual interval", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    // "hold" needs the issue's events, which GitHub does not give for now.
    const matches = (request: string) => request.includes("/issues/1/events");
    w.github.settings.outage = { status: 502, matches };
    await w.answer("hold");
    await router.tick(2000);
    const polled = w.github.requests.length;
    for (let tick = 0; tick < 10; tick++) await router.tick();
    expect(w.github.requests).toHaveLength(polled);

    w.github.settings.outage = undefined;
    await router.tick(2 * MINUTES);
    expect(state(w).hold).toBeDefined();
  });

  test("leaves the label that was put back before its removal went through", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    const matches = (request: string) => request.startsWith("DELETE");
    w.github.settings.outage = { status: 502, matches };
    await w.answer("hold");
    await router.tick(2000);
    // By hand: off and on again.
    w.github.issue(1).labels = [];
    w.github.label(1, ENTRY);
    w.script(WORK);
    await router.tick(2 * MINUTES);
    w.github.settings.outage = undefined;
    for (let tick = 0; tick < 3; tick++) await router.tick(60 * MINUTES);
    expect(w.github.issue(1).labels).toEqual([ENTRY]);
    expect(w.github.pulls).toHaveLength(1);
  });

  test("gives a note sent while a report is unsent to a fix Worker", async () => {
    const w = await world();
    const matches = (request: string, body: Record<string, unknown>) =>
      request.endsWith("/comments") && String(body.body).includes("Build: done");
    w.github.settings.outage = { status: 410, matches };
    w.script(`if [ -f "$BRIEF/owner.md" ]; then
${commit("more.txt")}
else
${WORK}
fi`);
    w.ticket(1);
    const { router } = await toGate(w);
    w.github.settings.outage = undefined;
    await w.answer("retry add more");
    await router.tick(2000);
    expect(w.brief(1)["owner.md"]).toContain("add more");
    expect(w.brief(1)["instructions.md"]).toContain(
      "The owner of this repository sends the branch",
    );
    expect(w.github.pulls[0]?.body).toContain("Changed at the owner's request");
    expect(hostGit(w.github.bare, "show", `${BRANCH}:more.txt`)).toBe("x");
  });

  test("runs an answered Job before one that waits for a later attempt", async () => {
    const w = await world();
    // Ticket 1 asks, then hits a limit. Ticket 2 asks, then does its work.
    w.script(`if [ ! -f "$BRIEF/owner.md" ]; then
${result("blocked", "Which colour?")}
elif grep -q 'Ticket 1' "$BRIEF/issue.md"; then
exit 42
else
${WORK}
fi`);
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    await router.idle();
    const first = await w.gate(2);
    const [one, two] = w.gates();
    expect([one?.title, first.title]).toEqual([
      "maromflow gate #1 Build",
      "maromflow gate #2 Build",
    ]);
    one?.type("retry blue");
    await until(() => !one?.alive());
    await router.tick(2000);
    expect(state(w, 1).notBefore).toBeDefined();

    two?.type("retry blue");
    await until(() => !two?.alive());
    await router.tick(2000);
    expect(w.github.pulls.map((pull) => pull.head)).toEqual(["maromflow/2-ticket-2"]);
  });

  test("runs answered Jobs in the order of their labels", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    w.ticket(2);
    const router = w.start();
    await router.idle();
    await w.gate(2);
    await router.stop();
    for (const gate of w.gates()) {
      gate.type("retry blue");
      await until(() => !gate.alive());
    }
    await w.start().idle();
    expect(w.github.pulls.map((pull) => pull.head)).toEqual([BRANCH, "maromflow/2-ticket-2"]);
  });

  test("closes a Gate terminal of which Orca's answer was lost", async () => {
    const w = await world();
    writeFileSync(join(w.orcaDir, "lose-gate-terminal"), "");
    w.script(ASKS);
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(w.gates().map((gate) => gate.closed())).toEqual([true]);
    await router.tick(2 * MINUTES);
    await w.gate(2);
    expect(w.gates().filter((gate) => !gate.closed())).toHaveLength(1);
  });

  test("says when a retry leads nowhere because the label is gone", async () => {
    const w = await world();
    w.script(ASKS);
    w.ticket(1);
    const { router } = await toGate(w);
    w.github.issue(1).labels = [];
    await w.answer("retry blue");
    await router.tick(2000);
    const said = `is not open with the \`${ENTRY}\` label. Put it back to go on.`;
    expect(w.reports(1).at(-1)?.replaceAll("\u200B", "")).toContain(said);
    expect(router.log()).toContain(said);
    expect(w.github.pulls).toEqual([]);

    w.github.label(1, ENTRY);
    await router.tick(2 * MINUTES);
    expect(w.github.pulls).toHaveLength(1);
  });

  test("leaves a branch that the owner has pushed as it is, when sending it back", async () => {
    const w = await world();
    w.script(`if [ -f "$BRIEF/owner.md" ]; then
${commit("more.txt")}
else
mkdir -p .github/workflows && echo x > .github/workflows/ci.yml
${commit("work.txt")}
fi`);
    w.ticket(1);
    const { router } = await toGate(w);
    hostGit(w.checkout, "push", "-q", "origin", BRANCH);
    const pushed = hostGit(w.checkout, "rev-parse", BRANCH);
    await w.answer("retry add more");
    await router.tick(2000);

    expect(w.github.pulls).toHaveLength(1);
    // The new commit is on top of what the owner pushed: nothing was rewritten.
    expect(hostGit(w.checkout, "rev-parse", `${BRANCH}~1`)).toBe(pushed);
    expect(hostGit(w.checkout, "for-each-ref", "refs/maromflow/1")).toBe("");
    expect(hostGit(w.github.bare, "show", `${BRANCH}:.github/workflows/ci.yml`)).toBe("x");
  });
});
