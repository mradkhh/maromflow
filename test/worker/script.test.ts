// The walls of the install and verify commands, with the real `srt`. What a command says from
// inside proves nothing alone, so the host counts what reached it and reads what was left.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as tlsServer } from "node:https";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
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
  await new Promise<void>((done) => server.listen(0, host, done));
  cleanup.push(() => server.close());
  return (server.address() as { port: number }).port;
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
async function raw() {
  const counted = { connections: 0 };
  const server = createServer((socket) => {
    counted.connections++;
    socket.on("error", () => {});
    socket.write("greeting\n");
    socket.on("data", (data) => socket.end(`got ${data}`));
  });
  return { port: await listen(server), counted };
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
  /** The output of the latest run of a step. */
  const output = (step: "install" | "verify") => {
    const stages = join(jobDir, "stages");
    const stage = readdirSync(stages)
      .sort()
      .findLast((name) => existsSync(join(stages, name, step)));
    return readFileSync(join(stages, stage as string, step, "output.log"), "utf8");
  };
  return { ...f, jobDir, check, output };
}

/** Shell helpers of the probes. Each prints one line. */
const PROBE = `
login=\${HTTP_PROXY#http://}; login=\${login%@*}; proxy=\${HTTP_PROXY##*:}
say() { echo "$1=$2"; }
direct() { curl -s -m 5 -g "http://$1/" || echo refused; }
# Through the proxy, as a client told to use it for every address.
proxied() {
  curl -s -m 5 -g --noproxy '' -x "$HTTP_PROXY" -D "$TMPDIR/head" -o "$TMPDIR/body" "$@"
  if grep -qi "x-proxy-error" "$TMPDIR/head"; then echo refused; else cat "$TMPDIR/body"; fi
}
# Sends a line after the greeting.
talk() { { sleep 0.5; echo ping; sleep 0.5; } | timeout 8 socat -t2 - "$1" 2>/dev/null | tr '\\n' ' '; }
tunnel() { talk "PROXY:localhost:$1,proxyport=$proxy,proxyauth=$login"; }
socks() { { sleep 0.5; echo ping; sleep 0.5; } | curl -s -m 5 --noproxy '' -x "socks5h://$login@localhost:1080" "telnet://$1" | tr '\\n' ' '; }
`;

const lines = (text: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => /^[\w-]+=/.test(line))
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1).trim()];
      }),
  );

