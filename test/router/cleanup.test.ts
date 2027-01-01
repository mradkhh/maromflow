// After a merge: the worktree and the branch go, and only when nothing would be lost with them.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { commitFile, hostGit } from "../fake-github/server.ts";
import { processesWith } from "../worker/fixture.ts";
import {
  BRANCH,
  gated,
  LIMITS,
  notified,
  type Router,
  started,
  state,
  ticks,
  WRITER,
} from "./watching.ts";
import { OWNER, removeWorlds, until, type World } from "./world.ts";

const children: ChildProcess[] = [];
afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await removeWorlds();
});

const MINUTES = 60_000;

/** A Job with its pull request, its worktree, and what is there of both. */
async function ready() {
  const { w, router, pull } = await started();
  const worktree: string = state(w).worktree;
  expect(existsSync(worktree)).toBe(true);
  return { w, router, pull, worktree };
}

const branch = (w: World) => hostGit(w.checkout, "branch", "--list", BRANCH).trim();
const removals = (w: World): string[][] => {
  const file = join(w.orcaDir, "removals");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
};
const settled = (w: World) => () =>
  state(w).status === "done" && (!state(w).cleanup || state(w).cleanup.kept !== undefined);

async function merged(w: World, router: Router, pull: number, squash = true) {
  w.github.merge(pull, { squash });
  for (let tick = 0; tick < 8 && !settled(w)(); tick++) await router.tick(2 * MINUTES);
  expect(settled(w)()).toBe(true);
}

/** The Job's worktree and branch are left as they are, and that is said once and in `status`. */
async function expectKept(w: World, router: Router, why: string, worktree: string) {
  expect(state(w).cleanup.kept.why).toContain(why);
  expect(existsSync(worktree)).toBe(true);
  expect(branch(w)).toContain(BRANCH);
  await router.tick(2 * MINUTES);
  await router.tick(2 * MINUTES);
  expect(router.log().split("the worktree and the branch are kept")).toHaveLength(2);
  const status = (await w.cli("status")).out.replaceAll("\n", "");
  expect(status).toContain("#1: merged. Clean-up kept the");
  expect(status.replaceAll("| ", "").replaceAll(" ", "")).toContain(worktree.replaceAll(" ", ""));
}

/** A terminal of the human's in the worktree; `busy` runs a command in its shell. */
function terminal(w: World, worktree: string, busy?: string) {
  const handle = `term_human_${randomUUID()}`;
  const child = spawn("bash", ["--noprofile", "--norc", "-s", w.orcaDir], {
    cwd: worktree,
    env: { PATH: process.env.PATH, ORCA_TERMINAL_HANDLE: handle },
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  });
  children.push(child);
  if (busy) child.stdin?.write(`${busy}\n`);
  writeFileSync(
    join(w.orcaDir, `${handle}.json`),
    JSON.stringify({ pid: child.pid, worktree: `path:${worktree}`, title: "fish" }),
  );
  appendFileSync(join(w.orcaDir, "shells"), `${handle}\n`);
  return child;
}

