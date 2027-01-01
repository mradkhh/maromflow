// The narrow test seam: the real `srt` with a probe script in place of the agent. A write that
// "succeeds" inside proves nothing, so every wall is checked on the host.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as tlsServer } from "node:https";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { claudeAgent, claudeLocalAgent } from "../../src/worker/agent.ts";
import { runStage } from "../../src/worker/run-stage.ts";
import { fixture, git, processesWith, WORK } from "./fixture.ts";
import { sandboxMissing } from "./sandbox-here.ts";

/**
 * A writable folder outside those the sandbox hides as a whole. CI makes one; without it the test
 * that needs it is skipped.
 */
const outside = process.env.MAROMFLOW_TEST_OUTSIDE;
if (!outside && process.env.MAROMFLOW_REQUIRE_SANDBOX) {
  throw new Error("MAROMFLOW_TEST_OUTSIDE must name a writable folder");
}
if (!outside) {
  process.stderr.write("\nSKIPPED: MAROMFLOW_TEST_OUTSIDE names no folder outside those hidden\n");
}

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

describe.skipIf(sandboxMissing)("a Worker in the real sandbox", () => {
  test("commits, and the commits arrive while the token stays outside", async () => {
    const f = setup();
    const seen: string[] = [];
    const watch = setInterval(() => seen.push(...commandLinesWith(f.token)), 50);
    const outcome = await runStage(
      f.stage({ "script.sh": `sleep 1\nreadlink /proc/self/ns/ipc > ipc.txt\n${WORK}` }),
    );
    clearInterval(watch);

    expect(outcome).toMatchObject({ status: "done" });
    expect(git(f.main, "rev-parse", "job/1")).toBe(git(f.worktree, "rev-parse", "HEAD"));
    expect(readFileSync(join(f.worktree, "work.txt"), "utf8")).toBe("work\n");
    // Shared memory of the host's programs is out of reach.
    const ipc = readFileSync(join(f.worktree, "ipc.txt"), "utf8").trim();
    expect(ipc).toMatch(/^ipc:/);
    expect(ipc).not.toBe(readlinkSync("/proc/self/ns/ipc"));
    expect(f.terminals()).toMatchObject([{ closed: true }]);
    // Nothing of the sandbox is left, and the token is in no argument or file.
    expect(commandLinesWith(outcome.stageDir)).toEqual([]);
    expect(seen).toEqual([]);
    expect(filesWith(join(f.root, "job"), f.token)).toEqual([]);
    expect(filesWith(f.orcaDir, f.token)).toEqual([]);
  }, 60_000);

  test("has a status line whose JSON reaches maromflow", async () => {
    const f = setup();
    const seen: string[] = [];
    const script = `echo '{"rate_limits":{}}' | sh -c "$(grep -o '"statusLine":{[^}]*}' "$BRIEF/../control/settings.json" |
      sed 's/.*"command":"//; s/"}$//')"\n${WORK}`;
    const onStatus = (text: string) => seen.push(text);
    const outcome = await runStage(f.stage({ "script.sh": script }, { onStatus }));

    expect(outcome).toMatchObject({ status: "done" });
    expect(seen).toEqual(['{"rate_limits":{}}\n']);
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
    // Temporary space that sandboxes of the host share.
    mkdirSync("/tmp/claude", { recursive: true });
    const shared = mkdtempSync("/tmp/claude/mf-test-");
    writeFileSync(join(shared, "file"), "secret\n");
    cleanup.push(() => rmSync(shared, { recursive: true }));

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
      echo x >> "$BRIEF/../control/settings.json" 2>/dev/null && report changed control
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
    // Written out here: an entry that is no longer protected must make this test fail.
    const names = [
      "config",
      "hooks",
      "commondir",
      "config.worktree",
      "info/attributes",
      "objects/info/alternates",
    ];
    const probe = `
      cp -r .git "$OUT/before"
      for name in ${names.join(" ")}; do
        target=".git/$name"
        [ -d "$target" ] && target="$target/planted"
        echo planted >> "$target"
        rm -rf ".git/$name"
        ln -sfn /nowhere ".git/$name"
      done 2>/dev/null
      mv .git .git-moved 2>/dev/null
      mv .git/info .git/info-moved 2>/dev/null
      kept=all
      [ -e .git-moved ] || [ -e .git/info-moved ] && kept=moved
      for name in ${names.join(" ")}; do
        if [ -d "$OUT/before/$name" ]; then [ -z "$(ls -A ".git/$name")" ] || kept="not-$name"
        else cmp -s "$OUT/before/$name" ".git/$name" || kept="not-$name"; fi
      done
      echo "kept=$kept" > "$OUT/report"
      ${WORK}`;
    const outcome = await runStage(f.stage({ "script.sh": probe }));

    // "done" means that the metadata is as it was before the Worker, and its commit still arrived.
    expect(outcome).toMatchObject({ status: "done" });
    expect(readFileSync(join(outcome.stageDir, "out", "report"), "utf8")).toBe("kept=all\n");
  }, 60_000);

  test("cannot read the host's /var or the data folders outside home", async () => {
    const f = setup();
    // Files that this user can read and not everybody: a stand-in, and some of the host's own.
    const standIns = mkdtempSync("/var/tmp/mf-test-");
    cleanup.push(() => rmSync(standIns, { recursive: true }));
    writeFileSync(join(standIns, "private"), "secret\n", { mode: 0o640 });
    const hosts = spawnSync("find", ["/var", "-type", "f", "-readable", "!", "-perm", "-o+r"], {
      encoding: "utf8",
    }).stdout.split("\n");
    const files = [
      join(standIns, "private"),
      process.env.MAROMFLOW_TEST_PRIVATE,
      ...hosts.filter((path) => path && !/[\s'"$]/.test(path)).slice(0, 20),
    ].filter((path) => path !== undefined);
    const probe = `
      for path in ${files.map((path) => `'${path}'`).join(" ")}; do
        head -c1 "$path" >/dev/null 2>&1 && echo "read $path"
      done > "$OUT/report"
      for dir in /var/log /var/lib /var/spool /var/cache; do [ -e "$dir" ] && echo "seen $dir"; done >> "$OUT/report"
      for dir in /root /mnt /media /srv; do [ -n "$(ls -A "$dir" 2>/dev/null)" ] && echo "listed $dir"; done >> "$OUT/report"
      ${WORK}`;
    const outcome = await runStage(f.stage({ "script.sh": probe }));

    expect(outcome).toMatchObject({ status: "done" });
    expect(readFileSync(join(outcome.stageDir, "out", "report"), "utf8")).toBe("");
  }, 60_000);

  test("does not start once its Stage is over", async () => {
    const f = setup();
    const outcome = await runStage(f.stage({ "script.sh": WORK }));
    expect(outcome).toMatchObject({ status: "done" });
    const launchFile = join(outcome.stageDir, "launch.json");
    const launch = JSON.parse(readFileSync(launchFile, "utf8"));
    // The folders it needs are made again, so that only the end of the Stage holds it back.
    mkdirSync(launch.cwd);
    mkdirSync(launch.srtTmp);
    cleanup.push(() => rmSync(launch.srtTmp, { recursive: true, force: true }));
    const started = join(outcome.stageDir, "out", "argv.json");
    rmSync(started);
    const launcher = join(import.meta.dirname, "../../src/worker/launch.ts");
    spawnSync(process.execPath, [launcher, launchFile], {
      timeout: 4000,
      env: { ...process.env, MAROMFLOW_STAGE: outcome.stageDir },
    });
    for (const pid of processesWith(f.root)) process.kill(pid, "SIGKILL");

    expect(existsSync(started)).toBe(false);
  }, 60_000);

  // The sandbox hides the folders of the home folder and of /tmp as a whole. A repository that is
  // somewhere else is hidden only because maromflow names it.
  test.skipIf(!outside)(
    "hides a repository that is outside the folders it hides anyway",
    async () => {
      const f = setup({ under: outside as string });
      const another = join(f.root, "another-worktree");
      git(f.main, "worktree", "add", "-q", "-b", "other", another);
      const jobDir = join(f.root, "job");
      mkdirSync(jobDir);
      writeFileSync(join(jobDir, "earlier-stage"), "hello\n");
      const paths = [
        join(f.main, "README.md"),
        join(f.worktree, "README.md"),
        join(another, "README.md"),
        join(f.main, ".git", "config"),
        join(jobDir, "earlier-stage"),
        f.tokenFile,
      ];
      // A file of the same folder that nothing hides: the Worker must be able to read it.
      const unhidden = f.orcaBin;
      const probe = `
      for path in ${[...paths, unhidden].join(" ")}; do [ -n "$(cat "$path" 2>/dev/null)" ] && echo "$path"; done > "$OUT/read"
      ${WORK}`;
      const outcome = await runStage(f.stage({ "script.sh": probe }));

      expect(outcome).toMatchObject({ status: "done" });
      expect(readFileSync(join(outcome.stageDir, "out", "read"), "utf8")).toBe(`${unhidden}\n`);
    },
    60_000,
  );

  test("is ended at its time limit even when maromflow is gone", async () => {
    const f = setup();
    const ready = join(f.root, "job", "ready");
    const options = f.stage(
      { "script.sh": `touch "$OUT/ready"; sleep 120` },
      { timeLimitMs: 6000 },
    );
    const { agent: _, ...plain } = options;
    const spec = join(f.root, "drive.json");
    const agent = { bin: f.claude, readPaths: f.readPaths };
    writeFileSync(spec, JSON.stringify({ options: plain, agent }));
    const driver = spawn(process.execPath, [join(import.meta.dirname, "drive.ts"), spec], {
      stdio: "inherit",
    });
    const stages = join(f.root, "job", "stages");
    await until(
      () =>
        existsSync(stages) &&
        readdirSync(stages).some((s) => existsSync(join(stages, s, "out", "ready"))),
    );
    driver.kill("SIGKILL");
    expect(existsSync(ready)).toBe(false);
    expect(processesWith(f.root)).not.toEqual([]);

    await until(() => processesWith(f.root).length === 0);
    // The launcher also removes the folder it made for the sandbox's own files.
    const [stageDir] = readdirSync(stages).map((name) => join(stages, name));
    const { srtTmp } = JSON.parse(readFileSync(join(stageDir as string, "launch.json"), "utf8"));
    await until(() => !existsSync(srtTmp));
  }, 30_000);

  test("is ended with its terminal's first process", async () => {
    const f = setup();
    const running = runStage(f.stage({ "script.sh": `touch "$OUT/ready"; sleep 120` }));
    const stages = join(f.root, "job", "stages");
    await until(
      () =>
        existsSync(stages) &&
        readdirSync(stages).some((s) => existsSync(join(stages, s, "out", "ready"))),
    );
    const [launcher] = processesWith(f.root).filter((pid) =>
      readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("launch.ts"),
    );
    process.kill(launcher as number, "SIGKILL");

    expect(await running).toMatchObject({ status: "failed", reason: "terminal-closed" });
    expect(processesWith(f.root)).toEqual([]);
  }, 60_000);
});

/** The real token is added on the host to the listed requests, and is nowhere inside. */
describe.skipIf(sandboxMissing)("the login token of a Worker in the real sandbox", () => {
  test("is added on the way out, for the listed requests only, and never comes back", async () => {
    const keys = mkdtempSync(join(homedir(), ".maromflow-test-tls-"));
    cleanup.push(() => rmSync(keys, { recursive: true }));
    const [key, cert] = [join(keys, "key.pem"), join(keys, "cert.pem")];
    execFileSync(
      "openssl",
      [
        ..."req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost".split(" "),
        ...["-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert],
      ],
      { stdio: "ignore" },
    );

    // Echoes everything but the Authorization header, and notes that one for the test.
    const received: { line: string; authorization: string | undefined }[] = [];
    const logins: string[] = [];
    const server = tlsServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      (request, response) => {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          const { authorization, ...headers } = request.headers;
          logins.push(
            ...["x-api-key", "cookie", "proxy-authorization"].filter((n) => n in headers),
          );
          received.push({
            line: `${request.method} ${request.url}`,
            authorization,
          });
          response.end(JSON.stringify({ url: request.url, headers, body }));
        });
      },
    );
    const port = await listen(server, 0, "127.0.0.1");

    const f = setup({ env: { NODE_EXTRA_CA_CERTS: cert } });
    const api = `https://localhost:${port}`;
    const probe = `
      T="$CLAUDE_CODE_OAUTH_TOKEN"
      echo "$T" > "$OUT/placeholder"
      say() { echo "== $1"; shift; curl -s -m 10 -w ' [%{http_code}]' "$@"; echo; }
      {
        say messages -X POST -H "Authorization: Bearer $T" -H "x-api-key: mine" -H "cookie: a=b" \
          -H "x-custom: $T" -d "{"text":"$T"}" "${api}/v1/messages?beta=true&t=$T"
        say count -X POST -d "$T" ${api}/v1/messages/count_tokens
        say upload -X POST -H "x-api-key: mine" -d "$T" ${api}/v1/files
        say batches -X POST -d x ${api}/v1/messages/batches
        say get ${api}/v1/messages
        say dots -X POST -d x --path-as-is ${api}/v1/messages/../files
        say plain -X POST -d x http://localhost:${port}/v1/messages
        say capitals -X POST -H "x-api-key: mine" -d x https://LOCALHOST:${port}/v1/files
        say socks -X POST -H "x-api-key: mine" -d x -x "socks5h://\${HTTPS_PROXY#http://}" ${api}/v1/files
      } > "$OUT/answers" 2>&1
      for file in /proc/[0-9]*/environ; do cat "$file" 2>/dev/null | tr '\\0' '\\n'; done > "$OUT/environ"
      ${WORK}`;
    const agent = claudeAgent({ bin: f.claude, readPaths: f.readPaths });
    const host = `localhost:${port}`;
    const outcome = await runStage(
      f.stage({ "script.sh": probe }, { agent: { ...agent, api: { ...agent.api, host } } }),
    );

    expect(outcome).toMatchObject({ status: "done" });
    const out = (name: string) => readFileSync(join(outcome.stageDir, "out", name), "utf8");
    expect(filesWith(outcome.stageDir, f.token)).toEqual([]);
    expect(out("placeholder")).toContain("placeholder");
    expect(out("environ")).not.toContain(f.token);
    expect(logins).toEqual([]);
    // Only the two listed requests arrived, with maromflow's Authorization in place of any other.
    expect(received).toEqual([
      {
        line: expect.stringMatching(/^POST \/v1\/messages\?beta=true&t=/),
        authorization: `Bearer ${f.token}`,
      },
      { line: "POST /v1/messages/count_tokens", authorization: `Bearer ${f.token}` },
    ]);
  }, 60_000);
});

