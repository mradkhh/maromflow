// `maromflow setup` as a command, with the answers typed into it.
import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { execWords, unitFile } from "../../src/setup/service.ts";
import { quote } from "../../src/worker/quote.ts";
import { flat, type Machine, machine, removeWorlds, TOKEN } from "./world.ts";

afterAll(removeWorlds);

/** The answers of a first run: a repository of one's own, with the key given by its path. */
const firstRun = (m: Machine, key: string[] = [m.github.app.keyFile]) => [
  "acme/widgets",
  "y", // acme is my own account
  "12345",
  ...key,
  TOKEN,
  m.checkout,
  "", // owner login
  "model-one",
  "medium",
  "model-two", // Review
  "",
  "", // Fix: as Build
  "",
  "", // Split: as Build
  "",
  "y", // install the service
  "y", // at login
  "y", // now
  "n", // no real Claude run
];

const everything = (m: Machine) =>
  Object.fromEntries(
    [...readdirSync(m.configDir).map((name) => join(m.configDir, name)), m.unit].map((path) => [
      path,
      `${statSync(path).mtimeMs} ${m.read(path)}`,
    ]),
  );

const noSecret = (m: Machine, out: string) => {
  expect(out).not.toContain(TOKEN);
  expect(out).not.toContain(m.key().split("\n")[1]);
};

const mode = (path: string) => statSync(path).mode & 0o777;

