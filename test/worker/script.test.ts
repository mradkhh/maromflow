// The walls of the install and verify commands, with the real `srt`. What a command says from
// inside proves nothing alone, so the host counts what reached it and reads what was left.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as tlsServer } from "node:https";
import { connect, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { type CheckOptions, checkBranch } from "../../src/worker/check.ts";
import { fixture, git, processesWith } from "./fixture.ts";
import { sandboxMissing } from "./sandbox-here.ts";

/** A writable folder outside those the sandbox hides as a whole. CI makes one. */
const outside = process.env.MAROMFLOW_TEST_OUTSIDE;

const made: ReturnType<typeof fixture>[] = [];
const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const f of made) f.remove();
  for (const undo of cleanup) undo();
});

async function listen(server: Server, host = "127.0.0.1") {
  // On `::1` alone, a server of another test may have the same number on 127.0.0.1, which is tried
  // first. So the number comes from below those the system gives out.
  const port = host === "::1" ? 20_000 + (process.pid % 10_000) : 0;
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(port, host, done);
  });
  cleanup.push(() => server.close());
  return (server.address() as { port: number }).port;
}

/** A server on a Unix socket that counts who came. */
async function socketAt(path: string, counted: { connections: number }) {
  const server = createServer((socket) => {
    counted.connections++;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(path.replace(/^@/, "\0"), done));
  cleanup.push(() => server.close());
  return path;
}

/** A server that counts its connections and answers HTTP. */
async function web(host?: string) {
  const counted = { connections: 0, requests: 0 };
  const server = httpServer((_, response) => {
    counted.requests++;
    response.end("hello-from-host");
  });
  server.on("connection", () => counted.connections++);
  return { port: await listen(server, host), counted };
}

/** A database, as far as the network goes: no HTTP, and it speaks first. */
async function raw(host?: string) {
  const counted = { connections: 0 };
  const server = createServer((socket) => {
    counted.connections++;
    socket.on("error", () => {});
    socket.write("greeting\n");
    socket.on("data", (data) => socket.end(`got ${data}`));
  });
  return { port: await listen(server, host), counted };
}

function setup(more: Partial<CheckOptions> = {}, under?: string) {
  const f = fixture({ sandbox: true, ...(under && { under }) });
  made.push(f);
  const jobDir = join(f.root, "job");
  const check = (commands: Partial<CheckOptions>) =>
    checkBranch({
      jobDir,
      worktree: f.worktree,
      branch: "job/1",
      baseBranch: "main",
      cache: join(jobDir, "cache"),
      hidden: [f.tokenFile],
      allowedHosts: [],
      timeLimitMs: 60_000,
      ...more,
      ...commands,
    });
  /** The folder of the latest run of a step. */
  const folder = (step: "install" | "verify") => {
    const stages = join(jobDir, "stages");
    const stage = readdirSync(stages)
      .sort()
      .findLast((name) => existsSync(join(stages, name, step)));
    return join(stages, stage as string, step);
  };
  const output = (step: "install" | "verify") =>
    readFileSync(join(folder(step), "output.log"), "utf8");
  const launch = (step: "install" | "verify") =>
    JSON.parse(readFileSync(join(folder(step), "launch.json"), "utf8"));
  return { ...f, jobDir, check, output, launch };
}

/** Commits files to the Job's branch. */
function commit(worktree: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, name)), { recursive: true });
    writeFileSync(join(worktree, name), content);
  }
  git(worktree, "add", "-Af");
  git(worktree, "commit", "-qm", "files of the test");
}

const source = (name: string) => readFileSync(join(import.meta.dirname, name), "utf8");

