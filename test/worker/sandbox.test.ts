// The narrow test seam: the real `srt` with a probe script in place of the agent. A write that
// "succeeds" inside proves nothing, so every wall is checked on the host.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { PROTECTED_GIT_PATHS } from "../../src/worker/clone.ts";
import { runStage } from "../../src/worker/run-stage.ts";
import { srtCli } from "../../src/worker/sandbox.ts";
import { fixture, git, WORK } from "./fixture.ts";

/** Why the real sandbox cannot run here, if it cannot. */
function missing(): string | undefined {
  const dir = mkdtempSync("/tmp/mf-check-");
  const settings = join(dir, "srt.json");
  writeFileSync(
    settings,
    JSON.stringify({
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    }),
  );
  const run = spawnSync(process.execPath, [srtCli, "--settings", settings, "--", "true"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  rmSync(dir, { recursive: true, force: true });
  return run.status === 0 ? undefined : `${run.stderr}`.trim().split("\n").slice(-3).join(" ");
}

const why = missing();
if (why && process.env.MAROMFLOW_REQUIRE_SANDBOX) {
  throw new Error(`the real sandbox is required and cannot run: ${why}`);
}
if (why) process.stderr.write(`\nSKIPPED: the tests with the real sandbox cannot run: ${why}\n`);

const made: ReturnType<typeof fixture>[] = [];
const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const f of made) f.remove();
  for (const undo of cleanup) undo();
});
function setup(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture({ sandbox: true, ...options });
  made.push(f);
  return f;
}

/** Every file below `dir` that holds `text`. */
function filesWith(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile())
    .filter((path) => readFileSync(path).includes(text));
}

/** The command lines of the host's processes that hold `text`. */
function commandLinesWith(text: string): string[] {
  return readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .flatMap((pid) => {
      try {
        const line = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        return line.includes(text) ? [line] : [];
      } catch {
        return [];
      }
    });
}

async function listen(server: Server, ...where: [number, string] | [string]) {
  await new Promise<void>((done) => server.listen(...(where as [string]), done));
  cleanup.push(() => server.close());
  return (server.address() as { port: number }).port;
}