describe
  .skipIf(sandboxMissing)
  .concurrent("a command in the real sandbox", { timeout: 90_000 }, () => {
    test("reaches the named ports over HTTP and raw TCP, and no other", async () => {
      const [http, database, other] = [await web(), await raw(), await raw()];
      const f = setup();
      const [H, D, O] = [http.port, database.port, other.port];
      const verify = `${PROBE}
      say http4 "$(direct 127.0.0.1:${H})"
      say httpName "$(direct localhost:${H})"
      say http6 "$(direct '[::1]:${H}')"
      say httpProxied "$(proxied http://localhost:${H}/)"
      say raw4 "$(talk TCP4:127.0.0.1:${D})"
      say rawName "$(talk TCP:localhost:${D})"
      say raw6 "$(talk 'TCP6:[::1]:${D}')"
      say rawFirst "$(exec 3<>/dev/tcp/localhost/${D} && head -n1 <&3)"

      say directOther "$(talk TCP4:127.0.0.1:${O})"
      for host in 127.0.0.1 localhost '[::1]' 0.0.0.0 127.1 2130706433 127.0.0.2; do
        say "proxied-$(echo $host | tr -c 'a-z0-9\\n' _)" "$(proxied "http://$host:${O}/")"
      done
      say named2 "$(proxied "http://127.0.0.2:${H}/")"
      say named6 "$(proxied "http://[::1]:${H}/")"
      say named0 "$(proxied "http://0.0.0.0:${H}/")"
      say tunnelOther "$(tunnel 127.0.0.1:${O})"
      say tunnelName "$(tunnel localhost:${O})"
      say socksOther "$(socks 127.0.0.1:${O})"
      say privileged "$(tunnel 127.0.0.1:22)"
    `;
      const checked = await f.check({ verify, localPorts: [H, D] });

      expect(checked).toMatchObject({ ended: "checked" });
      const seen = lines(f.output("verify"));
      const hello = "hello-from-host";
      const talked = "greeting got ping";
      expect(seen).toEqual({
        http4: hello,
        httpName: hello,
        http6: hello,
        httpProxied: hello,
        raw4: talked,
        rawName: talked,
        raw6: talked,
        rawFirst: "greeting",
        directOther: "",
        "proxied-127_0_0_1": "refused",
        "proxied-localhost": "refused",
        "proxied-___1_": "refused",
        "proxied-0_0_0_0": "refused",
        "proxied-127_1": "refused",
        "proxied-2130706433": "refused",
        "proxied-127_0_0_2": "refused",
        named2: "refused",
        named6: "refused",
        named0: "refused",
        tunnelOther: "",
        tunnelName: "",
        socksOther: "",
        privileged: "",
      });
      expect(other.counted.connections).toBe(0);
      expect(http.counted.requests).toBe(4);
    });

    test("still reads every request to a package host when local ports are open", async () => {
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
      const secure = tlsServer(
        { key: readFileSync(key), cert: readFileSync(cert) },
        (_, response) => response.end("hello-over-tls"),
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
        say "out-$(echo $url | tr -c 'a-z0-9\\n' _)" "$(curl -s -m 10 -o /dev/null -D - "$url" | grep -ci blocked-by-allowlist)"
      done
      say rawOut "$(tunnel api.anthropic.com:443)$(socks github.com:22)"
    `;
      const checked = await f.check({ verify, localPorts: [database.port] });

      expect(checked).toMatchObject({ ended: "checked" });
      expect(lines(f.output("verify"))).toEqual({
        request: "hello-from-host",
        fronted: "refused",
        opaque: "",
        opaqueTls: "",
        socksPlain: "",
        socksTls: "refused",
        "out-https___api_anthropic_com": "1",
        "out-https___github_com": "1",
        "out-https___api_github_com": "1",
        "out-http___elsewhere_example": "1",
        rawOut: "",
      });
      // Only the request that was read arrived: no tunnel was opened to either port.
      expect(plain.counted).toEqual({ connections: 1, requests: 1 });
      expect(tlsConnections).toBe(0);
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
      const [stage] = readdirSync(join(f.jobDir, "stages"));
      const file = join(f.jobDir, "stages", stage as string, "verify", "launch.json");
      const launch = JSON.parse(readFileSync(file, "utf8"));
      expect(launch.login).toBeUndefined();
      expect(launch.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    });

    // Elsewhere the repository is hidden only because maromflow names it.
    test.skipIf(!outside)(
      "cannot read a repository outside the folders hidden anyway",
      async () => {
        const f = setup({}, outside);
        const paths = [join(f.worktree, "README.md"), join(f.main, "README.md"), f.tokenFile];
        // A file of the same folder that nothing hides: the command must be able to read it.
        const verify = `for path in ${[...paths, f.orcaBin].join(" ")}; do
      [ -n "$(cat "$path" 2>/dev/null)" ] && echo "read=$path"; done; true`;
        await f.check({ verify });
        expect(f.output("verify")).toBe(`read=${f.orcaBin}\n`);
      },
    );

    test("installs without the local ports, and cannot commit or change tracked files", async () => {
      const database = await raw();
      const f = setup();
      const port = database.port;
      const install = `${PROBE}
      say installDirect "$(talk TCP4:127.0.0.1:${port})"
      say installTunnel "$(tunnel 127.0.0.1:${port})"
      say installSocks "$(socks localhost:${port})"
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
    ])("leaves no process when it %s", async (_, verify, how) => {
      const f = setup({ timeLimitMs: how ? 4000 : 60_000 });
      const checked = await f.check({ verify });
      expect(checked).toMatchObject({ ended: "checked" });
      expect(checked.ended === "checked" && checked.failed?.how).toBe(how);
      expect(processesWith(f.root)).toEqual([]);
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