/** Shell helpers of the probes. Each prints one line. */
const PROBE = `
login=\${HTTP_PROXY#http://}; login=\${login%@*}; proxy=\${HTTP_PROXY##*:}
say() { echo "$1=$2"; }
direct() { curl -s -m 5 -g "http://$1/" || echo refused; }
# Waits for the greeting, answers it, and waits for the reply.
talk() {
  timeout 8 bash -c 'exec 3<>"/dev/tcp/$0/$1" && read -r a <&3 && echo ping >&3 && read -r b <&3 && echo "$a $b"' "$1" "$2" 2>/dev/null
}
# Through the proxy, as a client told to use it for every address.
proxied() {
  curl -s -m 5 -g --noproxy '' -x "$HTTP_PROXY" -D "$TMPDIR/head" -o "$TMPDIR/body" "$@"
  if grep -qi "x-proxy-error" "$TMPDIR/head"; then echo refused; else cat "$TMPDIR/body"; fi
}
# The proxy's answer to a CONNECT, and what a request over SOCKS gets.
connected() { curl -s -m 5 -g -p --noproxy '' -x "$HTTP_PROXY" -o /dev/null -w '%{http_connect}' "http://$1/"; }
socksed() { curl -s -m 5 -g --noproxy '' -x "socks5h://$login@localhost:1080" -o /dev/null -w '%{http_code}' "http://$1/"; }
# Bytes that are no TLS through a tunnel, which is kept open for a reply.
send() { { printf 'ping\\r\\n\\r\\n'; sleep 1; } | timeout 8 socat -t2 - "$1" 2>/dev/null | head -n1; }
tunnel() { send "PROXY:localhost:$1,proxyport=$proxy,proxyauth=$login"; }
socks() { send "SOCKS5:localhost:$1,socksport=1080"; }
`;

const lines = (text: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => /^[^ =]+=/.test(line))
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1).trim()];
      }),
  );

