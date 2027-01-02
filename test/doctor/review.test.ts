// What a review of `doctor` and `setup` found: each case as it was reproduced.
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, test } from "vitest";
import { unitFile } from "../../src/setup/service.ts";
import { quote } from "../../src/worker/quote.ts";
import { hostGit } from "../fake-github/server.ts";
import { CONFIG, flat, type Machine, machine, removeWorlds, TOKEN } from "./world.ts";

afterAll(removeWorlds);

const enter = (count: number) => Array<string>(count).fill("");
const policyFile = (m: Machine) => join(m.configDir, "policy.json");
const policyOf = (m: Machine) => JSON.parse(readFileSync(policyFile(m), "utf8"));
const otherKey = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs1",
    format: "pem",
  }) as string;

/** A re-run in which Enter keeps all up to the models, which are given. */
const newModel = (model: string, ...rest: string[]) => [...enter(6), model, ...enter(7), ...rest];

describe.concurrent("setup", () => {
  test("keeps what was added by hand after a run that was stopped", async ({ expect }) => {
    const m = await machine();
    m.configure();
    expect((await m.run("setup", { lines: ["", ""] })).code).toBe(130);
    writeFileSync(policyFile(m), JSON.stringify({ ...m.policy(), limits: { attempts: 7 } }));
    const { code, out } = await m.run("setup", { lines: newModel("other", "y", "n", "n") });
    expect(code, out).toBe(0);
    expect(policyOf(m)).toMatchObject({
      limits: { attempts: 7 },
      stages: { build: { model: "other" } },
    });
  });

  test("offers no owner for another's account or an organization", async ({ expect }) => {
    for (const type of ["User", "Organization"]) {
      const m = await machine();
      m.github.account.owner.type = type;
      const lines = [
        "acme/widgets",
        ...(type === "User" ? ["n"] : []),
        "12345",
        m.github.app.keyFile,
        TOKEN,
        m.checkout,
        "",
      ];
      const { code, out } = await m.run("setup", { lines });
      expect(flat(out), type).toContain("Your GitHub login");
      expect(out, type).not.toContain("[acme]");
      // Enter gives none, and it is asked again until the input ends.
      expect(code).toBe(130);
    }
  });

  test("takes a token pasted in two parts", async ({ expect }) => {
    const m = await machine();
    const lines = [
      "acme/widgets",
      "y",
      "12345",
      m.github.app.keyFile,
      TOKEN.slice(0, 60),
      TOKEN.slice(60),
      m.checkout,
    ];
    const { out } = await m.run("setup", { lines });
    expect(out).not.toContain(TOKEN.slice(60));
    expect(readFileSync(join(m.configDir, "claude-token"), "utf8")).toBe(`${TOKEN}\n`);
  });

  test("says of a token that was cut off, and saves nothing", async ({ expect }) => {
    const m = await machine();
    const lines = ["acme/widgets", "y", "12345", m.github.app.keyFile, TOKEN.slice(0, 60), ""];
    const { out } = await m.run("setup", { lines });
    expect(flat(out)).toContain("The token looks cut off");
    expect(m.read(join(m.configDir, "claude-token"))).toBeUndefined();
  });

  test("keeps the good key when wrong ones are given, and every old copy", async ({ expect }) => {
    const m = await machine();
    m.configure();
    const keyFile = join(m.configDir, "github-app.pem");
    const wrong = join(m.root, "wrong.pem");
    writeFileSync(wrong, otherKey());
    const lines = ["", "", wrong, "y", "", wrong, "y"];
    await m.run("setup", { lines });
    expect(readFileSync(keyFile, "utf8")).toBe(m.key());
    expect(m.read(`${keyFile}.old`)).toBeUndefined();

    // Two good replacements of a file: each old one stays.
    writeFileSync(join(m.configDir, "claude-token"), `${TOKEN}a\n`);
    for (const suffix of ["b", "c"]) {
      await m.run("setup", { lines: ["", "", "", `${TOKEN}${suffix}`, "y"] });
    }
    const copies = readdirSync(m.configDir).filter((name) => name.startsWith("claude-token.old"));
    expect(copies.sort()).toEqual(["claude-token.old", "claude-token.old.2"]);
    expect(m.read(join(m.configDir, "claude-token.old"))).toBe(`${TOKEN}a\n`);
    const { out } = await m.run("setup", { lines: ["", "", "", TOKEN, "y"] });
    expect(flat(out)).toContain("still holds the old secret");
  });

  test("takes a key's path as a phone or a shell pastes it", async ({ expect }) => {
    const m = await machine();
    const folder = m.dir("home", "my downloads");
    copyFileSync(m.github.app.keyFile, join(folder, "app key.pem"));
    for (const path of [
      `'${folder}/app key.pem'`,
      `"${folder}/app key.pem"`,
      `${folder.replaceAll(" ", "\\ ")}/app\\ key.pem`,
      "'~/my downloads/app key.pem'",
    ]) {
      const { out } = await m.run("setup", { lines: ["acme/widgets", "y", "12345", path] });
      expect(flat(out), path).not.toContain("That is no private key");
    }
  });

  test("offers to restart the service after changed settings", async ({ expect }) => {
    const m = await machine();
    m.configure();
    await m.run("setup", { lines: [...enter(14), "y", "y", "y", "n"] });
    m.flag("systemctl", "");
    // Nothing changed: nothing to ask.
    const same = await m.run("setup", { lines: enter(16) });
    expect(flat(same.out)).not.toContain("Restart it now?");
    const { out } = await m.run("setup", { lines: newModel("other", "y", "y", "n") });
    expect(flat(out)).toContain("The service runs. Restart it now?");
    expect(m.calls()).toContain("restart maromflow.service");
  });

  test("says that a Router run by hand needs a restart", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.flag("no-systemd");
    const { createServer } = await import("node:net");
    const { createHash } = await import("node:crypto");
    // The lock of a running Router of this config folder.
    const name = createHash("sha256").update(m.configDir).digest("hex");
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((done) => server.listen(`\0maromflow-router-${name}`, done));
    const { out } = await m.run("setup", { lines: newModel("other", "y", "n") });
    server.close();
    expect(flat(out)).toContain("A Router runs by hand. Restart it");
  });

  test("shows nothing that a terminal acts on", async ({ expect }) => {
    const label = "go\u001b[2J\u0007\u202e";
    const m = await machine({ repoConfig: { baseBranch: "main", entryLabel: label } });
    m.configure();
    const { out } = await m.run("setup", { lines: [...enter(15), "n", "n"] });
    expect(flat(out)).toContain("no label");
    for (const code of [27, 7, 0x202e]) expect(out).not.toContain(String.fromCodePoint(code));
  });

  test("tells how the owner of another's repository installs the App", async ({ expect }) => {
    const m = await machine();
    m.github.account.installed = "no";
    const lines = ["acme/widgets", "n", "12345", m.github.app.keyFile, "q"];
    const { out } = await m.run("setup", { lines });
    expect(flat(out)).toContain("Only acme can install it. Send them this:");
    expect(out).toContain(`${m.github.url}/apps/test-maromflow/installations/new`);
    expect(flat(out)).toContain("Only select repositories");
  });

  // A second paste that comes late is read hidden, and what is left after it is dropped.
  const hasScript = spawnSync("script", ["--version"]).status === 0;
  test.skipIf(!hasScript)("echoes no part of a token pasted late", async ({ expect }) => {
    const m = await machine();
    m.configure();
    const drive = new URL("drive.ts", import.meta.url).pathname;
    const command = [process.execPath, drive, "setup", JSON.stringify(m.places)]
      .map(quote)
      .join(" ");
    const child = spawn("script", ["-qec", command, "/dev/null"], { env: m.env(), cwd: m.root });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const asked = async (what: string) => {
      for (let tries = 0; !flat(out).includes(what); tries++) {
        if (tries > 1000) throw new Error(`not asked: ${what}\n${out}`);
        await pause(20);
      }
      await pause(100);
    };
    await asked("Target repository");
    child.stdin.write("\r");
    await asked("App ID:");
    child.stdin.write("\r");
    await asked("paste the key.");
    child.stdin.write("\r");
    await asked("claude setup-token");
    child.stdin.write(`${TOKEN.slice(0, 60)}\r`);
    await pause(600);
    child.stdin.write(`${TOKEN.slice(60)}zz\r`);
    await asked("Replace ");
    child.stdin.write("\x03");
    await new Promise((resolve) => child.on("close", resolve));
    expect(out).not.toContain(TOKEN.slice(60, 90));
  });
});