describe.skipIf(sandboxMissing)("a claude-local Worker in the real sandbox", () => {
  test.each(["127.0.0.1", "localhost"])(
    "reaches its server at %s, and neither the subscription's API nor its token",
    async (name) => {
      const received: { line: string; authorization: string | undefined }[] = [];
      const server = httpServer((request, response) => {
        const { authorization } = request.headers;
        received.push({ line: `${request.method} ${request.url}`, authorization });
        response.end("from-the-local-server");
      });
      const port = await listen(server, 0, "127.0.0.1");
      const url = `http://${name}:${port}`;

      const f = setup();
      // It is never read: a file that nobody can read does not stop the Stage.
      chmodSync(f.tokenFile, 0o000);
      const probe = `
      {
        echo "messages=$(curl -s -m 10 -X POST -H 'Authorization: Bearer mine' -d x "$ANTHROPIC_BASE_URL/v1/messages?beta=true")"
        curl -s -m 10 -o /dev/null -X POST -d x "$ANTHROPIC_BASE_URL/v1/messages/count_tokens"
        curl -s -m 10 -o /dev/null "$ANTHROPIC_BASE_URL/v1/models"
        curl -s -m 10 -o /dev/null -X POST -d x "$ANTHROPIC_BASE_URL/api/v0/models/load"
        curl -s -m 5 --noproxy '*' "$ANTHROPIC_BASE_URL/v1/messages" && echo reached-direct
        curl -s -m 10 -o /dev/null -D "$OUT/head" -X POST -d x https://api.anthropic.com/v1/messages ||
          echo api-refused
        grep -qi blocked-by-allowlist "$OUT/head" && echo api-blocked
        [ -e '${f.tokenFile}' ] && cat '${f.tokenFile}'
      } > "$OUT/report" 2>/dev/null
      for file in /proc/[0-9]*/environ; do cat "$file" 2>/dev/null | tr '\\0' '\\n'; done > "$OUT/environ"
      ${WORK}`;
      const agent = claudeLocalAgent({ url, bin: f.claude, readPaths: f.readPaths });
      const outcome = await runStage(f.stage({ "script.sh": probe }, { agent }));

      expect(outcome).toMatchObject({ status: "done" });
      const out = (file: string) => readFileSync(join(outcome.stageDir, "out", file), "utf8");
      expect(out("report")).toContain("messages=from-the-local-server\n");
      expect(out("report")).toMatch(/api-(refused|blocked)/);
      expect(out("report")).not.toContain("reached-direct");
      expect(out("report")).not.toContain("sk-ant");
      // Only the listed requests arrive, and with no login.
      expect(received).toEqual([
        { line: "POST /v1/messages?beta=true", authorization: undefined },
        { line: "POST /v1/messages/count_tokens", authorization: undefined },
      ]);
      expect(out("environ")).toContain("ANTHROPIC_BASE_URL=");
      expect(out("environ")).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
      expect(out("environ")).not.toContain(f.token);
      const launch = JSON.parse(readFileSync(join(outcome.stageDir, "launch.json"), "utf8"));
      expect(launch).not.toHaveProperty("login");
      expect(launch.settings.network.deniedDomains).toEqual(["api.anthropic.com"]);
    },
    60_000,
  );

  test("refuses the subscription's API as an allowed host", async () => {
    const f = setup();
    const agent = claudeLocalAgent({ url: "http://127.0.0.1:1234", bin: f.claude });
    const options = f.stage({ "script.sh": WORK }, { agent, allowedHosts: ["*.anthropic.com"] });
    await expect(runStage(options)).rejects.toThrow("cannot be an allowed host");
  });
});

async function until(done: () => boolean, ms = 20_000) {
  for (const deadline = Date.now() + ms; !done(); ) {
    if (Date.now() > deadline) throw new Error("waited too long");
    await new Promise((resume) => setTimeout(resume, 100));
  }
}
