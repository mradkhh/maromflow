// One full chain that a test stops a Router in, and what is to be the same of every run of it: a
// spec that is split into two tickets, built, verified, reviewed, fixed, published, watched over
// one comment of the owner, and merged. The first two Reviews fail, which ends at a Gate, so that a
// failure that a stop lost would show; the third has one finding.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Entry } from "../../src/router/ledger.ts";
import { type FakeRequest, hostGit } from "../fake-github/server.ts";
import { processesWith } from "../worker/fixture.ts";
import { ANSWERS, LIMITS, notified, result, SAY, state } from "./watching.ts";
import { asking, CONFIG, OWNER, removeWorld, type World, world } from "./world.ts";

const PRELOAD = fileURLToPath(new URL("crash.ts", import.meta.url));

const TICKETS = [
  { title: "One", body: "Do one.", blockedBy: [] },
  { title: "Two", body: "Do two.", blockedBy: [1] },
];
const FINDING = { problem: "Wrong.", file: "one.txt", line: 1 };

const commit = `f=$(mktemp work-XXXXXX); git add -A && git commit -qm "Work" || exit 1`;

/** Waits there when the test holds the n-th Worker or command of the run, to stop a Router. */
const held = (what: string, dir: string) => `d=${dir}
echo >> "$d/${what}s"; n=$(wc -l < "$d/${what}s")
if [ -f "$d/hold-${what}-$n" ]; then
  touch "$d/holding"; while [ ! -f "$d/go" ]; do sleep 0.05; done
fi`;

/** Every Worker of the chain, by what its brief holds. Each notes that it has ended, once it has. */
const WORKER = `
${held("worker", '"$FAKE_SCRIPTS"')}
if [ -f "$BRIEF/diff.md" ]; then
  kind=review
  if [ ! -f "$FAKE_SCRIPTS/failed-2" ]; then
    # A Review that commits has failed, whether or not anyone watched it end.
    ${commit}
    ${result({ status: "done", summary: "Changed it.", findings: [] })}
    if [ -f "$FAKE_SCRIPTS/failed-1" ]; then n=2; else n=1; fi
    touch "$FAKE_SCRIPTS/failed-$n"
  elif [ ! -f "$FAKE_SCRIPTS/found" ]; then
    ${result({ status: "done", summary: "One.", findings: [FINDING] })}
    touch "$FAKE_SCRIPTS/found"
  else
    ${result({ status: "done", summary: "Nothing open.", findings: [] })}
  fi
elif grep -q 'You propose tickets' "$BRIEF/contract.md"; then
  kind=split
  ${result({ status: "done", summary: "Two tickets.", split: TICKETS })}
elif [ -f "$BRIEF/items.md" ]; then
  kind=watch
  ${commit}
  ${ANSWERS}
  ${SAY}
else
  kind=work
  ${commit}
  ${result({ status: "done", summary: "Done." })}
fi
echo $kind >> "$FAKE_SCRIPTS/ran"`;

export async function chain({ commands = false } = {}) {
  const w = await world({
    repoConfig: { ...CONFIG, specLabel: "spec" },
    policy: { limits: { ...LIMITS, attempts: 2 } },
  });
  if (commands) {
    const command = held("command", `'${w.scripts}'`);
    const config = { ...CONFIG, specLabel: "spec", install: command, verify: command };
    w.onGitHub("main", { ".maromflow.json": JSON.stringify(config) });
  }
  w.script(WORKER);
  w.review(WORKER);
  w.ticket(1, { labels: ["spec"] });
  return w;
}

export interface Start {
  env?: Record<string, string>;
  node?: string[];
}

/**
 * Loaded into a Router: kills it at the save that `point` names, and notes the saves in `file`.
 */
export const atSave = (point: string, file = ""): Start => ({
  env: { CRASH_SAVE: point, SAVES_FILE: file },
  node: ["--import", PRELOAD],
});

export interface Driven extends Start {
  /** Called with the first Router, which the test is to stop. */
  arm?: (kill: () => void) => void;
  /** Done before the next Router starts. */
  between?: () => Promise<void>;
  /** Called with that next one. */
  next?: (router: ReturnType<World["start"]>) => void;
}

/**
 * Runs the chain to its end, as the owner answers and merges, starting a new Router whenever one
 * has been killed. Returns how many Routers there were.
 */
