// A Router that waits on a check takes up what is repaired: the Policy, the key, the files.
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, test } from "vitest";
import { TOKEN } from "../doctor/world.ts";
import { hostGit } from "../fake-github/server.ts";
import { checked, MINUTES, removeWorlds, token } from "./checked.ts";
import { until, type World } from "./world.ts";

afterAll(removeWorlds);

const policy = (w: World, change: (policy: Record<string, object>) => void) => {
  const path = join(w.configDir, "policy.json");
  const read = JSON.parse(readFileSync(path, "utf8"));
  change(read);
  writeFileSync(path, JSON.stringify(read));
};

const otherKey = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs1",
    format: "pem",
  }) as string;

/** Each way to break a Router's start, with its repair. */
const broken: [string, (w: World) => () => void][] = [
  [
    "a wrong installation ID",
    (w) => {
      const file = join(w.configDir, "policy.json");
      const right = readFileSync(file, "utf8");
      policy(w, (p) => Object.assign(p.app as object, { installationId: 1 }));
      return () => writeFileSync(file, right);
    },
  ],
  [
    "a key of another App",
    (w) => {
      const file = join(w.configDir, "github-app.pem");
      const right = readFileSync(file, "utf8");
      writeFileSync(file, otherKey());
      return () => writeFileSync(file, right);
    },
  ],
  [
    "a file that is no key",
    (w) => {
      const file = join(w.configDir, "github-app.pem");
      const right = readFileSync(file, "utf8");
      writeFileSync(file, "no key");
      return () => writeFileSync(file, right);
    },
  ],
  [
    "a token file that others can read",
    (w) => {
      const file = join(w.configDir, "claude-token");
      chmodSync(file, 0o644);
      return () => chmodSync(file, 0o600);
    },
  ],
  [
    "no token file",
    (w) => {
      rmSync(join(w.configDir, "claude-token"));
      return () => writeFileSync(join(w.configDir, "claude-token"), TOKEN, { mode: 0o600 });
    },
  ],
  // Its check throws, which once kept the whole poll from its work.
  [
    "a token file that cannot be read",
    (w) => {
      const file = join(w.configDir, "claude-token");
      chmodSync(file, 0o000);
      return () => chmodSync(file, 0o600);
    },
  ],
  [
    "no checkout",
    (w) => {
      renameSync(w.checkout, `${w.checkout}-away`);
      return () => renameSync(`${w.checkout}-away`, w.checkout);
    },
  ],
];

describe.concurrent("a Router that waits", () => {
  test.for(broken)("goes on once %s is repaired", async ([, breaks], { expect }) => {
    const w = await checked();
    token(w, TOKEN);
    const repair = breaks(w);
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(w.started()).toBe(0);
    expect((await w.cli("status")).out).toContain("No Stage starts while this is so:");

    repair();
    await router.tick(2 * MINUTES);
    await until(() => w.github.pulls.length === 1);
    expect(router.log()).toContain("the checks pass; going on");
    await router.stop();
  });

  test("keeps a Worker it watches when it takes up a changed Policy", async ({ expect }) => {
    const w = await checked();
    token(w, TOKEN);
    const go = join(w.root, "go");
    w.script(`until [ -f '${go}' ]; do sleep 0.05; done
echo work > work.txt; git add -A; git commit -qm work
echo '{"status":"done","summary":"Did it."}' > "$RESULT"`);
    w.ticket(1);
    const first = w.start();
    await until(() => w.started() === 1);
    first.kill("SIGKILL");
    await first.exited;

    token(w, "sk-ant-oat01-short");
    const router = w.start();
    await router.poll(0);
    await until(() => router.log().includes("which an earlier run started"));
    policy(w, (p) => Object.assign(p, { limits: { attempts: 2 } }));
    token(w, TOKEN);
    await router.poll(2 * MINUTES);
    await until(() => router.log().includes("the checks pass; going on"));
    writeFileSync(go, "");
    await until(() => w.github.pulls.length === 1);
    // The Policy was read anew, and its Build was not run again.
    expect(router.log().split("watching acme/widgets")).toHaveLength(3);
    expect(w.reports(1).filter((report) => report.includes("Did it."))).toHaveLength(1);
    await router.stop();
  });

  // Such a URL once threw at every poll, and no Job ever started.
  test("starts Jobs with a remote that is no URL", async ({ expect }) => {
    const w = await checked();
    token(w, TOKEN);
    hostGit(w.checkout, "remote", "add", "odd", "http://[broken");
    w.ticket(1);
    const router = w.start();
    await until(() => w.github.pulls.length === 1);
    expect(router.log()).not.toContain("no Stage starts");
    await router.stop();
  });

  test("logs an error that the checks do not explain", async ({ expect }) => {
    const w = await checked();
    token(w, "sk-ant-oat01-short");
    w.github.settings.outage = { status: 500, matches: (r) => r.endsWith("/issues") };
    const router = w.start();
    await router.idle();
    expect(router.log()).toContain("answered 500");
    await router.stop();
  });
});

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

function run(configDir: string, path = process.env.PATH ?? "") {
  const child = spawn(process.execPath, [cli, "run", "--config-dir", configDir], {
    env: { ...process.env, PATH: path },
  });
  let out = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    out += chunk;
  });
  return new Promise<{ code: number | null; out: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, out })),
  );
}

describe.concurrent("the exit code of maromflow run", () => {
  test("is 2 for a Policy that is invalid", async ({ expect }) => {
    const w = await checked();
    writeFileSync(join(w.configDir, "policy.json"), "{}");
    expect((await run(w.configDir)).code).toBe(2);
  });

  test("is 2 for a second Router", async ({ expect }) => {
    const w = await checked();
    token(w, TOKEN);
    const router = w.start();
    await router.idle();
    const { code, out } = await run(w.configDir);
    expect(out).toContain("another Router is running");
    expect(code).toBe(2);
    await router.stop();
  });

  // Without `git` the start fails before anything is asked of GitHub.
  test("is 1 for a crash, so that the service starts it again", async ({ expect }) => {
    const w = await checked();
    const { code, out } = await run(w.configDir, "/nonexistent");
    expect(out).toContain("git");
    expect(code).toBe(1);
  });
});