describe.concurrent("setup", () => {
  test("sets all up from nothing, and changes nothing when run again with Enter", async ({
    expect,
  }) => {
    const m = await machine();
    const first = await m.run("setup", { lines: firstRun(m) });
    expect(first.code, first.out).toBe(0);
    noSecret(m, first.out);
    const text = flat(first.out);
    expect(first.out).toContain(
      `${m.github.url}/settings/apps/new?name=maromflow-acme&url=https%3A%2F%2Fgithub.com%2F`,
    );
    expect(first.out).toContain("&webhook_active=false&contents=write&pull_requests=write");
    expect(text).toContain("The App is installed on the repository.");
    expect(text).toContain("No problem found.");
    const policy = JSON.parse(m.read(join(m.configDir, "policy.json")) as string);
    expect(policy).toEqual({
      repository: "acme/widgets",
      app: { id: 12345, installationId: 67890 },
      tokenFile: "claude-token",
      checkout: m.checkout,
      owner: "acme",
      stages: {
        build: { model: "model-one", effort: "medium" },
        review: { model: "model-two", effort: "medium" },
      },
    });
    for (const name of ["claude-token", "github-app.pem", "policy.json"]) {
      expect(mode(join(m.configDir, name))).toBe(0o600);
    }
    expect(m.read(join(m.configDir, "claude-token"))).toBe(`${TOKEN}\n`);
    expect(m.read(join(m.configDir, "setup.json"))).toBeUndefined();
    const words = execWords(m.read(m.unit) as string);
    expect(words).toEqual([process.execPath, expect.stringMatching(/src\/cli\.ts$/), "run"]);
    expect(m.read(m.unit)).toContain(`${m.bin}:`);
    expect(m.calls()).toContain("daemon-reload");
    expect(m.calls()).toContain("enable maromflow.service");
    expect(m.calls()).toContain("start maromflow.service");
    expect(m.github.writes).toEqual([]);

    const before = everything(m);
    // Enter at each question, and no yes to anything that was not asked.
    const again = await m.run("setup", { lines: Array(17).fill("") });
    expect(again.code, again.out).toBe(0);
    noSecret(m, again.out);
    expect(flat(again.out)).toContain("[model-two]");
    expect(again.out).not.toContain("Replace ");
    expect(everything(m)).toEqual(before);
  });

  test("goes on where it was stopped, and takes a pasted key", async ({ expect }) => {
    const m = await machine();
    const answers = firstRun(m, m.key().trimEnd().split("\n"));
    const stopAt = answers.indexOf("model-one");
    const stopped = await m.run("setup", { lines: answers.slice(0, stopAt) });
    expect(stopped.code).toBe(130);
    expect(flat(stopped.out)).toContain("Stopped. Run setup again: it goes on.");
    noSecret(m, stopped.out);
    expect(m.read(join(m.configDir, "policy.json"))).toBeUndefined();
    expect(m.read(join(m.configDir, "github-app.pem"))).toBe(m.key());
    const draft = m.read(join(m.configDir, "setup.json")) as string;
    expect(draft).toContain("acme/widgets");
    expect(draft).not.toContain(TOKEN);

    // Enter keeps repository, App ID, key, token, checkout and login.
    const rest = ["", "", "", "", "", "", ...answers.slice(stopAt)];
    const done = await m.run("setup", { lines: rest });
    expect(done.code, done.out).toBe(0);
    noSecret(m, done.out);
    expect(flat(done.out)).toContain("Going on where the last run stopped.");
    expect(flat(done.out)).toContain("No problem found.");
  });

  test("sends an organization to its own page", async ({ expect }) => {
    const m = await machine();
    m.github.account.owner.type = "Organization";
    const { out } = await m.run("setup", { lines: ["acme/widgets"] });
    expect(out).toContain(
      `${m.github.url}/organizations/acme/settings/apps/new?name=maromflow-acme`,
    );
    expect(out).not.toContain("your own GitHub account");
  });

  test("says that another person must create the App", async ({ expect }) => {
    const m = await machine();
    m.github.account.installed = "no";
    m.github.account.owner = { login: "somebody", type: "User" };
    const lines = ["acme/widgets", "n", "12345", m.github.app.keyFile, "q"];
    const { code, out } = await m.run("setup", { lines });
    expect(flat(out)).toContain("acme must create the App");
    expect(flat(out)).toContain("by a private way");
    expect(flat(out)).toContain("The App belongs to somebody, the repository to acme.");
    expect(code).toBe(1);
    expect(m.read(join(m.configDir, "setup.json"))).toContain("12345");
  });

  test("never writes over a broken Policy without a yes, and keeps the old one", async ({
    expect,
  }) => {
    const m = await machine();
    m.configure();
    const policy = join(m.configDir, "policy.json");
    writeFileSync(policy, "{ broken");
    const no = await m.run("setup", { lines: ["n"] });
    expect(flat(no.out)).toContain("The Policy cannot be read as JSON");
    expect(no.code).toBe(1);
    expect(m.read(policy)).toBe("{ broken");

    const yes = await m.run("setup", {
      lines: [
        "y", // a new one
        "acme/widgets",
        "y",
        "12345",
        "",
        "",
        m.checkout,
        "",
        "model-one",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "y", // replace the Policy
        "n", // no service
        "n",
      ],
    });
    expect(yes.code, yes.out).toBe(0);
    expect(m.read(`${policy}.old`)).toBe("{ broken");
    expect(mode(`${policy}.old`)).toBe(0o600);
    expect(JSON.parse(m.read(policy) as string).stages).toEqual({ build: { model: "model-one" } });
  });

  test("keeps what it does not ask about", async ({ expect }) => {
    const m = await machine();
    const more = {
      limits: { attempts: 5 },
      overrides: { big: { model: "x" } },
      stages: { build: { model: "a" }, fix: { model: "f", effort: "low" } },
    };
    m.configure(more);
    const lines = ["", "", "", "", "", "", "b", "", "", "", "", "", "", "", "y", "n", "n"];
    const { code, out } = await m.run("setup", { lines });
    expect(code, out).toBe(0);
    const policy = JSON.parse(m.read(join(m.configDir, "policy.json")) as string);
    expect(policy).toMatchObject({ ...more, stages: { ...more.stages, build: { model: "b" } } });
    expect(policy.stages.review).toBeUndefined();
    expect(m.read(join(m.configDir, "policy.json.old"))).toContain('"model":"a"');
  });

  test("writes a sample Repo config that fits the checkout, and shows the gh command", async ({
    expect,
  }) => {
    const m = await machine({ repoConfig: null });
    m.github.repoLabels.clear();
    m.configure();
    writeFileSync(join(m.checkout, "pnpm-lock.yaml"), "");
    const scripts = {
      lint: "l",
      test: 'echo "Error: no test specified" && exit 1',
      typecheck: "t",
    };
    writeFileSync(join(m.checkout, "package.json"), JSON.stringify({ scripts }));
    const lines = ["", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "y", "n", "n"];
    const { code, out } = await m.run("setup", { lines });
    expect(code, out).toBe(0);
    expect(JSON.parse(m.read(join(m.checkout, ".maromflow.json")) as string)).toEqual({
      baseBranch: "main",
      entryLabel: "maromflow",
      allowedHosts: ["registry.npmjs.org"],
      install: 'pnpm install --frozen-lockfile --store-dir "$HOME/pnpm-store"',
      verify: "pnpm run lint && pnpm run typecheck",
    });
    expect(flat(out)).toContain("it counts only once it is on the base branch (main)");
    expect(out).toContain("gh label create maromflow -R acme/widgets");
    expect(m.github.writes).toEqual([]);
  });

  test("offers the orca command, and installs no service unasked", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.orcaFlag("no-repo");
    const lines = ["", "", "", "", "", "y", "", "", "", "", "", "", "", "", "", "", ""];
    const { code, out } = await m.run("setup", { lines });
    expect(code, out).toBe(0);
    expect(out).toContain(`orca repo add --path ${m.checkout}`);
    expect(flat(out)).toContain("Added.");
    expect(m.read(m.unit)).toBeUndefined();
    expect(flat(out)).toContain("Run the Router by hand with:");
    expect(m.calls()).not.toMatch(/enable |start /);
  });

  test("says how to run by hand without systemd", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.flag("no-systemd");
    const { code, out } = await m.run("setup", { lines: Array(15).fill("") });
    expect(code, out).toBe(0);
    expect(flat(out)).toContain("There is no systemd here, so no service.");
    expect(m.read(m.unit)).toBeUndefined();
  });

  const hasScript = spawnSync("script", ["--version"]).status === 0;

  // In a terminal: what is typed into a hidden question is not echoed, and neither is a paste.
  test.skipIf(!hasScript)("shows nothing of a secret in a terminal", async ({ expect }) => {
    const m = await machine();
    const drive = new URL("drive.ts", import.meta.url).pathname;
    const command = [process.execPath, drive, "setup", JSON.stringify(m.places)]
      .map(quote)
      .join(" ");
    const { spawn } = await import("node:child_process");
    const child = spawn("script", ["-qec", command, "/dev/null"], { env: m.env(), cwd: m.root });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    const asked = async (what: string) => {
      for (let tries = 0; !flat(out).includes(what); tries++) {
        if (tries > 1000) throw new Error(`not asked: ${what}\n${out}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    };
    const type = (text: string) => child.stdin.write(text);
    await asked("Target repository");
    type("acme/widgets\r");
    await asked("your own GitHub account?");
    type("y\r");
    await asked("App ID:");
    type("12345\r");
    await asked("paste the key.");
    // A paste arrives as one piece.
    type(m.key().replaceAll("\n", "\r"));
    await asked("claude setup-token");
    // As a narrow screen may cut a token.
    type(`${TOKEN.slice(0, 60)}\r${TOKEN.slice(60)}\r`);
    await asked("Folder of your local checkout");
    // Ctrl-C.
    type("\x03");
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(code).toBe(130);
    expect(out).not.toContain(TOKEN.slice(0, 20));
    expect(out).not.toContain(TOKEN.slice(60, 90));
    expect(out).not.toContain(m.key().split("\n")[1]);
    expect(out).not.toContain("BEGIN");
    expect(m.read(join(m.configDir, "claude-token"))).toBe(`${TOKEN}\n`);
    expect(m.read(join(m.configDir, "github-app.pem"))).toBe(m.key());
  });
});

describe("the service file", () => {
  const verify = spawnSync("systemd-analyze", ["--version"]).status === 0;
  if (!verify) process.stderr.write("\nSKIPPED: systemd-analyze is not here to verify the unit\n");

  test.skipIf(!verify)("is one that systemd accepts, with paths of any shape", async () => {
    const m = await machine();
    const folder = m.dir('a 100% $HOME "odd" folder');
    // A program's own path may hold no quote; an argument may.
    const node = join(m.dir("a 100% $HOME program"), "node");
    writeFileSync(node, "#!/bin/sh\n");
    chmodSync(node, 0o755);
    const given = { node, cli: join(folder, "cli.ts"), configDir: join(folder, "config dir") };
    const unit = unitFile({ ...given, path: [folder, "/usr/bin"], orcaBin: join(folder, "orca") });
    expect(execWords(unit)).toEqual([node, given.cli, "run", "--config-dir", given.configDir]);
    const file = join(m.root, "maromflow.service");
    writeFileSync(file, unit);
    const run = spawnSync("systemd-analyze", ["--user", "verify", file], {
      env: { ...m.env(), XDG_RUNTIME_DIR: m.dir("runtime"), SYSTEMD_LOG_LEVEL: "warning" },
      encoding: "utf8",
    });
    const ours = run.stderr.split("\n").filter((line) => line.includes("maromflow.service"));
    expect(ours).toEqual([]);
    expect(run.status, run.stderr).toBe(0);
    rmSync(file);
  });
});