describe.concurrent("clean-up after a merge", { timeout: 120_000 }, () => {
  test.each([true, false])(
    "removes clones, cache, worktree and branch (squash: %s), through Orca",
    async (squash) => {
      const { w, router, pull, worktree } = await ready();
      const head = hostGit(w.checkout, "rev-parse", BRANCH);
      await merged(w, router, pull.number, squash);
      expect(state(w).cleanup).toBeUndefined();
      expect(existsSync(worktree)).toBe(false);
      expect(branch(w)).toBe("");
      expect(hostGit(w.checkout, "worktree", "list")).not.toContain("1-ticket-1");
      expect(removals(w)).toEqual([["rm", "--worktree", `path:${worktree}`, "--json"]]);
      const jobs = join(w.configDir, "jobs", "1");
      expect(existsSync(join(jobs, "cache"))).toBe(false);
      for (const stage of readdirSync(join(jobs, "stages"))) {
        expect(existsSync(join(jobs, "stages", stage, "clone"))).toBe(false);
      }
      // The branch on GitHub is the repository's own matter, and the main checkout's is untouched.
      expect(w.github.branchHead(BRANCH)).toBe(head);
      expect(hostGit(w.checkout, "symbolic-ref", "--short", "HEAD")).toBe("main");
    },
  );

  const dirty: [string, (w: World, worktree: string) => void, string][] = [
    ["a new file", (_, at) => writeFileSync(join(at, "note.txt"), "mine"), "changed or new"],
    ["a changed file", (_, at) => writeFileSync(join(at, "work.txt"), "mine"), "changed or new"],
    [
      "a staged file",
      (_, at) => {
        writeFileSync(join(at, "work.txt"), "mine");
        hostGit(at, "add", "work.txt");
      },
      "changed or new",
    ],
    [
      "an ignored file",
      (w, at) => {
        appendFileSync(join(w.checkout, ".git", "info", "exclude"), "*.secret\n");
        writeFileSync(join(at, "key.secret"), "mine");
      },
      "ignored",
    ],
    [
      "a file of theirs among the drafts",
      (_, at) => {
        mkdirSync(join(at, ".maromflow-drafts"));
        writeFileSync(join(at, ".maromflow-drafts", ".gitignore"), "*\n");
        writeFileSync(join(at, ".maromflow-drafts", "mine.md"), "mine");
      },
      "ignored",
    ],
    [
      "a file that git is told to overlook",
      (_, at) => {
        hostGit(at, "update-index", "--assume-unchanged", "work.txt");
        writeFileSync(join(at, "work.txt"), "mine");
      },
      "overlook",
    ],
    [
      "a stash made on the branch",
      (_, at) => {
        writeFileSync(join(at, "work.txt"), "mine");
        hostGit(at, "stash", "push", "-m", "later");
      },
      "a stash",
    ],
    [
      "a merge under way",
      (_, at) => {
        const dir = hostGit(at, "rev-parse", "--absolute-git-dir");
        writeFileSync(join(dir, "MERGE_HEAD"), `${hostGit(at, "rev-parse", "HEAD")}\n`);
      },
      "under way",
    ],
    ["a commit that was not merged", (_, at) => commitFile(at, "more.txt", "mine"), "not merged"],
    [
      "another branch checked out",
      (_, at) => hostGit(at, "switch", "-qc", "mine"),
      "not on the branch",
    ],
    ["a detached HEAD", (_, at) => hostGit(at, "switch", "-q", "--detach"), "not on the branch"],
    [
      "a commit made on a detached HEAD and left",
      (_, at) => {
        hostGit(at, "switch", "-q", "--detach");
        commitFile(at, "aside.txt", "mine");
        hostGit(at, "switch", "-q", BRANCH);
      },
      "only the reflog of HEAD",
    ],
    [
      "a commit that was reset away",
      (_, at) => {
        commitFile(at, "aside.txt", "mine");
        hostGit(at, "reset", "-q", "--hard", "HEAD~1");
      },
      "only the reflog",
    ],
    [
      "a commit that was amended and then left",
      (_, at) => {
        const pushed = hostGit(at, "rev-parse", "HEAD");
        hostGit(at, "commit", "-q", "--amend", "-m", "Mine");
        hostGit(at, "reset", "-q", "--hard", pushed);
      },
      "only the reflog",
    ],
    [
      "reflogs that git is told not to write",
      (w) => hostGit(w.checkout, "config", "core.logAllRefUpdates", "false"),
      "no whole reflog",
    ],
    [
      "a reflog that is gone",
      (w) => rmSync(join(w.checkout, ".git", "logs", "refs", "heads", BRANCH)),
      "no whole reflog",
    ],
  ];

  test.each(dirty)("keeps both for %s", async (_, change, why) => {
    const { w, router, pull, worktree } = await ready();
    // The merge is of what was pushed; the human's change comes after it, unseen by the Router.
    w.github.merge(pull.number, { squash: true });
    change(w, worktree);
    for (let tick = 0; tick < 8 && !settled(w)(); tick++) await router.tick(2 * MINUTES);
    await expectKept(w, router, why, worktree);
    expect(removals(w)).toEqual([]);
  });

  test("removes both after fix rounds and a merge of the base", async () => {
    const { w, router, pull, worktree } = await ready();
    const start = hostGit(worktree, "rev-parse", "HEAD");
    w.github.addComment(pull.number, OWNER, "Change it.");
    await ticks(router, () => w.github.writes.filter((one) => one.startsWith("push")).length === 2);
    w.github.settings.requireUpToDate = true;
    w.onGitHub("main", { "base.txt": "new on the base" });
    await ticks(router, () => w.github.writes.filter((one) => one.startsWith("push")).length === 3);
    w.github.addComment(pull.number, OWNER, "And this.");
    await ticks(router, () => w.github.writes.filter((one) => one.startsWith("push")).length === 4);
    await ticks(router, notified(w));
    expect(hostGit(worktree, "log", "--merges", "--format=%s", `${start}..HEAD`)).toContain("main");
    await merged(w, router, pull.number);
    expect(state(w).cleanup).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
  });

  test("removes both when what only a reflog of the worktree names is on a branch too", async () => {
    const { w, router, pull, worktree } = await ready();
    hostGit(worktree, "switch", "-q", "--detach");
    commitFile(worktree, "aside.txt", "mine");
    hostGit(worktree, "branch", "kept-elsewhere");
    hostGit(worktree, "switch", "-q", BRANCH);
    await merged(w, router, pull.number);
    expect(existsSync(worktree)).toBe(false);
  });

  test("keeps the branch whose reflog alone names a commit, with the worktree gone", async () => {
    const { w, router, pull, worktree } = await ready();
    commitFile(worktree, "aside.txt", "mine");
    hostGit(worktree, "reset", "-q", "--hard", "HEAD~1");
    hostGit(w.checkout, "worktree", "remove", worktree);
    await merged(w, router, pull.number);
    expect(state(w).cleanup.kept.why).toContain("only the reflog");
    expect(branch(w)).toContain(BRANCH);
  });

  test("keeps both when git cannot read a folder of the worktree", async () => {
    const { w, router, pull, worktree } = await ready();
    mkdirSync(join(worktree, "closed"));
    writeFileSync(join(worktree, "closed", "mine.txt"), "mine");
    chmodSync(join(worktree, "closed"), 0);
    try {
      await merged(w, router, pull.number);
      await expectKept(w, router, "cannot see all", worktree);
      expect(removals(w)).toEqual([]);
    } finally {
      chmodSync(join(worktree, "closed"), 0o700);
    }
  });

  test("keeps the branch when git forgot the worktree and its folder is still there", async () => {
    const { w, router, pull, worktree } = await ready();
    rmSync(hostGit(worktree, "rev-parse", "--absolute-git-dir"), { recursive: true });
    await merged(w, router, pull.number);
    await expectKept(w, router, "still there", worktree);
    expect(removals(w)).toEqual([]);
  });

  test("keeps the owner's files in the drafts folder when the pull request is merged", async () => {
    const { w, router, pull } = await started();
    w.github.writers.add(WRITER.login);
    w.github.addThread(pull.number, WRITER);
    await ticks(router, gated(w));
    const draft: string = state(w).gate.texts[0].file;
    const mine = join(draft, "..", "mine.md");
    writeFileSync(mine, "notes");
    const worktree: string = state(w).worktree;
    await merged(w, router, pull.number);
    expect(existsSync(draft)).toBe(false);
    expect(readFileSync(mine, "utf8")).toBe("notes");
    expect(state(w).cleanup.kept.why).toContain("ignored");
    expect(existsSync(worktree)).toBe(true);
  });

  test("keeps an edited draft and the owner's files when the Job is dropped", async () => {
    const { w, router, pull } = await started();
    w.github.writers.add(WRITER.login);
    w.github.addThread(pull.number, WRITER, false, "One.");
    w.github.addThread(pull.number, WRITER, false, "Two.");
    await ticks(router, gated(w));
    const [edited, untouched]: string[] = state(w).gate.texts.map((t: { file: string }) => t.file);
    writeFileSync(edited as string, "Better words.\n");
    const mine = join(edited as string, "..", "mine.md");
    writeFileSync(mine, "notes");
    w.github.issue(1).state = "closed";
    await router.tick(2 * MINUTES);
    await until(() => state(w).status === "stopped" && state(w).ending === undefined);
    expect(existsSync(untouched as string)).toBe(false);
    expect(readFileSync(edited as string, "utf8")).toBe("Better words.\n");
    expect(readFileSync(mine, "utf8")).toBe("notes");
  });

  test("removes a worktree whose only extra files are its own drafts", async () => {
    const { w, router, pull, worktree } = await ready();
    mkdirSync(join(worktree, ".maromflow-drafts"));
    writeFileSync(join(worktree, ".maromflow-drafts", ".gitignore"), "*\n");
    writeFileSync(join(worktree, ".maromflow-drafts", "0123abcd-1.md"), "a draft");
    await merged(w, router, pull.number);
    expect(existsSync(worktree)).toBe(false);
  });

  test("removes both when commits were added on GitHub before the merge", async () => {
    const { w, router, pull, worktree } = await ready();
    await router.stop();
    w.onGitHub(BRANCH, { "suggestion.txt": "taken on the web" });
    w.github.merge(pull.number, { squash: true });
    w.github.deleteBranch(BRANCH);
    const next = w.start();
    await next.idle();
    await ticks(next, settled(w));
    expect(state(w).cleanup).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
    expect(branch(w)).toBe("");
  });

  test("closes an idle shell with the worktree", async () => {
    const { w, router, pull, worktree } = await ready();
    const shell = terminal(w, worktree);
    await merged(w, router, pull.number);
    expect(existsSync(worktree)).toBe(false);
    await until(() => shell.signalCode !== null || shell.exitCode !== null);
  });

  /** The clean-up waits for what runs there, and says so once. */
  async function expectWaiting(w: World, router: Router, why: string, worktree: string) {
    w.github.merge(100, { squash: true });
    // More polls than a failed check is given tries.
    for (let tick = 0; tick < 4; tick++) await router.tick(2 * MINUTES);
    expect(state(w).cleanup).toMatchObject({ waiting: { path: worktree } });
    expect(state(w).cleanup.waiting.why).toContain(why);
    expect(state(w).cleanup.tries).toBeUndefined();
    expect(existsSync(worktree)).toBe(true);
    expect(removals(w)).toEqual([]);
    expect(router.log().split("the clean-up waits")).toHaveLength(2);
    const status = (await w.cli("status")).out.replaceAll("\n", " ");
    expect(status).toContain("#1: merged. Clean-up waits:");
  }

  test.each([
    ["a command in a terminal", "sleep 600"],
    ["a shell that went elsewhere and runs something", "cd /; sleep 600"],
  ])("waits, and ends no process, for %s, then removes both", async (_, command) => {
    const { w, router, worktree } = await ready();
    const shell = terminal(w, worktree, command);
    await until(() => processesWith("sleep\u0000600").length > 0);
    await expectWaiting(w, router, "in use", worktree);
    expect([shell.exitCode, shell.signalCode]).toEqual([null, null]);
    process.kill(-(shell.pid as number), "SIGKILL");
    await ticks(router, settled(w));
    expect(state(w).cleanup).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
  });

  test("waits for a process of another origin, and tries again at a full poll only", async () => {
    const { w, router, worktree } = await ready();
    const other = spawn("sleep", ["600"], { cwd: worktree });
    children.push(other);
    await expectWaiting(w, router, "a process runs in it: sleep", worktree);
    const gone = new Promise((done) => other.once("exit", done));
    other.kill("SIGKILL");
    await gone;
    // A request for no Job has the Router look at once, which is no full poll.
    mkdirSync(join(w.configDir, "jobs", "99"));
    writeFileSync(join(w.configDir, "jobs", "99", "stop-request"), "");
    await until(() => !existsSync(join(w.configDir, "jobs", "99", "stop-request")));
    await new Promise((done) => setTimeout(done, 1000));
    expect(existsSync(worktree)).toBe(true);
    await ticks(router, settled(w));
    expect(existsSync(worktree)).toBe(false);
  });

  test("looks for what runs there last, right before the removal", async () => {
    const { w, router } = await started();
    const worktree: string = state(w).worktree;
    await router.stop();
    // A `git` that starts something in the worktree at the second look at its files.
    const bin = join(w.root, "bin");
    mkdirSync(bin);
    const shim = `#!/bin/sh
case "$*" in *" status "*) if [ "$PWD" = '${worktree}' ]; then
  echo >> '${bin}/looks'
  if [ "$(wc -l < '${bin}/looks')" -eq 2 ]; then setsid sleep 601 </dev/null >/dev/null 2>&1 & fi
fi;; esac
PATH="\${PATH#*:}" exec git "$@"
`;
    writeFileSync(join(bin, "git"), shim, { mode: 0o755 });
    const next = w.start({ PATH: `${bin}:${process.env.PATH}` });
    await next.idle();
    w.github.merge(100, { squash: true });
    await next.tick(2 * MINUTES);
    expect(state(w).cleanup.waiting.why).toContain("a process runs in it: sleep");
    expect(existsSync(worktree)).toBe(true);
    for (const pid of processesWith("sleep\u0000601")) process.kill(pid, "SIGKILL");
  });

  test("keeps both when Orca refuses, after a few tries", async () => {
    const { w, router, pull, worktree } = await ready();
    writeFileSync(join(w.orcaDir, "refuse-rm"), "");
    await merged(w, router, pull.number);
    expect(removals(w)).toHaveLength(3);
    await expectKept(w, router, "Orca removed no worktree", worktree);
    expect(removals(w)).toHaveLength(3);
  });

  test("keeps a worktree that it has no record of making", async () => {
    const { w, router, pull, worktree } = await ready();
    await router.stop();
    const file = join(w.configDir, "jobs", "1", "state.json");
    const { worktree: _, ...old } = state(w);
    writeFileSync(file, JSON.stringify(old));
    const next = w.start();
    await next.idle();
    await merged(w, next, pull.number);
    expect(state(w).cleanup.kept.why).toContain("no record");
    expect(existsSync(worktree)).toBe(true);
    expect(removals(w)).toEqual([]);
  });

  test("keeps a branch that the human has checked out in the main checkout", async () => {
    const { w, router, pull, worktree } = await ready();
    hostGit(worktree, "switch", "-q", "--detach");
    hostGit(w.checkout, "switch", "-q", BRANCH);
    await merged(w, router, pull.number);
    expect(state(w).cleanup.kept).toBeDefined();
    expect(branch(w)).toContain(BRANCH);
    expect(existsSync(worktree)).toBe(true);
  });

  test.each([
    ["an ignored file", "echo mine > key.secret", "ignored"],
    ["another branch", "git switch -qc mine", "not on the branch"],
  ])("checks once more right before the removal: %s", async (_, command, why) => {
    const { w, router, pull, worktree } = await ready();
    appendFileSync(join(w.checkout, ".git", "info", "exclude"), "*.secret\n");
    // Done by a human who is at work there, after the first check: when the Job has put its own
    // terminals away, and the clean-up asks for those that are left.
    const job = join(w.configDir, "jobs", "1", "state.json");
    const script = `grep -qE '"ending"|"status": "open"' '${job}' && exit 1\ncd '${worktree}' && ${command}\n`;
    writeFileSync(join(w.orcaDir, "on-list.sh"), script);
    await merged(w, router, pull.number);
    await expectKept(w, router, why, worktree);
    expect(removals(w)).toEqual([]);
  });

  test("keeps a branch that got a commit while its worktree was removed", async () => {
    const { w, router, pull } = await ready();
    const commit = `git -C '${w.checkout}' commit-tree 'HEAD^{tree}' -p ${BRANCH} -m mine`;
    const move = `git -C '${w.checkout}' update-ref refs/heads/${BRANCH} $(${commit})\n`;
    writeFileSync(join(w.orcaDir, "after-rm.sh"), move);
    await merged(w, router, pull.number);
    expect(state(w).cleanup.kept.why).toContain("not merged");
    expect(branch(w)).toContain(BRANCH);
  });

  test("keeps a branch that the human took to the main checkout", async () => {
    const { w, router, pull, worktree } = await ready();
    hostGit(w.checkout, "worktree", "remove", "--force", worktree);
    hostGit(w.checkout, "switch", "-q", BRANCH);
    await merged(w, router, pull.number);
    expect(state(w).cleanup.kept.why).toContain("another folder");
    expect(branch(w)).toContain(BRANCH);
    expect(removals(w)).toEqual([]);
  });

  test("removes the branch alone when the human has removed the worktree", async () => {
    const { w, router, pull, worktree } = await ready();
    hostGit(w.checkout, "worktree", "remove", "--force", worktree);
    await merged(w, router, pull.number);
    expect(state(w).cleanup).toBeUndefined();
    expect(branch(w)).toBe("");
  });

  test.each(["merged", "closed"])(
    "ends the fix Worker of a pull request that is %s",
    async (how) => {
      const fix = `touch "$FAKE_SCRIPTS/running"; sleep 1000`;
      // A closed pull request is looked for beside the Stage, once each interval.
      const policy = { limits: { ...LIMITS, pollSeconds: 1 } };
      const { w, router, pull } = await started({ fix, policy });
      await ticks(router, notified(w));
      const worktree: string = state(w).worktree;
      w.github.addComment(pull.number, OWNER, "Change it.");
      for (let poll = 0; poll < 5 && !existsSync(join(w.scripts, "running")); poll++) {
        await router.poll(2 * MINUTES);
      }
      await until(() => existsSync(join(w.scripts, "running")));
      if (how === "merged") w.github.merge(pull.number, { squash: true });
      else pull.state = "closed";
      for (let poll = 0; poll < 5 && !settled(w)(); poll++) await router.poll(2 * MINUTES);
      await until(settled(w));
      expect(state(w).cleanup).toBeUndefined();
      // Only a merge lets them go.
      expect(existsSync(worktree)).toBe(how === "closed");
      expect(branch(w) === "").toBe(how === "merged");
      expect(w.terminals()[2]?.closed).toBe(true);
    },
  );

  test("keeps both of a pull request that was closed without a merge", async () => {
    const { w, router, pull, worktree } = await ready();
    pull.state = "closed";
    await router.tick(2 * MINUTES);
    await router.tick(2 * MINUTES);
    expect(state(w)).toMatchObject({ status: "done" });
    expect(state(w).cleanup).toBeUndefined();
    expect(existsSync(worktree)).toBe(true);
    expect(removals(w)).toEqual([]);
  });

  test.each(["hang-before-rm", "hang-after-rm"])(
    "is finished once by the next Router, after a kill (%s)",
    async (point) => {
      const { w, router, pull, worktree } = await ready();
      writeFileSync(join(w.orcaDir, point), "");
      w.github.merge(pull.number, { squash: true });
      router.advance(2 * MINUTES);
      await until(() => existsSync(join(w.orcaDir, `${point}.reached`)));
      await router.stop("SIGKILL");
      expect(branch(w)).toContain(BRANCH);
      expect(existsSync(worktree)).toBe(point === "hang-before-rm");
      rmSync(join(w.orcaDir, `${point}.reached`));

      const next = w.start();
      await next.idle();
      await ticks(next, settled(w));
      expect(state(w).cleanup).toBeUndefined();
      expect(existsSync(worktree)).toBe(false);
      expect(branch(w)).toBe("");
      expect(removals(w)).toHaveLength(point === "hang-before-rm" ? 2 : 1);
      const over = w.reports(1).filter((body) => body.includes("was merged"));
      expect(over).toHaveLength(1);
    },
  );
});
