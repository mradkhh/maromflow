import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { runStage, type StageOptions } from "../../src/worker/run-stage.ts";
import { fixture, git, WORK } from "./fixture.ts";

const made: ReturnType<typeof fixture>[] = [];
function setup() {
  const f = fixture();
  made.push(f);
  return f;
}
afterAll(() => {
  for (const f of made) f.remove();
});

async function run(brief: Record<string, string>, more: Partial<StageOptions> = {}) {
  const f = setup();
  return { f, outcome: await runStage(f.stage(brief, more)) };
}

describe.concurrent("the end of a Stage", { timeout: 30_000 }, () => {
  test("a valid Stage result brings the commits to the main repo and the worktree", async () => {
    const f = setup();
    // Hooks of the repository: host git for a Job runs none of them.
    for (const name of [
      "post-checkout",
      "post-merge",
      "reference-transaction",
      "post-index-change",
    ]) {
      const hook = join(f.main, ".git", "hooks", name);
      writeFileSync(hook, `#!/bin/sh\necho ${name} >> '${join(f.root, "hooks-ran")}'\n`);
      chmodSync(hook, 0o755);
    }
    const outcome = await runStage(f.stage({ "script.sh": WORK }, { effort: "medium" }));

    expect(outcome).toMatchObject({
      status: "done",
      result: { status: "done", summary: "added work.txt" },
    });
    const head = git(f.worktree, "rev-parse", "HEAD");
    expect(outcome).toMatchObject({ commits: [head] });
    expect(git(f.main, "rev-parse", "job/1")).toBe(head);
    expect(git(f.main, "log", "-1", "--format=%s %ae", head)).toBe(
      "Worker commit owner@example.com",
    );
    expect(readFileSync(join(f.worktree, "work.txt"), "utf8")).toBe("work\n");
    expect(existsSync(join(f.root, "hooks-ran"))).toBe(false);
    expect(f.terminals()).toMatchObject([{ tab: `path:${f.worktree}`, closed: true }]);

    // The model is passed, and the first message holds pointers only.
    const argv = JSON.parse(readFileSync(join(outcome.stageDir, "out", "argv.json"), "utf8"));
    expect(argv).toEqual(expect.arrayContaining(["--model", "test-model", "--effort", "medium"]));
    const brief = join(outcome.stageDir, "brief");
    const result = join(outcome.stageDir, "out", "result.json");
    expect(argv.at(-1)).toBe(
      `Read the Job brief in ${brief}, starting with contract.md. Branch: job/1. Stage result: ${result}`,
    );
  });

  test("the next Stage gets what was added to the branch meanwhile", async () => {
    const { f, outcome } = await run({ "script.sh": WORK });
    expect(outcome.status).toBe("done");
    writeFileSync(join(f.worktree, "owner.txt"), "owner\n");
    git(f.worktree, "add", "-A");
    git(f.worktree, "commit", "-qm", "Owner commit");

    const second = `
      set -e
      test -f owner.txt
      echo more >> work.txt
      git commit -qam "Second commit"
      echo '{"status":"done","summary":"more"}' > "$RESULT"`;
    const next = await runStage(f.stage({ "script.sh": second }));

    expect(next).toMatchObject({ status: "done", commits: [git(f.main, "rev-parse", "job/1")] });
    expect(git(f.worktree, "log", "--format=%s", "-3").split("\n")).toEqual([
      "Second commit",
      "Owner commit",
      "Worker commit",
    ]);
  });

  test("a turn without a Stage result gets one reminder", async () => {
    const { f, outcome } = await run({ "script.sh": "true", "reminder.sh": WORK });
    expect(outcome.status).toBe("done");
    expect(readFileSync(join(f.orcaDir, "sent"), "utf8")).toMatch(/result\.json is not there/);
  });

  test("and then the Stage fails", async () => {
    const wrong = `echo '{"status":"finished"}' > "$RESULT"`;
    const { f, outcome } = await run({ "script.sh": "true", "reminder.sh": wrong });
    expect(outcome).toMatchObject({ status: "failed", reason: "no-result" });
    expect(readFileSync(join(f.orcaDir, "sent"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(f.terminals()).toMatchObject([{ closed: true }]);
  });

  test("a closed terminal fails the Stage", async () => {
    const { outcome } = await run({ "script.sh": "exit 7" });
    expect(outcome).toMatchObject({ status: "failed", reason: "terminal-closed" });
  });

  test("the time limit fails the Stage and closes the terminal", async () => {
    const { f, outcome } = await run({ "script.sh": "sleep 60" }, { timeLimitMs: 1500 });
    expect(outcome).toMatchObject({ status: "failed", reason: "time-limit" });
    expect(f.terminals()).toMatchObject([{ closed: true }]);
  });

  test("a dialog at launch fails fast", async () => {
    const { f, outcome } = await run({ dialog: "" }, { launchTimeoutMs: 1500 });
    expect(outcome).toMatchObject({ status: "failed", reason: "launch" });
    expect(f.terminals()).toMatchObject([{ closed: true }]);
  });

  test("a usage limit is its own ending, of which no files are kept", async () => {
    const { f, outcome } = await run({ "script.sh": "echo x > half-done; exit 42" });
    expect(outcome.status).toBe("limit-hit");
    expect(outcome).not.toHaveProperty("files");
    expect(existsSync(join(outcome.stageDir, "clone.tar"))).toBe(false);
    expect(f.terminals()).toMatchObject([{ closed: true }]);
  });

  test("a Stage result that is a link is not accepted", async () => {
    const link = `echo '{"status":"done","summary":"x"}' > "$OUT/other"; ln -s "$OUT/other" "$RESULT"`;
    const { outcome } = await run({ "script.sh": link, "reminder.sh": "true" });
    expect(outcome).toMatchObject({
      status: "failed",
      reason: "no-result",
      detail: "it is a link",
    });
  });

  // Without the sandbox nothing stops the fake agent, so this is the check on the host's side.
  test.each([
    ["a setting", `git config core.fsmonitor "touch $OUT/ran; false"`],
    ["its attributes", "echo '* text' > .git/info/attributes"],
  ])("a clone whose git metadata changed (%s) is not read", async (_, change) => {
    const { f, outcome } = await run({ "script.sh": `${WORK}\n${change}` });
    expect(outcome).toMatchObject({ status: "failed", reason: "import" });
    expect(git(f.main, "rev-list", "--count", "job/1")).toBe("1");
    expect(existsSync(join(outcome.stageDir, "out", "ran"))).toBe(false);
  });

  test("commits are not forced onto a branch that moved on", async () => {
    const f = setup();
    const move = `git -C '${f.worktree}' -c user.name=o -c user.email=o@x commit -q --allow-empty -m meanwhile`;
    const outcome = await runStage(f.stage({ "script.sh": `${WORK}\n${move}` }));
    expect(outcome).toMatchObject({ status: "failed", reason: "import" });
    expect(git(f.main, "log", "-1", "--format=%s", "job/1")).toBe("meanwhile");
  });
});

describe("before a Worker starts", () => {
  test("refuses a token file that others can read", async () => {
    const f = setup();
    chmodSync(f.tokenFile, 0o644);
    await expect(runStage(f.stage({}))).rejects.toThrow("chmod 600");
  });

  test("refuses a worktree that is not on the Job's branch", async () => {
    const f = setup();
    await expect(runStage(f.stage({}, { branch: "main" }))).rejects.toThrow("checked out");
  });

  test("refuses a Job folder inside the repository", async () => {
    const f = setup();
    const jobDir = join(f.worktree, "job");
    await expect(runStage(f.stage({}, { jobDir }))).rejects.toThrow("outside the repository");
  });

  test("refuses to run without a model", async () => {
    const f = setup();
    await expect(runStage(f.stage({}, { model: "" }))).rejects.toThrow("model is required");
  });
});
