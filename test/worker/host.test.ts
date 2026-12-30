// What a Worker leaves behind must not reach the host, or the next Worker, except as commits of
// the Job's branch. The fake agent runs without the sandbox here, so it can leave anything.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { runStage, type StageOptions } from "../../src/worker/run-stage.ts";
import { fixture, git, processesWith, WORK } from "./fixture.ts";

const made: ReturnType<typeof fixture>[] = [];
function setup(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options);
  made.push(f);
  return f;
}
afterAll(() => {
  for (const f of made) {
    for (const pid of processesWith(f.root)) process.kill(pid, "SIGKILL");
    f.remove();
  }
});

const DONE = `echo '{"status":"done","summary":"ok"}' > "$RESULT"`;
const commit = (name: string) => `echo x > ${name} && git add -A && git commit -qm ${name}`;

type Fixture = ReturnType<typeof setup>;
const stage = (f: Fixture, script: string, more: Partial<StageOptions> = {}) =>
  runStage(f.stage({ "script.sh": script }, more));
const tip = (f: Fixture) => git(f.main, "rev-parse", "job/1");
const has = (repo: string, sha: string) => {
  try {
    git(repo, "cat-file", "-e", sha);
    return true;
  } catch {
    return false;
  }
};

/** Another repository on this host, with a commit the Job's repository must never get. */
function otherRepo(f: Fixture) {
  const dir = join(f.root, "other");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "private.txt"), "private\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "private");
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

describe.concurrent("what a Worker leaves in its clone", { timeout: 30_000 }, () => {
  test.each(["logs/HEAD", "FETCH_HEAD", "ORIG_HEAD", "info/extra"])(
    "the clone may hold only plain files and folders (%s)",
    async (name) => {
      const f = setup();
      const victim = join(f.root, "victim");
      writeFileSync(victim, "untouched\n");
      const first = await stage(
        f,
        `${WORK}\nmkdir -p "$(dirname .git/${name})"; ln -sfn '${victim}' .git/${name}`,
      );
      git(f.worktree, "commit", "-q", "--allow-empty", "-m", "meanwhile");
      await stage(f, `${commit("second")} && ${DONE}`);

      expect(first).toMatchObject({ status: "failed", reason: "import" });
      expect(readFileSync(victim, "utf8")).toBe("untouched\n");
    },
  );

  test.each(["done", "exit 7"])(
    "only objects of the Job's own clone reach the main repository (%s)",
    async (end) => {
      const f = setup();
      const other = otherRepo(f);
      const before = tip(f);
      const outcome = await stage(
        f,
        `rm -rf .git/objects/pack
         for dir in '${other.dir}'/.git/objects/??; do ln -s "$dir" .git/objects/; done
         echo ${other.sha} > .git/refs/heads/job/1
         ${end === "done" ? DONE : end}`,
      );

      expect(outcome.status).toBe("failed");
      expect(has(f.main, other.sha)).toBe(false);
      expect(tip(f)).toBe(before);
    },
  );

  test("a malformed object is refused, and nothing is left in the main repository", async () => {
    const f = setup();
    const outcome = await stage(
      f,
      `tree=$(git rev-parse HEAD^{tree})
       bad=$(printf 'tree %s\\nparent %s\\nauthor broken\\ncommitter broken\\n\\nbad\\n' \\
         "$tree" "$(git rev-parse HEAD)" | git hash-object -t commit -w --stdin --literally)
       echo "$bad" > .git/refs/heads/job/1
       echo "$bad" > "$OUT/bad"
       ${DONE}`,
    );

    expect(outcome).toMatchObject({ status: "failed", reason: "import" });
    const bad = readFileSync(join(outcome.stageDir, "out", "bad"), "utf8").trim();
    expect(has(f.main, bad)).toBe(false);
    expect(git(f.main, "for-each-ref", "refs/maromflow")).toBe("");
  });

  test("commits on another branch fail the Stage", async () => {
    const f = setup();
    const outcome = await stage(f, `git checkout -qb other && ${commit("aside")} && ${DONE}`);
    expect(outcome).toMatchObject({ status: "failed", reason: "import" });
  });

  test("git metadata changed by one Worker is not what the next one gets", async () => {
    const f = setup();
    await stage(f, `git config maromflow.left behind; ${DONE}`);
    const next = await stage(f, `git config maromflow.left > "$OUT/seen"; ${DONE}`);
    expect(next).toMatchObject({ status: "done" });
    expect(readFileSync(join(next.stageDir, "out", "seen"), "utf8")).toBe("");
  });

  test("hidden agent files do not reach the next Worker", async () => {
    const f = setup();
    await stage(
      f,
      `mkdir -p .claude/commands && echo x > .claude/commands/left.md && echo '{}' > .mcp.json
       ${DONE}`,
    );
    const next = await stage(f, `ls -A > "$OUT/seen"; ${DONE}`);
    const seen = readFileSync(join(next.stageDir, "out", "seen"), "utf8").split("\n");
    expect(seen).toContain("README.md");
    expect(seen.filter((name) => name === ".claude" || name === ".mcp.json")).toEqual([]);
  });
});

