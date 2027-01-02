// What the tests of restarts share: a Router that is killed, and a Job whose state is lost.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Entry } from "../../src/router/ledger.ts";
import { hostGit } from "../fake-github/server.ts";
import { BRANCH } from "./watching.ts";
import { until, WORK, type World, type WorldOptions, world } from "./world.ts";

/** A Worker that says it runs, and ends once the test lets it. */
export const WAITS = `
touch "$FAKE_SCRIPTS/running"
while [ ! -f "$FAKE_SCRIPTS/go" ]; do sleep 0.05; done
${WORK}`;

export const ledger = (w: World) =>
  readFileSync(join(w.configDir, "ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Entry);
export const attempts = (w: World) =>
  ledger(w).map(({ stage, attempt, outcome }) => `${stage} ${attempt} ${outcome}`);
export const stageDir = (w: World) => w.terminals()[0]?.launch.stageDir as string;
export const go = (w: World) => writeFileSync(join(w.scripts, "go"), "");

/** A Job whose Build Worker runs, its Router killed. */
export async function orphan(options: WorldOptions = {}, worker = WAITS) {
  const w = await world({ policy: { limits: { attempts: 1 } }, ...options });
  w.script(worker);
  w.ticket(1);
  const router = w.start();
  await until(() => existsSync(join(w.scripts, "running")));
  await router.stop("SIGKILL");
  return w;
}

/** The Job's local state is lost: all that is in its folder. */
export const forget = (w: World, issue = 1) => {
  rmSync(join(w.configDir, "jobs", String(issue)), { recursive: true, force: true });
  rmSync(join(w.configDir, "ledger.jsonl"), { force: true });
};

export const published = (w: World) =>
  w.github.comments(1).some((comment) => comment.body.includes("Publish: done"));

/** A world, its Router run until `done`, then stopped and its Job forgotten. */
export async function lost(done: (w: World) => boolean | undefined, options: WorldOptions = {}) {
  const w = await world(options);
  w.ticket(1);
  const router = w.start();
  await until(() => done(w));
  await router.stop();
  forget(w);
  return w;
}

/** A report of a Stage as the App leaves it on the issue. */
export function report(w: World, stage: string, text: string, attempt = 1) {
  const title = stage.replace(/^./, (first) => first.toUpperCase());
  const marker = `<!-- maromflow:report job=1 stage=${stage} attempt=${attempt} -->`;
  return w.github.addComment(
    1,
    w.github.bot,
    `${marker}\n\n**maromflow** ${title}: done\n\n${text}`,
  );
}

export const PREPARED = `Branch \`${BRANCH}\` from \`main\` at \`abc1234\`.`;

/** The folder of the worktree that has `branch` checked out in the checkout. */
export function worktreeOf(w: World, branch = BRANCH): string | undefined {
  const blocks = hostGit(w.checkout, "worktree", "list", "--porcelain").split("\n\n");
  const found = blocks.find(
    (block) =>
      block.includes(`branch refs/heads/${branch}\n`) ||
      block.endsWith(`branch refs/heads/${branch}`),
  );
  return found?.match(/^worktree (.*)$/m)?.[1];
}

/**
 * Commits a file to `branch` of the checkout, made from `main` if it is new, in a worktree of the
 * human's that stays when `keep`. Returns the folder.
 */
export function commitOn(w: World, branch = BRANCH, keep = false): string {
  const folder = join(w.root, `mine-${branch.replaceAll("/", "-")}`);
  const known = hostGit(w.checkout, "for-each-ref", `refs/heads/${branch}`) !== "";
  const from = known ? [folder, branch] : ["-b", branch, folder, "main"];
  hostGit(w.checkout, "worktree", "add", "-q", ...from);
  writeFileSync(join(folder, "by-hand.txt"), `${branch}\n`);
  hostGit(folder, "add", "-A");
  hostGit(folder, "commit", "-qm", "By hand");
  if (!keep) hostGit(w.checkout, "worktree", "remove", folder);
  return folder;
}

/** The Job's branch on GitHub with a commit, and the App's pull request from it. */
export function pullOnGitHub(w: World, closes = "Closes #1") {
  commitOn(w);
  hostGit(w.checkout, "push", "--quiet", "origin", BRANCH);
  return w.github.addPull({
    head: BRANCH,
    base: "main",
    title: "Ticket 1",
    body: `<!-- maromflow:pr job=1 stage=publish attempt=1 -->\n${closes}\n\nSummary.`,
    draft: true,
    user: w.github.bot,
  });
}
