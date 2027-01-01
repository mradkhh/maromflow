// What the tests of Watch share: a Job that has its pull request, and what to read of it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { hostGit } from "../fake-github/server.ts";
import { CONFIG, until, WORK, type World, type WorldOptions, world } from "./world.ts";

export const BRANCH = "maromflow/1-ticket-1";
export const WRITER = { login: "team-mate", type: "User" } as const;
export const READER = { login: "onlooker", type: "User" } as const;
export const BOT = { login: "some-app[bot]", type: "Bot" } as const;

export const result = (value: object) => `cat > "$RESULT" <<'END'\n${JSON.stringify(value)}\nEND`;

/** Whether the Worker is one of Watch, by what its brief holds. */
export const IN_WATCH = `[ -f "$BRIEF/items.md" ] || [ -f "$BRIEF/ci-1.md" ] || grep -q 'The conflict' "$BRIEF/instructions.md"`;

/** A JSON list of answers to every item of the brief. */
export const ANSWERS = `answers=$(grep -o '^## [TCR][0-9]*' "$BRIEF/items.md" 2>/dev/null | cut -c4- |
  sed 's/.*/{"item":"&","reply":"Done with &."}/' | paste -sd,)`;

export const SAY = `echo "{\\"status\\":\\"done\\",\\"summary\\":\\"Dealt with it.\\",\\"answers\\":[$answers]}" > "$RESULT"`;

/** Commits one line and answers all. */
export const FIX = `
set -e
echo x >> fixed.txt && git add -A && git commit -qm "Fix what is open"
${ANSWERS}
${SAY}`;

/** Changes nothing and answers all. */
export const REPLY = `${ANSWERS}\n${SAY}`;

export const workers = (inWatch = FIX, build = WORK) => `
if ${IN_WATCH}; then
${inWatch}
else
${build}
fi`;

export const LIMITS = { ciWaitMinutes: 0 };

export async function started(
  options: WorldOptions & { repo?: object; fix?: string; build?: string } = {},
) {
  const w = await world({
    ...options,
    repoConfig: { ...CONFIG, ...options.repo },
    policy: { limits: LIMITS, ...options.policy },
  });
  w.script(workers(options.fix, options.build));
  w.ticket(1);
  const router = w.start();
  await router.idle();
  const pull = w.github.pulls[0] as World["github"]["pulls"][number];
  expect(pull).toBeDefined();
  return { w, router, pull };
}

export type Router = ReturnType<World["start"]>;

export async function ticks(router: Router, done: () => boolean | undefined, most = 25) {
  for (let tick = 0; tick < most && !done(); tick++) await router.tick();
  expect(done()).toBeTruthy();
}

export const state = (w: World) =>
  JSON.parse(readFileSync(join(w.configDir, "jobs", "1", "state.json"), "utf8"));

export const notified = (w: World) => () => w.notices().some((notice) => !notice.closed());
export const gated = (w: World) => () => state(w).gate !== undefined;

/** The text of the latest Exit notice, once it is there. */
export async function noticeText(w: World, count = 1): Promise<string> {
  await until(
    () => w.notices().length >= count && w.notices()[count - 1]?.shown().includes("Job total"),
  );
  return w.notices()[count - 1]?.shown() as string;
}

export const head = (w: World) => w.github.branchHead(BRANCH) as string;
export const files = (w: World) => hostGit(w.github.bare, "ls-tree", "-r", "--name-only", BRANCH);
export const log = (w: World) => hostGit(w.github.bare, "log", "--format=%s", `main..${BRANCH}`);
export const pushes = (w: World) => w.github.writes.filter((write) => write.startsWith("push"));
export const prComments = (w: World, pull: number) =>
  w.github.comments(pull).filter((comment) => comment.user.type === "Bot");
/** What the Worker of Watch was given, by the order of all Workers. */
export const workerCount = (w: World) => w.terminals().length;
export const watchBrief = (w: World, nth = 0) => w.brief(2 + nth);
export const plain = (text = "") => text.replaceAll("\u200B", "");