export async function drive(w: World, first: Driven = {}): Promise<number> {
  let router = w.start(first.env, w.configDir, first.node);
  first.arm?.(() => router.kill("SIGKILL"));
  let routers = 1;
  let dead = false;
  const typed = new Set<string>();
  let thread: ReturnType<World["github"]["addThread"]> | undefined;
  const over = () => {
    try {
      const { status, unsent, ending, cleanup } = state(w);
      return status === "done" && !unsent?.length && !ending && (!cleanup || cleanup.kept);
    } catch {
      return false;
    }
  };
  for (let step = 0; step < 120 && !over(); step++) {
    if (dead) {
      await first.between?.();
      router = w.start();
      first.next?.(router);
      routers += 1;
      dead = false;
    }
    try {
      await router.tick(120_000);
    } catch {
      dead = true;
      continue;
    }
    for (const gate of w.gates()) {
      if (gate.closed() || typed.has(gate.handle) || !gate.alive() || !asking(gate.shown())) {
        continue;
      }
      typed.add(gate.handle);
      gate.type(
        gate.shown().includes("ticket") && gate.shown().includes("approve") ? "a" : "retry",
      );
    }
    const pull = w.github.pulls[0];
    if (!pull || !notified(w)()) continue;
    thread ??= w.github.addThread(pull.number, OWNER);
    if (thread.resolved && pull.state === "open") w.github.merge(pull.number);
  }
  expect(over(), router.log()).toBe(true);
  // No exit code: it was killed, as the chain ended. The next one must find nothing to do.
  if ((await router.stop()) === null) {
    await first.between?.();
    const last = w.start();
    routers += 1;
    await last.idle();
    await last.stop();
  }
  return routers;
}

/** A text without what differs from one run to the next: attempts, commits and ids. */
const plain = (text: string) =>
  text
    .replaceAll(/127\.0\.0\.1:\d+/g, "github")
    .replaceAll(/PRRT_\d+/g, "PRRT")
    .replaceAll(/attempt=\d+/g, "attempt=N")
    .replaceAll(/\b[0-9a-f]{40}\b|`[0-9a-f]{7}`|-[0-9a-f]{8}\b/g, "X")
    .replaceAll(/[0-9a-f]{8}(?=[ -])/g, "X");

/** What is the same of every run that got through. */
export function outcome(w: World) {
  const ran = join(w.scripts, "ran");
  const job = state(w);
  const ledger = readFileSync(join(w.configDir, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Entry);
  // A Router that is stopped adds `killed` entries, and may run a script anew after it was done.
  const ended = ledger.filter((entry) => entry.outcome !== "killed");
  const of = (entries: Entry[]) => entries.map((entry) => `${entry.stage} ${entry.outcome}`).sort();
  return {
    writes: w.github.writes.map(plain).sort(),
    comments: [1, ...w.github.pulls.map((pull) => pull.number)]
      .flatMap((issue) => w.reports(issue))
      .map(plain)
      .sort(),
    threads: w.github.threads.map(({ resolved, comments }) => [resolved, comments.length]),
    workers: existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n").sort() : [],
    failures: [job.failures, job.verifyFailures ?? 0, job.reviewFailures ?? 0],
    entriesWithOneId: ledger.length - new Set(ledger.map((entry) => entry.id)).size,
    ofWorkers: of(ended.filter((entry) => entry.agent !== undefined)),
    ofScripts: [...new Set(of(ended.filter((entry) => entry.agent === undefined)))],
  };
}

export type Outcome = ReturnType<typeof outcome>;

/** Counts the requests that change something on GitHub; `seen` may drop one. */
export function onWrites(w: World, seen: (count: number, request: FakeRequest) => boolean) {
  let count = 0;
  w.github.onWrite((request) => seen(++count, request));
}

export interface Point {
  /**
   * A request that changes something on GitHub; a save of Job state; a save of what a Worker is
   * taken up by; the branch taking a Worker's commits; while a Worker runs, which lives on ("before") or dies with the Router ("after");
   * while the install or verify command runs.
   */
  kind: "write" | "save" | "session" | "landing" | "worker" | "command";
  n: number;
  when: "before" | "after";
}

/** A `git` that counts how often a branch takes commits, and kills its Router at the n-th. */
function crashingGit(w: World, n: number, when: "before" | "after"): Start {
  const bin = join(w.root, "bin");
  mkdirSync(bin);
  const real = hostGit(w.root, "--exec-path");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
case "$*" in *"merge --quiet --ff-only"*)
  echo >> '${w.root}/landings'
  if [ "$(wc -l < '${w.root}/landings')" = ${n} ]; then
    [ ${when} = after ] && '${real}/git' "$@"
    kill -9 $PPID
    exit 1
  fi ;;
esac
exec '${real}/git' "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return { env: { PATH: `${bin}:${process.env.PATH}` } };
}

const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").length - 1 : 0;

/** Kills the first Router once the held Worker or command has started. */
function whenHolding(w: World, then: () => void = () => {}): Driven {
  return {
    arm(kill) {
      const timer = setInterval(() => {
        if (!existsSync(join(w.scripts, "holding"))) return;
        clearInterval(timer);
        kill();
        then();
      }, 20);
    },
  };
}

const release = (w: World) => writeFileSync(join(w.scripts, "go"), "");

