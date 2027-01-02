// `maromflow doctor` as a command: each check is broken alone, and its fix is expected.
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { sandboxMissing } from "../worker/sandbox-here.ts";
import { CONFIG, flat, type Machine, machine, removeWorlds, TOKEN } from "./world.ts";

afterAll(removeWorlds);

/** Runs `doctor` on a machine that is right but for what `breaks` does. */
async function doctor(
  breaks: (m: Machine) => void = () => {},
  options: Parameters<Machine["run"]>[1] = {},
  made: Parameters<typeof machine>[0] = {},
) {
  const m = await machine(made);
  m.configure();
  breaks(m);
  const { code, out } = await m.run("doctor", options);
  // No secret is ever printed.
  expect(out).not.toContain(TOKEN);
  expect(out).not.toContain("PRIVATE KEY-----");
  return { m, code, out, text: flat(out) };
}

const failures = (out: string) => out.split("\n").filter((line) => line.startsWith("FAIL"));

describe.concurrent("doctor", () => {
  test("finds no problem where there is none, and changes nothing", async ({ expect }) => {
    const m = await machine();
    m.configure();
    const before = m.read(join(m.configDir, "policy.json"));
    const { code, out } = await m.run("doctor");
    expect(out).toContain("No problem found.");
    expect(failures(out)).toEqual([]);
    expect(code).toBe(0);
    // The service is only warned about.
    expect(flat(out)).toContain("warn The service is not installed.");
    expect(m.read(join(m.configDir, "policy.json"))).toBe(before);
    expect(m.github.writes).toEqual([]);
    expect(m.calls()).not.toMatch(/enable |start |daemon-reload/);
    for (const line of out.split("\n")) {
      // A command or a link is printed whole; all else fits a phone.
      if (!/^ {5}\S*(gh|systemctl|maromflow|http)/.test(line)) {
        expect(line.length).toBeLessThanOrEqual(40);
      }
    }
  });

  const broken: [string, (m: Machine) => void, string, Parameters<Machine["run"]>[1]?][] = [
    ["an old Node", () => {}, "Install Node 24 or newer.", { more: { nodeVersion: "22.1.0" } }],
    [
      "another system",
      () => {},
      "Run maromflow on a Linux machine.",
      { more: { platform: "darwin" } },
    ],
    [
      "an old git",
      (m) => {
        const real = "/usr/bin/git";
        m.script(
          "git",
          `[ "$1" = --version ] && echo "git version 2.30.1" && exit 0\nexec ${real} "$@"`,
        );
      },
      "Install git 2.41 or newer.",
    ],
    [
      "no bubblewrap",
      (m) => rmSync(join(m.bin, "bwrap")),
      "Install bubblewrap with your package manager",
    ],
    [
      "a sandbox that cannot start",
      (m) => m.flag("no-sandbox"),
      "It needs bubblewrap 0.8 or later and user namespaces",
    ],
    [
      "an old Claude Code",
      (m) => m.flag("claude-version", "2.0.1"),
      "Update it to 2.1.78 or newer: claude update",
    ],
    [
      "no Claude Code",
      () => {},
      "Install Claude Code, with `claude` on PATH.",
      { more: { claudeBin: "no-such-claude" } },
    ],
    [
      "no Orca",
      () => {},
      "Install Orca and turn its CLI on",
      { more: { orcaBin: "no-such-orca" } },
    ],
    ["a closed Orca", (m) => m.orcaFlag("closed"), "Open Orca: orca open"],
    [
      "a checkout that Orca does not have",
      (m) => m.orcaFlag("no-repo"),
      "Add it: orca repo add --path ",
    ],
    [
      "a Policy with an unknown field",
      (m) => m.configure({ modle: 1 }),
      '"modle" is not a known field Put that field of the Policy right',
    ],
    ["no checkout", (m) => m.configure({ checkout: join(m.root, "none") }), "Clone it: git clone "],
    [
      "a clone of another repository",
      (m) => m.configure({ repository: "acme/other" }),
      "Set checkout of the Policy to a clone of it",
    ],
    [
      "no key",
      (m) => rmSync(join(m.configDir, "github-app.pem")),
      "Put the App's private key there",
    ],
    [
      "a key that others can read",
      (m) => chmodSync(join(m.configDir, "github-app.pem"), 0o644),
      "chmod 600 ",
    ],
    [
      "a file that is no key",
      (m) => writeFileSync(join(m.configDir, "github-app.pem"), "no key"),
      "Make a new private key on the App's page",
    ],
    [
      "a key of another App",
      (m) => {
        const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
        writeFileSync(
          join(m.configDir, "github-app.pem"),
          privateKey.export({ type: "pkcs1", format: "pem" }),
        );
      },
      "Set app.id of the Policy to the ID on the App's page",
    ],
    [
      "an App that is installed nowhere",
      (m) => {
        m.github.account.installed = "no";
      },
      "Install it (and check the repository's name): ",
    ],
    [
      "a repository that is not in the installation",
      (m) => {
        m.github.account.installed = "not-selected";
      },
      "Add the repository to the installation",
    ],
    [
      "an App of another account",
      (m) => {
        m.github.account.installed = "no";
        m.github.account.owner = { login: "somebody", type: "User" };
      },
      "The App belongs to somebody, the repository to acme. A private App can be installed only on",
    ],
    [
      "a wrong installation ID",
      (m) => m.configure({ app: { id: 12345, installationId: 1 } }),
      "Set it to 67890",
    ],
    [
      "an App without a permission",
      (m) => {
        delete m.github.account.permissions.statuses;
      },
      "The App lacks permissions: statuses (read).",
    ],
    [
      "permissions that were not accepted",
      (m) => {
        const { statuses, ...granted } = m.github.account.permissions;
        m.github.account.granted = granted;
      },
      "Accept the App's new permissions: ",
    ],
    ["no token", (m) => rmSync(join(m.configDir, "claude-token")), "Run `claude setup-token`"],
    [
      "a token that others can read",
      (m) => chmodSync(join(m.configDir, "claude-token"), 0o640),
      "chmod 600 ",
    ],
    [
      "a token of another form",
      (m) => writeFileSync(join(m.configDir, "claude-token"), "sk-ant-api03-nothing"),
      "does not hold a token of the form of `claude setup-token`",
    ],
    [
      "a label that is not there",
      (m) => m.github.repoLabels.clear(),
      "Create it: gh label create go -R acme/widgets",
    ],
    [
      "a Repo config with an unknown field",
      (m) => m.onGitHub({ ".maromflow.json": '{"baseBranch":"main","entryLabel":"go","x":1}' }),
      "Commit a right .maromflow.json to the base branch",
    ],
    [
      "a risk label that is not there",
      (m) =>
        m.onGitHub({
          ".maromflow.json": JSON.stringify({
            ...CONFIG,
            risk: { label: "risky one", paths: ["db/**"] },
          }),
        }),
      "gh label create 'risky one' -R acme/widgets",
    ],
  ];

  test.for(broken)("names the fix of %s", async ([, breaks, fix, options], { expect }) => {
    const m = await machine();
    m.configure();
    breaks(m);
    const { code, out } = await m.run("doctor", options);
    expect(flat(out)).toContain(fix);
    expect(failures(out)).toHaveLength(1);
    expect(out).not.toContain(TOKEN);
    expect(code).toBe(1);
  });

  test("says what depends on a Policy that is not there", async ({ expect }) => {
    const m = await machine();
    const { code, out } = await m.run("doctor");
    expect(flat(out)).toContain("There is no Policy");
    expect(flat(out)).toContain("Make one: maromflow setup");
    expect(flat(out)).toContain("Claude token: not checked, as it needs the Policy.");
    expect(failures(out)).toHaveLength(1);
    expect(code).toBe(1);
  });

  test("says that GitHub could not be asked, never that something is wrong", async ({ expect }) => {
    const m = await machine();
    m.configure();
    const { code, out } = await m.run("doctor", { more: { apiUrl: "http://127.0.0.1:1" } });
    expect(flat(out)).toContain("? App ID and key: GitHub could not be asked");
    expect(flat(out)).toContain("No problem found. Not checked:");
    expect(failures(out)).toEqual([]);
    expect(code).toBe(1);
  });

  test("says the same of a GitHub that answers with an error", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.github.settings.outage = { status: 502, matches: () => true };
    const { out } = await m.run("doctor");
    expect(flat(out)).toContain("GitHub could not be asked");
    expect(failures(out)).toEqual([]);
  });

  test("only warns of permissions that are not needed", async ({ expect }) => {
    const { code, text } = await doctor((m) => {
      m.github.account.permissions.workflows = "write";
    });
    expect(text).toContain("warn The App has more permissions than needed: workflows.");
    expect(code).toBe(0);
  });

  test("only warns of an old token, a silent local server and a spec label", async ({ expect }) => {
    const { code, text } = await doctor((m) => {
      const old = new Date(Date.now() - 340 * 24 * 60 * 60_000);
      utimesSync(join(m.configDir, "claude-token"), old, old);
      m.configure({ claudeLocal: { url: "http://127.0.0.1:1" } });
      utimesSync(join(m.configDir, "claude-token"), old, old);
      m.onGitHub({ ".maromflow.json": JSON.stringify({ ...CONFIG, specLabel: "split-me" }) });
    });
    expect(text).toContain("warn The Claude token file is over 11 months old");
    expect(text).toContain("warn Nothing answers at http://127.0.0.1:1.");
    expect(text).toContain('warn The repository has no spec label "split-me".');
    expect(code).toBe(0);
  });

  test("warns of each thing that is wrong with the service", async ({ expect }) => {
    const m = await machine();
    m.configure();
    m.dir("home", ".config", "systemd", "user");
    writeFileSync(m.unit, '[Service]\nExecStart="/gone/node" "/gone/cli.ts" "run"\n');
    const first = flat((await m.run("doctor")).out);
    expect(first).toContain("The service names a program that is gone.");
    expect(first).toContain("systemctl --user enable maromflow.service");
    expect(first).toContain("systemctl --user start maromflow.service");
    m.flag("no-systemd");
    const { code, out } = await m.run("doctor");
    expect(flat(out)).toContain("There is no systemd: run the Router by hand.");
    expect(code).toBe(0);
  });

  test("tries a Claude run only with --worker", async ({ expect }) => {
    const m = await machine();
    m.configure();
    expect((await m.run("doctor")).out).not.toContain("Claude run");
    const good = await m.run("doctor", { args: ["--worker"] });
    expect(flat(good.out)).toContain("ok A Claude run in the sandbox worked.");
    expect(good.code).toBe(0);
    m.flag("claude-fails", `API Error: 401 invalid bearer token ${TOKEN}\n`);
    const bad = await m.run("doctor", { args: ["--worker"] });
    expect(flat(bad.out)).toContain("FAIL The Claude run failed: API Error: 401");
    expect(flat(bad.out)).toContain("run `claude setup-token`");
    expect(bad.out).not.toContain(TOKEN);
    expect(bad.code).toBe(1);
  });

  test.skipIf(sandboxMissing)("starts the real sandbox", async ({ expect }) => {
    const m = await machine();
    m.configure();
    const more = { toolDirs: ["/usr/local/bin", "/usr/bin", "/bin"], scriptLauncher: undefined };
    const { out } = await m.run("doctor", {
      more: {
        ...more,
        scriptLauncher: new URL("../../src/worker/launch.ts", import.meta.url).pathname,
      },
    });
    expect(out).toContain("The sandbox starts.");
  });
});