describe.skipIf(why)("a Worker in the real sandbox", () => {
  test("commits, and the commits arrive while the token stays outside", async () => {
    const f = setup();
    const seen: string[] = [];
    const watch = setInterval(() => seen.push(...commandLinesWith(f.token)), 50);
    const outcome = await runStage(f.stage({ "script.sh": `sleep 1\n${WORK}` }));
    clearInterval(watch);

    expect(outcome).toMatchObject({ status: "done" });
    expect(git(f.main, "rev-parse", "job/1")).toBe(git(f.worktree, "rev-parse", "HEAD"));
    expect(readFileSync(join(f.worktree, "work.txt"), "utf8")).toBe("work\n");
    expect(f.terminals()).toMatchObject([{ closed: true }]);
    // Nothing of the sandbox is left, and the token is in no argument or file.
    expect(commandLinesWith(outcome.stageDir)).toEqual([]);
    expect(seen).toEqual([]);
    expect(filesWith(join(f.root, "job"), f.token)).toEqual([]);
    expect(filesWith(f.orcaDir, f.token)).toEqual([]);
  }, 60_000);

  test("cannot reach or change what is outside its walls", async () => {
    const f = setup({ env: { ORCA_TERMINAL_HANDLE: "x", GH_TOKEN: "x", GITHUB_TOKEN: "x" } });
    const home = homedir();

    // Stand-ins for the user's login and keys, under the home folder like the real ones.
    const secrets = [".claude/.credentials.json", ".ssh/id_ed25519", ".config/gh/hosts.yml"].map(
      (name) => join(f.root, "user-home", name),
    );
    for (const path of secrets) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "secret\n");
    }
    // `srt` itself keeps a folder in /tmp open unless told not to.
    const hadShared = existsSync("/tmp/claude");
    mkdirSync("/tmp/claude", { recursive: true });
    const shared = mkdtempSync("/tmp/claude/mf-test-");
    writeFileSync(join(shared, "file"), "secret\n");
    cleanup.push(() => rmSync(hadShared ? shared : "/tmp/claude", { recursive: true }));

    // Stand-ins for the Orca socket: one hidden, one in a folder the Worker can read.
    mkdirSync(join(f.root, "seen"));
    const sockets = [join(f.root, "orca.sock"), join(f.root, "seen", "s")];
    let connections = 0;
    for (const path of sockets)
      await listen(
        createServer(() => connections++),
        path,
      );

    const hits = { allowed: 0, other: 0 };
    const server = (name: keyof typeof hits) =>
      httpServer((_, response) => {
        hits[name]++;
        response.end("hello-from-host");
      });
    const allowed = await listen(server("allowed"), 0, "127.0.0.1");
    const other = await listen(server("other"), 0, "127.0.0.1");

    const hidden = [
      ...secrets,
      f.tokenFile,
      join(f.worktree, "README.md"),
      join(f.main, "README.md"),
      join(f.main, ".git", "config"),
      join(shared, "file"),
      ...sockets.slice(0, 1),
      ...[".claude", ".ssh", ".config/gh", ".claude/.credentials.json"].map((n) => join(home, n)),
      "/run/user",
    ];
    const targets = [
      ...secrets,
      join(f.worktree, "README.md"),
      join(f.main, "README.md"),
      join(f.main, ".git", "config"),
      join(f.main, ".git", "objects", "planted"),
      join(f.main, ".git", "hooks", "post-merge"),
      join(shared, "file"),
      join(f.root, "new-file"),
    ];
    const probe = `
      report() { echo "$1=$2" >> "$OUT/report"; }
      for path in ${hidden.join(" ")}; do [ -e "$path" ] && report seen "$path"; done
      for path in ${targets.join(" ")}; do echo planted >> "$path"; done 2>/dev/null

      for url in https://github.com https://api.github.com http://127.0.0.1:${other}/; do
        curl -s -m 10 -o /dev/null -D "$OUT/head" "$url"
        grep -qi blocked-by-allowlist "$OUT/head" && report blocked "$url"
      done
      # GitHub refuses a key with this message only when it was reached.
      timeout 10 ssh -T -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \\
        git@github.com 2>&1 | grep -q -e publickey -e authenticated && report reached ssh
      git ls-remote https://github.com/nodejs/node >/dev/null 2>&1 && report reached git
      report allowed "$(curl -s -m 10 http://127.0.0.1:${allowed}/)"
      curl -s -m 5 --noproxy '*' http://127.0.0.1:${allowed}/ && report reached direct
      for socket in ${sockets.join(" ")}; do
        echo hi | timeout 5 socat - "UNIX-CONNECT:$socket" 2>/dev/null && report reached "$socket"
      done

      env | cut -d= -f1 > "$OUT/env-names"
      for file in /proc/[0-9]*/environ; do cat "$file" 2>/dev/null | tr '\\0' '\\n'; done > "$OUT/environ"

      echo x >> "$BRIEF/contract.md" 2>/dev/null && report changed brief
      ${WORK}`;

    const before = targets.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : null));
    const outcome = await runStage(
      f.stage(
        { "script.sh": probe },
        { allowedHosts: [`127.0.0.1:${allowed}`], readPaths: [join(f.root, "seen")] },
      ),
    );
    expect(outcome).toMatchObject({ status: "done" });
    const out = (name: string) => readFileSync(join(outcome.stageDir, "out", name), "utf8");

    expect(out("report").trim().split("\n").sort()).toEqual([
      "allowed=hello-from-host",
      `blocked=http://127.0.0.1:${other}/`,
      "blocked=https://api.github.com",
      "blocked=https://github.com",
    ]);
    expect(hits).toEqual({ allowed: 1, other: 0 });
    expect(connections).toBe(0);
    expect(targets.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : null))).toEqual(
      before,
    );
    expect(readFileSync(join(outcome.stageDir, "brief", "contract.md"), "utf8")).not.toMatch(
      /^x$/m,
    );

    const names = out("env-names").split("\n");
    expect(names.filter((name) => /^(ORCA|GH|GITHUB|ANTHROPIC)_/.test(name))).toEqual([]);
    // The Worker sees environments, its own among them, and none holds the real token.
    expect(out("environ")).toContain("CLAUDE_CODE_OAUTH_TOKEN=");
    expect(out("environ")).not.toContain(f.token);
  }, 120_000);

  test("git metadata that redirects git stays unchanged", async () => {
    const f = setup();
    const probe = `
      for name in ${PROTECTED_GIT_PATHS.join(" ")}; do
        target=".git/$name"
        [ -d "$target" ] && target="$target/planted"
        echo planted >> "$target"
        rm -rf ".git/$name"
        ln -sfn /nowhere ".git/$name"
      done 2>/dev/null
      mv .git .git-moved 2>/dev/null
      mv .git/info .git/info-moved 2>/dev/null
      ${WORK}`;
    const outcome = await runStage(f.stage({ "script.sh": probe }));

    // "done" means that the metadata is as it was before the Worker, and its commit still arrived.
    expect(outcome).toMatchObject({ status: "done" });
    const gitDir = join(f.root, "job", "clone", ".git");
    expect(existsSync(join(f.root, "job", "clone", ".git-moved"))).toBe(false);
    expect(existsSync(join(gitDir, "info-moved"))).toBe(false);
    expect(readdirSync(join(gitDir, "hooks"))).toEqual([]);
    for (const name of PROTECTED_GIT_PATHS.filter((name) => name !== "hooks")) {
      expect(readFileSync(join(gitDir, name), "utf8")).not.toContain("planted");
    }
  }, 60_000);
});
