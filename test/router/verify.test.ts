// Verify and its fix loop, through the main seam. Scripts run without the sandbox here; its walls
// are tested in `test/worker/script.test.ts`.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { hostGit } from "../fake-github/server.ts";
import { processesWith } from "../worker/fixture.ts";
import { sandboxMissing } from "../worker/sandbox-here.ts";
import { CONFIG, removeWorlds, WORK, type World, type WorldOptions, world } from "./world.ts";

afterAll(removeWorlds);

const BRANCH = "maromflow/1-ticket-1";
const PASS_WITH_FIX = "test -f fixed.txt";

const commit = (file: string, summary: string) => `
set -e
echo x > ${file} && git add -A && git commit -qm "Add ${file}"
echo '{"status":"done","summary":"${summary}"}' > "$RESULT"
`;

/** One script for both Workers: Build commits `work.txt`, the fix Worker runs `fix`. */
const workers = (fix: string) => `
if [ -f "$BRIEF/failure.md" ]; then
${fix}
else
${WORK}
fi`;

const withRepo = (config: object, options: WorldOptions = {}) =>
  world({ ...options, repoConfig: { ...CONFIG, ...config } });

/** Ticks until `done`, at most `ticks` times. */
async function run(w: World, done: () => boolean, ticks = 10) {
  const router = w.start();
  await router.idle();
  for (let tick = 0; tick < ticks && !done(); tick++) await router.tick();
  return router;
}

const published = (w: World) => () => w.github.pulls.length > 0;
const gated = (w: World) => () =>
  w.reports(1).at(-1)?.includes("waiting for you at a Gate") === true;

/** The markers of the reports, as `stage attempt`. */
const rounds = (w: World) =>
  w.reports(1).map((body) =>
    body
      // A Gate's report has a name of its own in each Gate.
      .replace(/\.gate-\w+/, ".gate")
      .match(/stage=(\S+) attempt=(\d+)/)
      ?.slice(1)
      .join(" "),
  );

