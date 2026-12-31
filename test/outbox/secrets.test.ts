// Its own file: it changes this process's PATH and environment to watch what git is given.
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createOutbox } from "../../src/outbox/index.ts";
import { type World, world } from "./world.ts";

async function setUp(): Promise<World> {
  const made = await world();
  onTestFinished(() => made.github.close());
  return made;
}

/** Every argument list git is started with, by way of a shim in front of it on PATH. */
function watchGit(root: string): () => string {
  const log = join(root, "argv.log");
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const shim = join(root, "git");
  writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\nexec ${real} "$@"\n`);
  chmodSync(shim, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${root}:${before}`;
  onTestFinished(() => {
    process.env.PATH = before;
  });
  return () => readFileSync(log, "utf8");
}

const secretsOf = (world: World) =>
  [...world.github.tokens].flatMap((token) => [
    token,
    Buffer.from(`x-access-token:${token}`).toString("base64"),
  ]);

test("the token is in no argument, config file or error text", async () => {
  const made = await setUp();
  const { github, repo, job } = made;
  const argv = watchGit(github.root);
  const config = readFileSync(join(repo, ".git/config"), "utf8");
  process.env.GIT_TRACE_CURL = join(github.root, "trace.log");
  onTestFinished(() => {
    delete process.env.GIT_TRACE_CURL;
  });

  await job().push();
  github.settings.rejectPush = true;
  execFileSync("git", ["-C", repo, "checkout", "--quiet", "-b", "job/9"], { stdio: "ignore" });
  const error = await job({ branch: "job/9" })
    .push()
    .catch((thrown: Error) => thrown);

  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("***");
  expect(github.tokens.size).toBeGreaterThan(0);
  expect(argv()).toContain("push");
  for (const secret of secretsOf(made)) {
    expect(argv()).not.toContain(secret);
    expect(`${(error as Error).message}${(error as Error).stack}`).not.toContain(secret);
  }
  expect(readFileSync(join(repo, ".git/config"), "utf8")).toBe(config);
  expect(() => readFileSync(join(github.root, "trace.log"))).toThrow();
});

test("refuses a key that others can read", async () => {
  const { github, settings } = await setUp();
  for (const mode of [0o640, 0o604, 0o620]) {
    chmodSync(github.app.keyFile, mode);
    expect(() => createOutbox(settings)).toThrow(/chmod 600/);
  }
  chmodSync(github.app.keyFile, 0o400);
  expect(() => createOutbox(settings)).not.toThrow();
  expect(github.requests).toEqual([]);
});

test("sends the token over https only, away from this machine", async () => {
  const { settings } = await setUp();
  for (const url of ["http://github.com", "https://user:pw@github.com"]) {
    expect(() => createOutbox({ ...settings, gitUrl: url })).toThrow();
    expect(() => createOutbox({ ...settings, apiUrl: url })).toThrow();
  }
});

test("ignores the user's own git config, which could send the push elsewhere", async () => {
  const { github, head, job } = await setUp();
  writeFileSync(
    join(github.root, ".gitconfig"),
    `[url "http://127.0.0.1:1/"]\n\tinsteadOf = ${github.url}/\n`,
  );
  const home = process.env.HOME;
  process.env.HOME = github.root;
  onTestFinished(() => {
    process.env.HOME = home;
  });

  expect(await job().push()).toEqual({ sent: true, head });
});

test("takes a failed git question for an error, not for a no", async () => {
  const made = await setUp();
  const { github, repo, job } = made;
  await job().push();
  execFileSync("git", ["-C", repo, "commit", "--quiet", "--allow-empty", "-m", "more"], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(github.root, "git"),
    `#!/bin/sh\ncase "$*" in *--is-ancestor*) echo broken >&2; exit 128;; esac\nexec ${real} "$@"\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${github.root}:${before}`;
  onTestFinished(() => {
    process.env.PATH = before;
  });

  await expect(job().push()).rejects.toThrow(/broken/);
});