describe.concurrent("doctor", () => {
  const failed = (out: string) => out.split("\n").filter((line) => line.startsWith("FAIL"));

  test("takes a remote that is no URL for no match, and goes on", async ({ expect }) => {
    const m = await machine();
    m.configure();
    hostGit(m.checkout, "remote", "add", "odd", "http://[broken");
    const { code, out } = await m.run("doctor");
    expect(flat(out)).toContain("The checkout is a clone of the repository.");
    expect(code).toBe(0);
  });

  test("names a check that cannot be made, and makes all others", async ({ expect }) => {
    const m = await machine();
    m.configure();
    chmodSync(join(m.configDir, "claude-token"), 0o000);
    const { out } = await m.run("doctor");
    expect(flat(out)).toContain("? Claude token: could not be checked");
    expect(flat(out)).toContain("App permissions are right.");
  });

  test("only warns of a token of an unknown form", async ({ expect }) => {
    const m = await machine();
    m.configure();
    writeFileSync(join(m.configDir, "claude-token"), `sk-new-${"x".repeat(120)}`);
    const { code, out } = await m.run("doctor");
    expect(flat(out)).toContain("warn");
    expect(flat(out)).toContain("has a form that maromflow does not know");
    expect(code).toBe(0);
  });

  test("finds an owner that is not a person", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.github.account.owner.type = "Organization";
    const { out } = await m.run("doctor");
    expect(flat(out)).toContain("owner of the Policy is acme, which is not a person's account");
    expect(failed(out)).toHaveLength(1);
  });

  test("only warns of the old remote of a renamed repository", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.github.account.formerNames.push("acme/old-name");
    hostGit(m.checkout, "remote", "set-url", "origin", `${m.github.url}/acme/old-name.git`);
    const { code, out } = await m.run("doctor");
    expect(flat(out)).toContain("warn The checkout's remote has the repository's old name.");
    expect(out).toContain(
      `git -C ${m.checkout} remote set-url origin ${m.github.url}/acme/widgets.git`,
    );
    expect(code).toBe(0);
  });

  test("only warns of a missing risk label", async ({ expect }) => {
    const config = { ...CONFIG, risk: { label: "risky one", paths: ["db/**"] } };
    const m = await machine({ repoConfig: config });
    m.configure();
    const { code, out } = await m.run("doctor");
    expect(flat(out)).toContain('warn The repository has no risk label "risky one".');
    expect(code).toBe(0);
  });

  test("names the labels page beside the command, also for a label with a dash", async ({
    expect,
  }) => {
    const m = await machine({ repoConfig: { baseBranch: "main", entryLabel: "-go" } });
    m.configure();
    const { out } = await m.run("doctor");
    expect(out).toContain(`${m.github.url}/acme/widgets/labels\n`);
    expect(out).toContain("gh label create -R acme/widgets -- -go\n");
  });

  test("asks to select the repository where the App is installed already", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.github.account.installed = "not-selected";
    m.github.account.appOwner = { login: "somebody", type: "User" };
    const { out } = await m.run("doctor");
    expect(flat(out)).toContain("Select the repository");
    expect(out).not.toContain("private App");
  });

  test("names chown for a file of another user", async ({ expect }) => {
    const m = await machine();
    m.configure({ app: { id: 12345, installationId: 67890, keyFile: "/etc/hostname" } });
    const { out } = await m.run("doctor");
    expect(out).toContain('sudo chown "$USER" /etc/hostname');
  });

  test("warns of a private repository of a free plan", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.github.account.freePrivate = true;
    const { code, out } = await m.run("doctor");
    expect(flat(out)).toContain("draft pull requests");
    expect(code).toBe(0);
  });
});

test("the service is started again without a limit", ({ expect }) => {
  const unit = unitFile({ node: "/usr/bin/node", cli: "/a/cli.ts", path: ["/usr/bin"] });
  expect(unit).toContain("StartLimitIntervalSec=0\n");
  expect(unit).toContain("RestartSec=30\n");
  expect(unit).not.toContain("StartLimitBurst");
});

test("status of no Router says what to run", async ({ expect }) => {
  const m = await machine();
  m.configure();
  const cli = new URL("../../src/cli.ts", import.meta.url).pathname;
  const run = spawnSync(process.execPath, [cli, "status", "--config-dir", m.configDir], {
    env: m.env(),
    encoding: "utf8",
  });
  expect(flat(run.stdout)).toContain("If it should run: maromflow doctor");
});