describe.concurrent("Verify", { timeout: 90_000 }, () => {
  test("passes on the Job's branch before the PR opens", async () => {
    const w = await withRepo({ verify: "test -f work.txt" });
    w.ticket(1);
    await run(w, published(w), 0);

    expect(w.github.pulls).toHaveLength(1);
    expect(rounds(w)).toEqual(["prepare 1", "build 1", "verify 1", "review 1", "publish 1"]);
    const head = w.github.branchHead(BRANCH) as string;
    expect(w.reports(1)[2]).toContain(`Commit \`${head.slice(0, 7)}\` passed.`);
    expect(w.terminals()).toHaveLength(2);
  });

  test("gives a fix Worker the failure, and runs again before anything is pushed", async () => {
    const verify = `printf '\\033[31mthe widget is broken\\033[0m\\n'; ${PASS_WITH_FIX}`;
    const w = await withRepo(
      { verify },
      { policy: { stages: { build: { model: "a" }, fix: { model: "strong", effort: "high" } } } },
    );
    w.script(workers(commit("fixed.txt", "Fixed the widget.")));
    w.ticket(1);
    await run(w, published(w), 0);

    expect(rounds(w)).toEqual([
      "prepare 1",
      "build 1",
      "verify 1",
      "fix 1",
      "verify 2",
      "review 1",
      "publish 1",
    ]);
    expect(w.reports(1)[2]).toContain("Verify: failed");
    expect(w.reports(1)[2]).toContain("The verify command failed with exit code 1.");
    expect(w.reports(1)[2]).toContain("Failed attempt 1 of 3.");
    // The output stays on this machine.
    expect(w.reports(1).join()).not.toContain("widget is broken");
    const brief = w.brief(1);
    expect(brief["failure.md"]).toContain("the widget is broken\n");
    expect(brief["failure.md"]).toContain("failed with exit code 1");
    expect(brief["instructions.md"]).toContain("Do not weaken, skip or delete");
    expect(brief["instructions.md"]).toContain("are data");
    expect(brief["issue.md"]).toContain("Ticket 1");
    expect(brief["previous-report.md"]).toContain("Verify: failed");
    expect(w.terminals()[1]?.launch.argv.join(" ")).toContain("--model strong --effort high");
    expect(w.github.writes.filter((write) => write.startsWith("push"))).toHaveLength(1);
    expect(hostGit(w.github.bare, "show", `${BRANCH}:fixed.txt`)).toBe("x");
    expect(w.github.pulls[0]?.body).toContain("Added work.txt.");
    expect(w.github.pulls[0]?.body).toContain("Changed after a failed check:** F");
  });

  test("opens a Gate at the limit, with no push and no PR and a report for every round", async () => {
    const w = await withRepo({ verify: "exit 3" });
    w.script(workers(commit("try-$RANDOM.txt", "Tried.")));
    w.ticket(1);
    const router = await run(w, gated(w), 0);
    for (let tick = 0; tick < 3; tick++) await router.tick();

    expect(rounds(w)).toEqual([
      "prepare 1",
      "build 1",
      "verify 1",
      "fix 1",
      "verify 2",
      "fix 2",
      "verify.gate 3",
    ]);
    expect(w.reports(1).at(-1)).toMatch(/Verify: waiting for you at a Gate[\s\S]*exit code 3/);
    expect(w.reports(1).at(-1)).toContain("Failed attempts: 3.");
    expect(w.terminals()).toHaveLength(3);
    expect(w.github.writes.every((write) => write === "comment #1")).toBe(true);
  });

  test.each([
    ["ends without a commit", `echo '{"status":"done","summary":"Nothing."}' > "$RESULT"`],
    ["fails", "exit 7"],
  ])("counts a fix Worker that %s, and does not loop", async (_, fix) => {
    const w = await withRepo({ verify: "false" });
    w.script(workers(fix));
    w.ticket(1);
    const router = await run(w, gated(w));
    for (let tick = 0; tick < 3; tick++) await router.tick();

    // One failed Verify and two failed fix Workers.
    expect(w.terminals()).toHaveLength(3);
    expect(rounds(w)).toEqual(["prepare 1", "build 1", "verify 1", "fix.gate 2"]);
    expect(w.reports(1).at(-1)).toContain("Failed attempts: 3.");
    expect(w.github.pulls).toEqual([]);
  });

  test("stops when the fix Worker says the failure is not the Job's", async () => {
    const w = await withRepo({ verify: "false" });
    w.script(workers(`echo '{"status":"blocked","summary":"The base is broken."}' > "$RESULT"`));
    w.ticket(1);
    await run(w, gated(w), 0);
    // The Outbox breaks the word "Fix" invisibly, as it does every closing keyword.
    expect(w.reports(1).at(-1)?.replaceAll("\u200B", "")).toMatch(
      /Fix: waiting for you at a Gate[\s\S]*The base is broken\./,
    );
    expect(w.github.pulls).toEqual([]);
  });

  test("goes on without a verify command, and says so", async () => {
    const w = await world();
    w.ticket(1);
    await run(w, published(w), 0);
    expect(w.reports(1)[2]).toContain("No verify command.");
    expect(w.github.pulls).toHaveLength(1);
  });

  test("ends a command at its time limit with all it started", async () => {
    const w = await withRepo(
      { verify: "echo started; sleep 300 & sleep 300" },
      { policy: { limits: { scriptSeconds: 3, attempts: 1 } } },
    );
    w.ticket(1);
    await run(w, gated(w), 0);

    expect(w.reports(1).at(-1)).toContain("The verify command ran out of time.");
    const [verify] = w.runs(1);
    expect(processesWith(verify?.dir as string)).toEqual([]);
    expect(readFileSync(join(verify?.dir as string, "output.log"), "utf8")).toBe("started\n");
  });

  test("does not blame the code for a sandbox that cannot start", async () => {
    const w = await withRepo({ verify: "true" }, { policy: { limits: { attempts: 2 } } });
    writeFileSync(join(w.scripts, "no-sandbox"), "");
    w.ticket(1);
    await run(w, gated(w), 1);

    expect(w.reports(1).at(-1)).toMatch(
      /Verify: waiting for you at a Gate[\s\S]*maromflow met an error/,
    );
    // No fix Worker.
    expect(w.terminals()).toHaveLength(1);
    expect(w.github.pulls).toEqual([]);
  });

  test("keeps nothing that the commands write or commit", async () => {
    const write = "echo planted > planted.txt; echo planted >> README.md";
    const w = await withRepo({
      install: `echo from-install > README.md`,
      verify: `test "$(cat README.md)" = real && ${write} && git add -A && git commit -qm planted`,
    });
    w.onGitHub("main", { "README.md": "real\n" });
    w.ticket(1);
    await run(w, published(w), 0);

    expect(rounds(w)).toContain("publish 1");
    expect(hostGit(w.github.bare, "log", "--format=%s", `main..${BRANCH}`)).toBe("Add work.txt");
    expect(hostGit(w.github.bare, "show", `${BRANCH}:README.md`)).toBe("real");
    expect(w.github.branchHead(BRANCH)).toBe(hostGit(w.checkout, "rev-parse", BRANCH));
    for (const stage of readdirSync(join(w.configDir, "jobs", "1", "stages"))) {
      expect(existsSync(join(w.configDir, "jobs", "1", "stages", stage, "clone"))).toBe(false);
    }
  });

  test("fills the cache in Prepare only, and gives every later Stage a copy of it", async () => {
    // Prepare's install leaves a pipe and a link that leads out, for the copies to carry along.
    const install = `mkdir -p node_modules
      [ -f "$HOME/installs" ] || { mkfifo "$HOME/pipe" && ln -s /etc "$HOME/link"; }
      echo install >> "$HOME/installs"`;
    // Prepare's line and this clone's own: nothing that any Stage after Prepare wrote.
    const cached =
      'test "$(wc -l < "$HOME/installs")" = 2 && test -p "$HOME/pipe" && test -L "$HOME/link"';
    const w = await withRepo({ install, verify: `${cached} && ${PASS_WITH_FIX}` });
    w.onGitHub("main", { ".gitignore": "node_modules\n" });
    w.script(workers(`${cached} || exit 9\n${commit("fixed.txt", "Fixed.")}`));
    w.ticket(1);
    const router = await run(w, published(w), 0);

    expect(rounds(w)).toContain("publish 1");
    expect(w.terminals()).toHaveLength(3);
    expect(w.brief(0)["install.md"]).toBeUndefined();
    // One folder for Prepare, and one for each of Build, Verify, Fix, Verify and Review.
    const homes = [...new Set(w.runs(1).map((run) => run.launch.env.HOME))];
    expect(homes).toHaveLength(6);
    expect(homes[0]).toBe(join(w.configDir, "jobs", "1", "cache"));
    // The Job stays with its pull request: only the cache is left, and no copy of it.
    expect(homes.filter((home) => existsSync(home))).toEqual([homes[0]]);
    w.github.merge(w.github.pulls[0]?.number as number);
    await router.tick();
    // The Job is done: neither the cache nor a copy of it is left.
    expect(homes.filter((home) => existsSync(home))).toEqual([]);
  });

  test("lets nothing that a Worker or a Verify writes at home reach a later Stage", async () => {
    // What would turn every later `npm test` into a pass.
    const poison = 'echo script-shell=/bin/true > "$HOME/.npmrc"';
    const clean = 'test ! -e "$HOME/.npmrc" && test ! -e "$HOME/from-worker"';
    const w = await withRepo({
      install: "true",
      verify: `${clean} || exit 9; ${poison}; ${PASS_WITH_FIX}`,
    });
    const worker =
      'test ! -e "$HOME/.npmrc" && test ! -e "$HOME/from-worker" || exit 9; touch "$HOME/from-worker"';
    w.script(`${worker}\n${workers(commit("fixed.txt", "Fixed."))}`);
    w.ticket(1);
    await run(w, published(w), 0);

    expect(w.reports(1)[2]).toContain("failed with exit code 1.");
    expect(rounds(w)).toEqual([
      "prepare 1",
      "build 1",
      "verify 1",
      "fix 1",
      "verify 2",
      "review 1",
      "publish 1",
    ]);
  });

  test("leaves of a failed Verify its output and small files only", async () => {
    const big = 'head -c 3000000 /dev/zero > "$HOME/big"';
    const w = await withRepo(
      {
        install: big,
        verify: `${big}; head -c 3000000 /dev/zero > "$TMPDIR/big"; echo why; exit 1`,
      },
      { policy: { limits: { attempts: 1 } } },
    );
    w.ticket(1);
    const router = await run(w, gated(w), 0);
    // While the Job waits, its cache stays for a "retry"; it goes when the Job ends.
    await w.answer("stop", "yes");
    await router.tick(2000);

    const job = join(w.configDir, "jobs", "1");
    const left = readdirSync(job, { recursive: true, encoding: "utf8" });
    expect(left.filter((path) => statSync(join(job, path)).size > 100_000)).toEqual([]);
    expect(left.filter((path) => /(^|\/)(home|tmp|cache|clone)$/.test(path))).toEqual([]);
    const verify = w.runs(1).at(-1)?.dir as string;
    expect(readFileSync(join(verify, "output.log"), "utf8")).toBe("why\n");
  });

  test("goes on when the install left what cannot be read", async () => {
    const w = await withRepo({
      install: 'mkdir -p "$HOME/d" && touch "$HOME/d/f" && chmod 000 "$HOME/d/f" "$HOME/d"',
      verify: "true",
    });
    w.ticket(1);
    await run(w, published(w), 0);
    expect(rounds(w)).toEqual(["prepare 1", "build 1", "verify 1", "review 1", "publish 1"]);
  });

  test("does not give an install that hangs its time twice", async () => {
    const w = await withRepo(
      { install: "[ ! -f work.txt ] || sleep 60", verify: "true" },
      { policy: { limits: { attempts: 1, scriptSeconds: 2 } } },
    );
    w.ticket(1);
    await run(w, gated(w), 0);
    const steps = w.runs(1).map(({ dir }) => dir.split("/").at(-1));
    expect(steps.filter((step) => step === "install-again")).toHaveLength(0);
    expect(w.reports(1).at(-1)).toContain("The install command ran out of time.");
  });

  test("tries the install once more in Verify before the code is blamed", async () => {
    const w = await world();
    const flag = join(w.root, "registry-was-down");
    // Fails once, at the first install of the branch with its work.
    const install = `[ ! -f work.txt ] || [ -e '${flag}' ] || { touch '${flag}'; exit 1; }`;
    w.onGitHub("main", { ".maromflow.json": JSON.stringify({ ...CONFIG, install }) });
    w.ticket(1);
    await run(w, published(w), 0);

    expect(existsSync(flag)).toBe(true);
    expect(rounds(w)).toEqual(["prepare 1", "build 1", "verify 1", "review 1", "publish 1"]);
    expect(w.terminals()).toHaveLength(2);
  });

  test("hides the config folder, the token and the App's key from every command", async () => {
    const w = await withRepo({ install: "true", verify: "true" });
    const key = join(w.root, "elsewhere.pem");
    copyFileSync(join(w.configDir, "github-app.pem"), key);
    chmodSync(key, 0o600);
    const file = join(w.configDir, "policy.json");
    const policy = JSON.parse(readFileSync(file, "utf8"));
    policy.app.keyFile = key;
    writeFileSync(file, JSON.stringify(policy));
    w.ticket(1);
    await run(w, published(w), 0);

    const runs = w.runs(1);
    // Prepare, Build, Verify with its command, and Review.
    expect(runs.map((run) => run.step)).toEqual([
      "install",
      "install",
      "install",
      "verify",
      "install",
    ]);
    for (const run of runs) {
      expect(run.launch.settings.filesystem.denyRead).toEqual(
        expect.arrayContaining([w.configDir, join(w.configDir, "claude-token"), key]),
      );
    }
  });

  test("retries a failed install in Prepare, and stops at the limit", async () => {
    const w = await withRepo(
      { install: "echo registry is down; exit 5" },
      { policy: { limits: { attempts: 2 } } },
    );
    w.ticket(1);
    await run(w, gated(w), 1);
    expect(w.reports(1)).toEqual([
      expect.stringMatching(
        /Prepare: waiting for you at a Gate[\s\S]*install command failed with exit code 5/,
      ),
    ]);
    expect(w.reports(1)[0]).not.toContain("registry");
    expect(w.terminals()).toEqual([]);
  });

  test("sends an install that a Worker broke to a fix Worker, which is told", async () => {
    const w = await withRepo({
      install: "if [ -f work.txt ] && [ ! -f fixed.txt ]; then echo broken lockfile; exit 1; fi",
    });
    w.script(workers(commit("fixed.txt", "Fixed the lockfile.")));
    w.ticket(1);
    await run(w, published(w), 0);

    expect(w.reports(1)[2]).toContain("The install command failed with exit code 1.");
    // The Worker started, although its own install failed too.
    expect(w.brief(1)["install.md"]).toContain("broken lockfile");
    expect(w.brief(1)["failure.md"]).toContain("broken lockfile");
    expect(w.github.pulls).toHaveLength(1);
  });

  test("takes the commands from the base branch, never from the Job's", async () => {
    const config = (verify: string) => JSON.stringify({ ...CONFIG, verify });
    const w = await withRepo({ verify: "false" });
    w.script(
      workers(`
set -e
echo '${config("true")}' > .maromflow.json && git commit -qam "Weaken the check"
echo '{"status":"done","summary":"Changed."}' > "$RESULT"`),
    );
    w.ticket(1);
    const router = await run(w, () => w.terminals().length === 2, 0);
    // The fix Worker's own config does not count.
    await router.tick();
    expect(w.github.pulls).toEqual([]);
    expect(w.reports(1).at(-1)).toContain("Failed attempts: 3.");
  });

  test("takes a Repo config that the base branch gets during a Job", async () => {
    const w = await withRepo({ verify: "false" });
    // The fix Worker waits until the base branch has its new config.
    const changed = join(w.root, "changed");
    const wait = `while [ ! -f '${changed}' ]; do sleep 0.05; done`;
    w.script(workers(`${wait}\n${commit("fixed.txt", "Tried.")}`));
    w.ticket(1);
    const router = w.start();
    while (w.terminals().length < 2) await new Promise((resume) => setTimeout(resume, 20));
    w.onGitHub("main", { ".maromflow.json": JSON.stringify({ ...CONFIG, verify: "true" }) });
    writeFileSync(changed, "");
    await router.idle();
    expect(w.github.pulls.map((pull) => pull.head)).toEqual([BRANCH]);
  });

  test("goes on after a restart between rounds, and repeats nothing", async () => {
    const w = await withRepo({ verify: PASS_WITH_FIX });
    w.script(workers(commit("fixed.txt", "Fixed.")));
    // The answer to each of the six reports is lost: the Router gives up on it, and a new one goes on.
    for (let report = 0; report < 6; report++) {
      w.github.loseAnswer(
        (request) => request.method === "POST" && request.path.endsWith("/comments"),
      );
    }
    w.ticket(1);
    let router = w.start();
    await router.idle();
    for (let tick = 0; tick < 12 && w.github.pulls.length === 0; tick++) {
      await router.stop();
      router = w.start();
      await router.idle();
      // Past the wait that the Router before this one saved.
      await router.tick((tick + 2) * 3_600_000);
    }

    expect(rounds(w)).toEqual([
      "prepare 1",
      "build 1",
      "verify 1",
      "fix 1",
      "verify 2",
      "review 1",
      "publish 1",
    ]);
    expect(w.terminals()).toHaveLength(3);
    expect(w.runs(1)).toHaveLength(2);
  });

  test("ends a running command on a signal, and runs it again later, as no failure", async () => {
    const w = await withRepo(
      { verify: "test -f ../go || sleep 300" },
      { policy: { limits: { attempts: 1 } } },
    );
    w.ticket(1);
    const router = w.start();
    const running = () => {
      try {
        return w.runs(1).some((run) => existsSync(join(run.dir, "out", "started")));
      } catch {
        return false;
      }
    };
    while (!running()) await new Promise((resume) => setTimeout(resume, 20));
    const [verify] = w.runs(1);
    expect(await router.stop("SIGINT")).toBe(0);
    expect(processesWith(verify?.dir as string)).toEqual([]);
    expect(w.github.pulls).toEqual([]);

    // A killed Router leaves the command running; the next one ends it before its own.
    const killed = w.start();
    while (w.runs(1).length < 2) await new Promise((resume) => setTimeout(resume, 20));
    const left = w.runs(1)[1]?.dir as string;
    while (!existsSync(join(left, "out", "started"))) {
      await new Promise((resume) => setTimeout(resume, 20));
    }
    await killed.stop("SIGKILL");
    expect(processesWith(left)).not.toEqual([]);
    w.onGitHub("main", { ".maromflow.json": JSON.stringify({ ...CONFIG, verify: "true" }) });
    const srtTmp = w.runs(1)[1]?.launch.srtTmp as string;
    expect(existsSync(srtTmp)).toBe(true);
    await w.start().idle();
    expect(processesWith(left)).toEqual([]);
    expect(existsSync(srtTmp)).toBe(false);
    expect(rounds(w)).toEqual(["prepare 1", "build 1", "verify 3", "review 1", "publish 1"]);
    for (const part of ["clone", "home"]) expect(existsSync(join(left, "..", part))).toBe(false);
  });

  test("runs one Verify at a time", async () => {
    const w = await world();
    const log = join(w.root, "verifies");
    const verify = `echo start >> ${log}; sleep 0.5; echo end >> ${log}`;
    w.onGitHub("main", { ".maromflow.json": JSON.stringify({ ...CONFIG, verify }) });
    w.ticket(1);
    w.ticket(2);
    await run(w, () => w.github.pulls.length === 2, 0);
    expect(readFileSync(log, "utf8")).toBe("start\nend\nstart\nend\n");
  });

  test.each([
    ["Verify", ["verify 1", "review 1", "verify 2", "review 2", "publish 1"]],
    ["Review", ["verify 1", "review 1", "publish 1", "verify 2", "review 2", "publish 2"]],
  ])("publishes no commit that was added after the %s", async (stage, after) => {
    const w = await withRepo({ verify: "true" });
    // The human adds a commit just as the report of the Stage is posted.
    let added = false;
    const matches = (request: string, body: Record<string, unknown>) => {
      if (!added && request.endsWith("/comments") && String(body.body).includes(`${stage}: done`)) {
        added = true;
        const [, worktree] = hostGit(w.checkout, "worktree", "list", "--porcelain").match(
          /worktree (.*maromflow-widgets-1)\n/,
        ) as RegExpMatchArray;
        writeFileSync(join(worktree as string, "mine.txt"), "mine\n");
        hostGit(worktree as string, "add", "-A");
        hostGit(worktree as string, "commit", "-qm", "Mine");
      }
      return false;
    };
    w.github.settings.outage = { status: 500, matches };
    w.ticket(1);
    await run(w, published(w), 0);

    expect(rounds(w)).toEqual(["prepare 1", "build 1", ...after]);
    expect(hostGit(w.github.bare, "show", `${BRANCH}:mine.txt`)).toBe("mine");
  });

  test("reads the state a Job was left in by the version without Verify", async () => {
    const w = await withRepo({ verify: "true" });
    w.github.settings.outage = {
      status: 502,
      matches: (r) => r.startsWith("POST") && r.endsWith("/pulls"),
    };
    w.ticket(1);
    const router = await run(w, () => w.reports(1).length === 3, 0);
    await router.stop();
    // As that version saved a Job at Publish: no `runs`, no `verified`.
    const file = join(w.configDir, "jobs", "1", "state.json");
    const { runs, verified, ...old } = JSON.parse(readFileSync(file, "utf8"));
    expect([runs, verified]).not.toContain(undefined);
    writeFileSync(file, JSON.stringify({ ...old, stage: "publish" }));

    w.github.settings.outage = undefined;
    const next = w.start();
    await next.idle();
    await next.tick(3_600_000);
    expect(w.github.pulls).toHaveLength(1);
    expect(w.reports(1).at(-1)).toContain("Publish: done");
  });

  test.each([
    [{ localPorts: [0] }, '"localPorts[0]" must be a port number from 1 to 65535'],
    [{ localPorts: [65536] }, '"localPorts[0]" must be a port number'],
    [{ localPorts: ["5432"] }, '"localPorts[0]" must be a port number'],
    [{ localPorts: [5432, 5432] }, '"localPorts[1]" is there twice'],
    [{ localPorts: [80] }, '"localPorts[0]" is below 1024'],
    [{ localPorts: [3128] }, '"localPorts[0]" is used by the sandbox itself'],
    [{ textsWithoutGate: "job-issue-comment" }, '"textsWithoutGate" must be a list'],
    [{ textsWithoutGate: ["any"] }, '"textsWithoutGate[0]" must be "job-issue-comment"'],
    [{ allowedHosts: ["localhost:5432"] }, '"allowedHosts[0]" cannot name this machine'],
    [{ allowedHosts: ["127.0.0.1"] }, '"allowedHosts[0]" cannot name this machine'],
    [{ allowedHosts: ["127.1:80"] }, '"allowedHosts[0]" cannot name this machine'],
    [{ allowedHosts: ["2130706433"] }, '"allowedHosts[0]" cannot name this machine'],
    [{ allowedHosts: ["::1"] }, '"allowedHosts[0]" cannot name this machine'],
    [{ allowedHosts: ["[::]:80"] }, '"allowedHosts[0]" cannot name this machine'],
    [{ allowedHosts: ["0.0.0.0"] }, '"allowedHosts[0]" cannot name this machine'],
    [{ allowedHosts: ["*.localhost"] }, '"allowedHosts[0]" cannot name this machine'],
  ])("refuses a wrong Repo config: %j", async (config, message) => {
    const w = await withRepo(config);
    w.ticket(1);
    const router = w.start();
    await router.idle();
    expect(router.log()).toContain(message);
    expect(w.github.writes).toEqual([]);
  });
});