describe.concurrent("commits that cannot go to the branch", { timeout: 30_000 }, () => {
  test("a Stage that fails keeps its commits under a ref of its own", async () => {
    const f = setup();
    const before = tip(f);
    for (const end of ["exit 7", "exit 42"]) {
      const outcome = await stage(f, `${commit(`kept${end.slice(-1)}`)}; ${end}`);
      expect(outcome.status).not.toBe("done");
      const { ref } = outcome as { ref?: string };
      expect(ref).toMatch(/^refs\/maromflow\//);
      expect(git(f.main, "log", "-1", "--format=%s", ref as string)).toBe(`kept${end.slice(-1)}`);
    }
    expect(tip(f)).toBe(before);
    expect(git(f.worktree, "status", "--porcelain")).toBe("");
  });

  test("an amended commit fails the Stage, and the next Stage works", async () => {
    const f = setup();
    await stage(f, WORK);
    const before = tip(f);
    const amended = await stage(f, `git commit -q --amend -m amended && ${DONE}`);
    expect(amended).toMatchObject({ status: "failed", reason: "import" });
    expect(tip(f)).toBe(before);

    const next = await stage(f, `${commit("after")} && ${DONE}`);
    expect(next).toMatchObject({ status: "done", commits: [tip(f)] });
  });

  test.each([
    ["ignored", ".env"],
    ["untracked", "new.txt"],
    ["changed", "README.md"],
  ])("a file of the worktree that is %s is not overwritten", async (_, name) => {
    const f = setup();
    writeFileSync(join(f.worktree, ".gitignore"), ".env\n");
    git(f.worktree, "add", "-A");
    git(f.worktree, "commit", "-qm", "ignore");
    writeFileSync(join(f.worktree, name), "the owner's\n");

    const outcome = await stage(
      f,
      `echo worker > ${name} && git add -f ${name} && git commit -qm w && ${DONE}`,
    );

    expect(outcome).toMatchObject({ status: "failed", reason: "import" });
    expect(readFileSync(join(f.worktree, name), "utf8")).toBe("the owner's\n");
  });

  test("attributes are taken from the base branch, not from the Job's branch", async () => {
    const f = setup();
    // A filter of the owner's own settings, which the content of a repository can ask for.
    const ran = join(f.root, "filter-ran");
    git(f.main, "config", "filter.mark.smudge", `tee -a '${ran}'`);
    await stage(
      f,
      `echo '*.dat filter=mark' > .gitattributes && ${commit("attributes")} && ${DONE}`,
    );
    const next = await stage(f, `echo data > a.dat && ${commit("data")} && ${DONE}`);

    expect(next.status).toBe("done");
    expect(existsSync(ran)).toBe(false);
  });
});

describe.concurrent("errors and leftovers", { timeout: 30_000 }, () => {
  test("an Orca that opens no terminal is a failed Stage, not a thrown error", async () => {
    const f = setup();
    await expect(stage(f, WORK, { orcaBin: "/nonexistent" })).resolves.toMatchObject({
      status: "failed",
    });
  });

  test("a terminal that opened although Orca reported no success is closed", async () => {
    const f = setup({ env: { FAKE_ORCA_CREATE_FAILS: "1" } });
    const outcome = await stage(f, "sleep 60");
    expect(outcome).toMatchObject({ status: "failed" });
    expect(f.terminals()).toMatchObject([{ closed: true }]);
    expect(processesWith(f.root)).toEqual([]);
  });

  test("a Worker that stays when its terminal cannot be closed is killed", async () => {
    const f = setup({ env: { FAKE_ORCA_CLOSE_FAILS: "1" } });
    const outcome = await stage(f, `trap '' HUP TERM INT; ${WORK}`);
    expect(outcome).toMatchObject({ status: "done" });
    expect(processesWith(f.root)).toEqual([]);
  });

  test.each(["SIGINT", "SIGTERM"] as const)(
    "the command ends its Worker on %s",
    async (signal) => {
      const f = setup();
      const brief = join(f.root, "script.sh");
      writeFileSync(brief, `${commit("interrupted")}; touch '${join(f.root, "ready")}'; sleep 60`);
      const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
      const args = [
        ...["--worktree", f.worktree, "--branch", "job/1", "--base", "main", "--task", brief],
        ...["--model", "m", "--token-file", f.tokenFile, "--job-dir", join(f.root, "job")],
      ];
      const run = spawn(process.execPath, [cli, "run-worker", ...args], {
        env: {
          ...process.env,
          PATH: `${dirname(f.claude)}${delimiter}${process.env.PATH}`,
          ORCA_CLI_COMMAND: f.orcaBin,
        },
        stdio: ["ignore", "pipe", "inherit"],
      });
      let output = "";
      run.stdout.on("data", (chunk) => {
        output += chunk;
      });
      const ended = new Promise((done) => run.on("close", done));
      while (!existsSync(join(f.root, "ready")) && run.exitCode === null) {
        await new Promise((done) => setTimeout(done, 50));
      }
      run.kill(signal);

      expect(await ended).toBe(1);
      expect(JSON.parse(output)).toMatchObject({ status: "failed", reason: "interrupted" });
      expect(processesWith(f.root)).toEqual([]);
    },
    30_000,
  );
});

describe("what a Stage leaves on the disk", { timeout: 30_000 }, () => {
  const archived = (file: string) => execFileSync("tar", ["-tf", file], { encoding: "utf8" });

  test("the files of a failed Stage are kept without any git folder", async () => {
    const f = setup();
    const outcome = await stage(
      f,
      `${commit("kept")} && git init -q sub && echo x > sub/file; exit 7`,
    );
    const { files } = outcome as { files?: string };
    const names = archived(files as string).split("\n");
    expect(names).toContain("clone/kept");
    expect(names).toContain("clone/sub/file");
    expect(names.filter((name) => name.split("/").includes(".git"))).toEqual([]);
    expect(existsSync(join(outcome.stageDir, "clone"))).toBe(false);
  });

  test("a large sparse file does not make the archive large", async () => {
    const f = setup();
    const outcome = await stage(f, "truncate -s 1G big; exit 7", {
      archiveLimit: { bytes: 1024 * 1024, timeoutMs: 60_000 },
    });
    const { files } = outcome as { files?: string };
    expect(statSync(files as string).size).toBeLessThan(1024 * 1024);
  });

  test.each([
    ["is too large", "head -c 3000000 /dev/urandom > big", { bytes: 64 * 1024, timeoutMs: 60_000 }],
    // So many files that the archive cannot be made within the time.
    ["takes too long", "seq 40000 | xargs touch", { bytes: 1024 ** 3, timeoutMs: 10 }],
  ])(
    "nothing is kept of files whose archive %s, and the outcome says so",
    async (_, make, limit) => {
      const f = setup();
      const outcome = await stage(f, `${make}; exit 7`, { archiveLimit: limit });
      expect(outcome).toMatchObject({ status: "failed", filesDropped: expect.any(String) });
      expect(outcome).not.toHaveProperty("files");
      expect(readdirSync(outcome.stageDir).filter((n) => n.startsWith("clone"))).toEqual([]);
    },
  );

  test.each(["done", "exit 7"])("a folder without permissions does not stay (%s)", async (end) => {
    const f = setup();
    const outcome = await stage(
      f,
      `${WORK}\nmkdir -p locked/inner && chmod 000 locked; ${end === "done" ? "true" : end}`,
    );
    expect(existsSync(join(outcome.stageDir, "clone"))).toBe(false);
    expect(outcome).not.toHaveProperty("notDeleted");
  });

  test("a clone that cannot be deleted is reported", async () => {
    const f = setup();
    const outcome = await stage(f, `${WORK}\nchmod 500 "$OUT/.."`);
    chmodSync(outcome.stageDir, 0o700);
    expect(outcome).toMatchObject({ notDeleted: expect.stringContaining("clone") });
  });
});

// These set variables of this process, which git inherits, so they run on their own.
describe("the user's own git settings", { timeout: 30_000 }, () => {
  async function withEnv(env: Record<string, string>, run: () => Promise<void>) {
    Object.assign(process.env, env);
    try {
      await run();
    } finally {
      for (const name of Object.keys(env)) delete process.env[name];
    }
  }

  test("a default ref format other than files", async () => {
    const f = setup();
    await withEnv({ GIT_DEFAULT_REF_FORMAT: "reftable" }, async () => {
      expect(await stage(f, WORK)).toMatchObject({ status: "done" });
    });
  });

  test("the first checkout takes attributes from the base branch too", async () => {
    const f = setup();
    const ran = join(f.root, "filter-ran");
    const settings = join(f.root, "gitconfig");
    writeFileSync(settings, `[filter "mark"]\n\tsmudge = tee -a '${ran}'\n`);
    writeFileSync(join(f.worktree, ".gitattributes"), "*.dat filter=mark\n");
    writeFileSync(join(f.worktree, "a.dat"), "data\n");
    git(f.worktree, "add", "-A");
    git(f.worktree, "commit", "-qm", "attributes on the Job's branch");
    await withEnv({ GIT_CONFIG_GLOBAL: settings }, async () => {
      expect(await stage(f, WORK)).toMatchObject({ status: "done" });
    });
    expect(existsSync(ran)).toBe(false);
  });
});

describe("wrong input", () => {
  test.each([2 ** 31, Number.NaN, 0, -1])("refuses a time limit of %s ms", async (timeLimitMs) => {
    const f = setup();
    await expect(stage(f, WORK, { timeLimitMs })).rejects.toThrow("time limit");
  });
});