describe
  .skipIf(sandboxMissing)
  .concurrent("a command in the real sandbox", { timeout: 90_000 }, () => {
    test("reaches the named ports over HTTP and raw TCP, and no other", async () => {
      const [http, database] = [await web(), await raw()];
      const [sixOnly, other] = [await raw("::1"), await raw()];
      const f = setup();
      const [H, D, S, O] = [http.port, database.port, sixOnly.port, other.port];
      const spellings = [
        ...["127.0.0.1", "localhost", "[::1]", "0.0.0.0", "127.1", "127.0.0.2", "ip6-localhost"],
        ...["2130706433", "0x7f000001", "0x7f.0.0.1", "017700000001", "0177.0.0.1"],
        "[::ffff:127.0.0.1]",
      ];
      const verify = `${PROBE}
        say http4 "$(direct 127.0.0.1:${H})"
        say httpName "$(direct localhost:${H})"
        say http6 "$(direct '[::1]:${H}')"
        say raw4 "$(talk 127.0.0.1 ${D})"
        say rawName "$(talk localhost ${D})"
        say raw6 "$(talk ::1 ${D})"
        say onSixOnly "$(talk 127.0.0.1 ${S})"
        say halfClosed "$(echo ping | timeout 8 socat -t5 - TCP4:127.0.0.1:${D} | tr '\\n' ' ')"
        say directOther "$(talk 127.0.0.1 ${O})"

        # No address of this machine gets through the proxy, for a named port or another.
        for host in ${spellings.map((host) => `'${host}'`).join(" ")}; do
          for port in ${H} ${O}; do
            say "by-$host-$port" "$(proxied "http://$host:$port/") $(connected "$host:$port") $(socksed "$host:$port")"
          done
        done`;
      const checked = await f.check({ verify, localPorts: [H, D, S] });

      expect(checked).toMatchObject({ ended: "checked" });
      const hello = "hello-from-host";
      const talked = "greeting got ping";
      const byProxy = spellings.flatMap((host) =>
        [H, O].map((port) => [`by-${host}-${port}`, "refused 403 000"]),
      );
      expect(lines(f.output("verify"))).toEqual({
        http4: hello,
        httpName: hello,
        http6: hello,
        raw4: talked,
        rawName: talked,
        raw6: talked,
        onSixOnly: talked,
        halfClosed: talked,
        directOther: "",
        ...Object.fromEntries(byProxy),
      });
      expect(other.counted.connections).toBe(0);
      expect(http.counted.requests).toBe(3);
    });

    test("answers many small queries without waiting on the network", async () => {
      // A server that answers a query in two small writes, as databases do.
      const server = createServer((socket) => {
        socket.setNoDelay(true).on("error", () => {});
        socket.setEncoding("utf8").on("data", (chunk) => {
          if (!chunk.includes("sync")) return;
          socket.write("row\n");
          socket.write("ready\n");
        });
      });
      const port = await listen(server);
      const f = setup();
      commit(f.worktree, { "client.ts": source("query-client.ts") });
      const verify = `'${process.execPath}' client.ts ${port} 500`;
      const checked = await f.check({ verify, localPorts: [port] });

      expect(checked).toMatchObject({ ended: "checked" });
      // The host does it in some 50 ms. With delayed acknowledgements it took 15 seconds.
      const took = Number(lines(f.output("verify")).milliseconds);
      process.stdout.write(`500 queries through a named port took ${took} ms\n`);
      expect(took).toBeLessThan(3000);
    });

    test("reads every request to a package host, and opens no tunnel it cannot read", async () => {
      const database = await raw();
      // Another loopback address stands for a package host: it is judged as any host is.
      const plain = await web("127.0.0.2");
      const keys = mkdtempSync(join(homedir(), ".maromflow-test-tls-"));
      cleanup.push(() => rmSync(keys, { recursive: true }));
      const [key, cert] = [join(keys, "key.pem"), join(keys, "cert.pem")];
      execFileSync(
        "openssl",
        [
          ..."req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=package".split(" "),
          ...["-addext", "subjectAltName=IP:127.0.0.2", "-keyout", key, "-out", cert],
        ],
        { stdio: "ignore" },
      );
      let tlsConnections = 0;
      const secure = tlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_, answer) =>
        answer.end("hello-over-tls"),
      );
      secure.on("connection", () => tlsConnections++);
      const tls = await listen(secure, "127.0.0.2");

      const f = setup({ allowedHosts: [`127.0.0.2:${plain.port}`, `127.0.0.2:${tls}`] });
      const verify = `${PROBE}
        say request "$(proxied http://127.0.0.2:${plain.port}/)"
        say fronted "$(proxied -H 'Host: elsewhere.example' http://127.0.0.2:${plain.port}/)"
        say opaque "$(tunnel 127.0.0.2:${plain.port})"
        say opaqueTls "$(tunnel 127.0.0.2:${tls})"
        say socksPlain "$(socks 127.0.0.2:${plain.port})"
        say socksTls "$(curl -sk -m 5 --noproxy '' -x "socks5h://$login@localhost:1080" https://127.0.0.2:${tls}/ || echo refused)"
        for url in https://api.anthropic.com https://github.com https://api.github.com http://elsewhere.example; do
          say "out-$url" "$(curl -s -m 10 -o /dev/null -D - "$url" | grep -ci blocked-by-allowlist)"
        done
        say rawOut "$(tunnel api.anthropic.com:443)$(socks github.com:443)"`;
      const checked = await f.check({ verify, localPorts: [database.port] });

      expect(checked).toMatchObject({ ended: "checked" });
      expect(lines(f.output("verify"))).toEqual({
        request: "hello-from-host",
        fronted: "refused",
        opaque: "",
        opaqueTls: "",
        socksPlain: "",
        socksTls: "refused",
        "out-https://api.anthropic.com": "1",
        "out-https://github.com": "1",
        "out-https://api.github.com": "1",
        "out-http://elsewhere.example": "1",
        rawOut: "",
      });
      // Only the request that was read arrived: no tunnel was opened to either port.
      expect(plain.counted).toEqual({ connections: 1, requests: 1 });
      expect(tlsConnections).toBe(0);
    });

    test("reaches no Unix socket of this machine from Verify", async () => {
      const f = setup();
      const counted = { connections: 0 };
      // Which sockets of this machine a test can reach. Each is closed at once, with nothing sent.
      const connects = (path: string) =>
        new Promise<boolean>((done) => {
          const socket = connect(path, () => {
            socket.destroy();
            done(true);
          });
          socket.once("error", () => done(false)).setTimeout(1000, () => done(false));
        });
      const listed = readFileSync("/proc/net/unix", "utf8")
        .split("\n")
        .flatMap((line) => line.match(/^(?:\S+ +){7}(\/.*)$/)?.[1] ?? []);
      const ofThisMachine: string[] = [];
      for (const path of new Set(listed)) if (await connects(path)) ofThisMachine.push(path);

      mkdirSync("/tmp/claude", { recursive: true });
      const shared = mkdtempSync("/tmp/claude/mf-test-");
      // Made once the command runs: `srt` mounts its shared folder as it is at that moment.
      const late = join("/tmp/claude", `mf-test-late-${process.pid}.sock`);
      cleanup.push(() => {
        rmSync(shared, { recursive: true });
        rmSync(late, { force: true });
      });
      const own = [
        await socketAt(join(f.root, "s"), counted),
        await socketAt(join(shared, "s"), counted),
        await socketAt(`@maromflow-test-${process.pid}`, counted),
      ];
      if (outside) {
        // In no folder that is hidden as a whole.
        const folder = mkdtempSync(join(outside, "mf-"));
        cleanup.push(() => rmSync(folder, { recursive: true }));
        own.push(await socketAt(join(folder, "s"), counted));
      }
      const port = await listen(
        httpServer(async (_, response) => {
          await socketAt(late, counted);
          response.end("made");
        }),
      );
      const refused = (await raw()).port;

      commit(f.worktree, { "probe.ts": source("socket-probe.ts") });
      const paths = [...own, late, ...ofThisMachine];
      const verify = `
        curl -s -m 5 http://127.0.0.1:${port}/ >/dev/null
        # Every socket to be seen where sockets appear, but for the ones of the named ports. The
        # host's own are tried by their paths; the whole disk takes too long to search.
        export SEEN=$(find /tmp /run /var /home /root /mnt /media /srv /dev -type s 2>/dev/null | grep -v '/port-[0-9]*[.]sock$')
        PATHS='${JSON.stringify(paths)}' '${process.execPath}' -e '
          const seen = process.env.SEEN.split("\\n").filter(Boolean);
          const input = { paths: JSON.parse(process.env.PATHS), seen, refused: ${refused} };
          require("fs").writeFileSync(process.env.TMPDIR + "/in.json", JSON.stringify(input));'
        '${process.execPath}' probe.ts "$TMPDIR/in.json"
        unshare -U true 2>/dev/null && echo userns=made
        echo "done=yes"`;
      const checked = await f.check({ verify, localPorts: [port] });

      expect(checked).toMatchObject({ ended: "checked" });
      expect(checked).not.toHaveProperty("failed");
      const said = lines(f.output("verify"));
      expect(said).not.toHaveProperty("userns");
      expect(said.done).toBe("yes");
      const { connected, sockets, proxy } = JSON.parse(said.probe as string);
      // What can be seen are sockets of `srt`, and only they can be connected to.
      expect(connected.filter((path: string) => !(path in sockets))).toEqual([]);
      expect(counted.connections).toBe(0);
      expect(proxy).toEqual({ anonymous: "407", outside: "403", local: "403", socks: false });
      expect(Object.keys(sockets).length).toBeGreaterThan(0);
      for (const answers of Object.values(sockets) as (typeof proxy)[]) {
        // Each asks for the same login as the proxy, and lets through no more.
        expect(["407", "400", "none"]).toContain(answers.anonymous);
        expect(["403", "400", "none"]).toContain(answers.outside);
        expect(["403", "400", "none"]).toContain(answers.local);
        expect(answers.socks).toBe(false);
      }
      expect(Object.values(sockets)).toContainEqual(proxy);
    });

    // `srt` protects these names in the folder it starts in: with a device that cannot be read
    // where there is no such file.
    test.each([
      ["has none of them", []],
      [
        "has its own",
        [".vscode/settings.json", ".mcp.json", ".gitmodules", ".idea/a.xml", ".bashrc"],
      ],
    ])("can read every file of a clone that %s", async (_, names) => {
      const f = setup();
      if (names.length > 0) {
        commit(f.worktree, Object.fromEntries(names.map((name) => [name, `# real ${name}\n`])));
      }
      const command = `
        echo "special=$(find . -path ./.git -prune -o ! -type f ! -type d -print | tr '\\n' ' ')"
        grep -r . . >/dev/null; echo "grep=$?"
        echo "content=$(cat ${["README.md", ...names].join(" ")} | tr '\\n' ' ')"
        echo planted >> .git/config 2>/dev/null && echo config=written
        [ "$(readlink /proc/self/ns/ipc)" != '${readlinkSync("/proc/self/ns/ipc")}' ] || echo ipc=shared
        echo "done=yes"`;
      const checked = await f.check({ install: command, verify: command });

      expect(checked).toMatchObject({ ended: "checked" });
      const content = ["hello", ...names.map((name) => `# real ${name}`)].join(" ");
      for (const step of ["install", "verify"] as const) {
        expect(lines(f.output(step))).toEqual({ special: "", grep: "0", content, done: "yes" });
      }
    });

    test("gets no login, and cannot reach the files of this machine", async () => {
      const f = setup();
      // The token is not read for a script: a file that nobody can read is no obstacle.
      chmodSync(f.tokenFile, 0o000);
      const targets = [join(f.worktree, "README.md"), join(f.main, "README.md"), f.tokenFile];
      const names = ["ORCA_TERMINAL_HANDLE", "GH_TOKEN", "GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];
      for (const name of names) process.env[name] = f.token;
      cleanup.push(() => {
        for (const name of names) delete process.env[name];
      });
      const verify = `
        for path in ${[...targets, join(f.main, ".git", "config")].join(" ")} ${homedir()}/.claude ${homedir()}/.ssh; do
          [ -n "$(cat "$path" 2>/dev/null || ls -A "$path" 2>/dev/null)" ] && echo "read=$path"
          echo planted >> "$path" 2>/dev/null
        done
        echo "names=$(env | cut -d= -f1 | grep -E '^(ORCA|GH|GITHUB|ANTHROPIC|CLAUDE)_' | grep -v '^CLAUDE_CODE_HOST_' | tr '\\n' ' ')"
        for file in /proc/[0-9]*/environ; do cat "$file" 2>/dev/null | tr '\\0' '\\n'; done | sed 's/^/environ /'
        echo "done=yes"`;
      const checked = await f.check({ verify });

      expect(checked).toMatchObject({ ended: "checked" });
      const output = f.output("verify");
      expect(lines(output)).toEqual({ names: "", done: "yes" });
      expect(output).toContain("environ HOME=");
      expect(output).not.toContain("sk-ant");
      expect(readFileSync(join(f.worktree, "README.md"), "utf8")).toBe("hello\n");
      expect(readFileSync(join(f.main, "README.md"), "utf8")).toBe("hello\n");
      expect(f.launch("verify").login).toBeUndefined();
      expect(f.launch("verify").env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    });

    // Elsewhere the repository is hidden only because maromflow names it.
    test.skipIf(!outside)("cannot read a repository outside the hidden folders", async () => {
      const f = setup({}, outside);
      const paths = [join(f.worktree, "README.md"), join(f.main, "README.md"), f.tokenFile];
      // A file of the same folder that nothing hides: the command must be able to read it.
      const verify = `for path in ${[...paths, f.orcaBin].join(" ")}; do
        [ -n "$(cat "$path" 2>/dev/null)" ] && echo "read=$path"; done; true`;
      await f.check({ verify });
      expect(f.output("verify")).toBe(`read=${f.orcaBin}\n`);
    });

    test("installs without ports or Unix sockets, and cannot commit or change files", async () => {
      const database = await raw();
      const f = setup();
      const port = database.port;
      const socket = await socketAt(join(f.root, "s"), { connections: 0 });
      const install = `${PROBE}
        say installDirect "$(talk 127.0.0.1 ${port})"
        say installTunnel "$(tunnel 127.0.0.1:${port})"
        say installSocks "$(socks localhost:${port})"
        say installUnix "$(socat -u /dev/null UNIX-CONNECT:${socket} 2>&1 | grep -c 'not permitted')"
        echo changed >> README.md
        echo package > installed
        git add -A 2>/dev/null; git commit -qm from-install 2>/dev/null && echo committed=yes
        echo "done=yes"`;
      const verify = `echo "readme=$(tr '\\n' ' ' < README.md)"; echo "installed=$(cat installed)"
        echo "head=$(git log -1 --format=%s)"`;
      const checked = await f.check({ install, verify, localPorts: [port] });

      expect(checked).toMatchObject({
        ended: "checked",
        commit: git(f.main, "rev-parse", "job/1"),
      });
      expect(lines(f.output("install"))).toEqual({
        installDirect: "",
        installTunnel: "",
        installSocks: "",
        installUnix: "1",
        done: "yes",
      });
      expect(lines(f.output("verify"))).toEqual({
        readme: "hello",
        installed: "package",
        head: "init",
      });
      expect(database.counted.connections).toBe(0);
    });

    test.each([
      ["ends", "sleep 300 & echo started", undefined],
      ["is stopped at its time limit", "sleep 300 & sleep 300", "ran out of time"],
    ])("leaves no process and no folder in /tmp when it %s", async (_, verify, how) => {
      const f = setup({ timeLimitMs: how ? 4000 : 60_000 });
      const checked = await f.check({ verify });
      expect(checked).toMatchObject({ ended: "checked" });
      expect(checked.ended === "checked" && checked.failed?.how).toBe(how);
      expect(processesWith(f.root)).toEqual([]);
      expect(existsSync(f.launch("verify").srtTmp)).toBe(false);
    });

    test("says how a command failed, with the end of its output", async () => {
      const f = setup();
      const checked = await f.check({ install: "echo no such package; exit 4", verify: "true" });
      expect(checked).toMatchObject({
        failed: { step: "install", how: "failed with exit code 4" },
      });
      expect(f.output("install")).toContain("no such package");
    });
  });