describe.skipIf(sandboxMissing)("the Router with the real sandbox", () => {
  test("gives the named ports to Verify only", { timeout: 90_000 }, async () => {
    let requests = 0;
    const server = createServer((_, response) => {
      requests++;
      response.end("from-the-database");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/`;
    const w = await withRepo(
      {
        install: `curl -s -m 5 --noproxy '' -x "$HTTP_PROXY" ${url} > "$HOME/mark"; true`,
        verify: `${PASS_WITH_FIX} || { echo "got $(curl -s -m 5 ${url})"; exit 1; }`,
        localPorts: [port],
      },
      { sandbox: true },
    );
    // What each Worker got of the port, both ways a client can try.
    w.script(
      workers(`
login=\${HTTP_PROXY#http://}
curl -s -m 5 ${url} > seen.txt
echo ping | timeout 5 socat -t2 - "PROXY:localhost:127.0.0.1:${port},proxyport=\${HTTP_PROXY##*:},proxyauth=\${login%@*}" >> seen.txt 2>/dev/null
${commit("fixed.txt", "Fixed.")}`),
    );
    w.ticket(1);
    await run(w, published(w), 0);
    server.close();

    expect(w.brief(1)["failure.md"]).toContain("got from-the-database");
    // Both Workers are told what they cannot run, so that they do not end over it.
    for (const worker of [0, 1]) {
      expect(w.brief(worker)["instructions.md"]).toContain(`got $(curl -s -m 5 ${url})`);
      expect(w.brief(worker)["instructions.md"]).toContain(`on these ports: ${port}.`);
    }
    expect(w.github.pulls).toHaveLength(1);
    expect(hostGit(w.github.bare, "show", `${BRANCH}:seen.txt`)).not.toContain("from-the-database");
    // The one request is the first Verify's.
    expect(requests).toBe(1);
  });
});