/** Runs the chain once with no stop: how many points there are, and how it must come out. */
export async function uninterrupted({ commands = false } = {}) {
  const w = await chain({ commands });
  let writes = 0;
  onWrites(w, (count) => {
    writes = count;
    return false;
  });
  const file = join(w.root, "saves");
  const git = crashingGit(w, 0, "before");
  const save = atSave("", file);
  expect(await drive(w, { ...save, env: { ...save.env, ...git.env } })).toBe(1);
  const saved = readFileSync(file, "utf8").split("\n");
  const counts = {
    write: writes,
    save: saved.filter((name) => name === "state.json").length,
    session: saved.filter((name) => name === "session.json").length,
    landing: lines(join(w.root, "landings")),
    worker: lines(join(w.scripts, "workers")),
    command: lines(join(w.scripts, "commands")),
  };
  const expected = outcome(w);
  await removeWorld(w);
  return { counts, expected };
}

/** What a stop before GitHub makes a ticket adds: maromflow cannot know, and asks. */
const ASKED = /stage=split\.(gate|answer)X [\s\S]*(maromflow sent ticket|owner answered retry)/;

/**
 * Runs the chain with its Router stopped at `point`, and compares it with an uninterrupted run. A
 * busy machine can leave a run with a save fewer: a point that was not reached is tried again, and
 * fails when it never is.
 */
export async function stopAt(point: Point, expected: Outcome, tries = 3): Promise<void> {
  const { kind, n, when } = point;
  const w = await chain({ commands: kind === "command" });
  let ticket = false;
  let first: Driven;
  if (kind === "save" || kind === "session") {
    first = atSave(`${kind === "save" ? "state" : "session"}.json ${n} ${when}`);
  } else if (kind === "landing") {
    first = crashingGit(w, n, when);
  } else if (kind === "write") {
    first = {
      arm(kill) {
        onWrites(w, (count, request) => {
          if (count !== n) return false;
          if (when === "before") {
            kill();
            return true;
          }
          w.github.loseAnswer((one) => {
            if (one !== request) return false;
            kill();
            return true;
          });
          return false;
        });
      },
    };
  } else {
    writeFileSync(join(w.scripts, `hold-${kind}-${n}`), "");
    if (kind === "worker" && when === "before") {
      // Taken up by the next Router, and only then let go.
      first = {
        ...whenHolding(w),
        next(router) {
          const timer = setInterval(() => {
            if (!router.log().includes("which an earlier run started")) return;
            clearInterval(timer);
            release(w);
          }, 20);
        },
      };
    } else if (kind === "worker") {
      first = {
        ...whenHolding(w),
        between: async () => {
          await w.killWorkers();
          release(w);
        },
      };
    } else {
      first = whenHolding(w);
    }
  }
  // Whether the Router was stopped between noting that a ticket is to be made and making it.
  const between = first.between;
  first.between = async () => {
    const saved = existsSync(join(w.configDir, "jobs", "1", "state.json"));
    const creating = saved ? state(w).creating : undefined;
    const made = w.github.writes.filter((write) => write.startsWith("issue #")).length;
    ticket = creating?.trying === true && made === (creating.made?.length ?? 0);
    await between?.();
  };
  const routers = await drive(w, first);
  if (routers === 1 && tries > 1) {
    await removeWorld(w);
    return stopAt(point, expected, tries - 1);
  }
  // The Router was stopped: a point that was not reached tests nothing.
  expect(routers).toBe(2);
  // Nothing of a command that the stopped Router ran is left.
  if (kind === "command") expect(processesWith(`d='${w.scripts}'`)).toEqual([]);
  const found = outcome(w);
  if (ticket) {
    const asked = found.comments.filter((comment) => ASKED.test(comment));
    expect(asked).toHaveLength(2);
    found.comments = found.comments.filter((comment) => !ASKED.test(comment));
    found.writes.splice(found.writes.indexOf("comment #1"), asked.length);
  }
  expect(found).toEqual(expected);
  await removeWorld(w);
}

/** Every point of a kind that an uninterrupted run has. */
export const points = (counts: Record<Point["kind"], number>, ...kinds: Point["kind"][]) =>
  kinds.flatMap((kind) =>
    Array.from({ length: counts[kind] }, (_, i) => i + 1).flatMap((n) =>
      (kind === "command" ? (["before"] as const) : (["before", "after"] as const)).map((when) => ({
        kind,
        n,
        when,
      })),
    ),
  );

/** One of `parts` equal shares of all the points, so that files and CI runners can split them. */
export async function testPoints(part: number, parts: number): Promise<void> {
  const plain = await uninterrupted();
  const commands = await uninterrupted({ commands: true });
  const all = [
    ...points(plain.counts, "write", "save", "session", "landing", "worker").map((point) => ({
      ...point,
      expected: plain.expected,
    })),
    ...points(commands.counts, "command").map((point) => ({
      ...point,
      expected: commands.expected,
    })),
  ];
  describe.concurrent("a Router stopped at", () => {
    test.each(all.filter((_, index) => index % parts === part - 1))(
      "$kind $n $when",
      { timeout: 240_000 },
      (point) => stopAt(point, point.expected),
    );
  });
}
