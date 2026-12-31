import { describe, type TestContext, test } from "vitest";
import { BRANCH, OWNER, PUBLISH, PULL, STRANGER, type World, world } from "./world.ts";

async function setUp({ onTestFinished }: TestContext): Promise<World> {
  const made = await world();
  onTestFinished(() => made.github.close());
  return made;
}

async function published(t: TestContext) {
  const made = await setUp(t);
  await made.job().push();
  const pull = await made.job().openDraftPullRequest(PULL);
  return { ...made, pull };
}

const REPORT = { ...PUBLISH, text: "Pushed and opened." };
const posts = (ending: string) => (request: { method: string; path: string }) =>
  request.method === "POST" && request.path.endsWith(ending);

describe.concurrent("draft pull request", () => {
  test("is opened once, as a draft, with a hidden marker", async (t) => {
    const { github, job, pull } = await published(t);

    t.expect(pull).toMatchObject({ sent: true, number: 100, state: "open" });
    t.expect(github.pulls[0]).toMatchObject({
      draft: true,
      head: BRANCH,
      base: "main",
      body: "<!-- maromflow:pr job=7 stage=publish attempt=1 -->\nCloses #7\n\nWidgets for all.",
    });
    for (const attempt of [1, 2]) {
      const again = await job().openDraftPullRequest({ ...PULL, attempt });
      t.expect(again).toMatchObject({ sent: false, number: 100 });
    }
    t.expect(github.pulls).toHaveLength(1);
  });

  test("has a description that GitHub takes, however long the text was", async (t) => {
    const { github, job } = await setUp(t);
    await job().push();
    await job().openDraftPullRequest({ ...PULL, body: "<a ".repeat(30_000) });
    const body = github.pulls[0]?.body ?? "";
    t.expect(body.length).toBeLessThanOrEqual(65_536);
    t.expect(body).toContain("Closes #7");
    t.expect(body).toContain("(Cut here");
  });

  test("is not opened twice when the answer was lost", async (t) => {
    const { github, job } = await setUp(t);
    await job().push();
    github.loseAnswer(posts("/pulls"));

    await t.expect(job().openDraftPullRequest(PULL)).rejects.toThrow();
    t.expect(github.pulls).toHaveLength(1);
    t.expect(await job().openDraftPullRequest(PULL)).toMatchObject({ sent: false, number: 100 });
    t.expect(github.pulls).toHaveLength(1);
  });

  test("is not taken from someone who copied the marker", async (t) => {
    const { github, job } = await setUp(t);
    await job().push();
    github.addPull({
      head: BRANCH,
      base: "main",
      title: "mine",
      body: "<!-- maromflow:pr job=7 stage=publish attempt=1 -->",
      draft: true,
      user: STRANGER,
    });

    await t.expect(job().openDraftPullRequest(PULL)).rejects.toMatchObject({
      reason: "foreign-pull-request",
    });
    await t.expect(job().markReady()).rejects.toMatchObject({ reason: "no-pull-request" });
  });

  test("stays closed when the human closed it", async (t) => {
    const { github, job } = await published(t);
    (github.pulls[0] as { state: string }).state = "closed";

    t.expect(await job().openDraftPullRequest(PULL)).toMatchObject({
      sent: false,
      state: "closed",
    });
    await t.expect(job().markReady()).rejects.toMatchObject({ reason: "no-pull-request" });
  });
});

describe.concurrent("Stage report", () => {
  test("is posted on the Job's issue once", async (t) => {
    const { github, job } = await setUp(t);

    t.expect(await job().stageReport(REPORT)).toMatchObject({ sent: true });
    t.expect(await job().stageReport(REPORT)).toMatchObject({ sent: false });

    t.expect(github.comments(7).map((comment) => comment.body)).toEqual([
      "<!-- maromflow:report job=7 stage=publish attempt=1 -->\n\nPushed and opened.",
    ]);
  });

  test("is not posted twice when the answer was lost", async (t) => {
    const { github, job } = await setUp(t);
    github.loseAnswer(posts("/comments"));

    await t.expect(job().stageReport(REPORT)).rejects.toThrow();
    t.expect(await job().stageReport(REPORT)).toMatchObject({ sent: false });
    t.expect(github.comments(7)).toHaveLength(1);
  });

  test("is found behind other comments, on a later page", async (t) => {
    const { github, job } = await setUp(t);
    github.settings.pageSize = 2;
    for (const text of ["a", "b", "c"]) github.addComment(7, STRANGER, text);
    await job().stageReport(REPORT);

    t.expect(await job().stageReport(REPORT)).toMatchObject({ sent: false });
    t.expect(github.writes).toEqual(["comment #7"]);
  });

  test("is sent for a new attempt or another Stage", async (t) => {
    const { github, job } = await setUp(t);
    await job().stageReport(REPORT);
    await job().stageReport({ ...REPORT, attempt: 2 });
    await job().stageReport({ ...REPORT, stage: "watch" });

    t.expect(github.comments(7)).toHaveLength(3);
  });

  test("is not held back by a marker the App did not write", async (t) => {
    const { github, job } = await setUp(t);
    const mark = "<!-- maromflow:report job=7 stage=publish attempt=1 -->";
    github.addComment(7, STRANGER, mark);
    github.addComment(7, { login: "other-app[bot]", type: "Bot" }, mark);

    t.expect(await job().stageReport(REPORT)).toMatchObject({ sent: true });
  });

  test("is not held back by a marker a Worker wrote into an earlier text", async (t) => {
    const { job } = await setUp(t);
    const forged = "<!-- maromflow:report job=7 stage=watch attempt=1 -->";
    await job().stageReport({ ...REPORT, text: `Done. ${forged}` });

    t.expect(await job().stageReport({ ...REPORT, stage: "watch" })).toMatchObject({ sent: true });
  });

  test("refuses words that could break out of the marker", async (t) => {
    const { github, job } = await setUp(t);
    for (const bad of [{ stage: "a -->" }, { stage: "a--b" }, { attempt: 0 }]) {
      await t.expect(job().stageReport({ ...REPORT, ...bad })).rejects.toThrow();
    }
    t.expect(github.writes).toEqual([]);
  });
});

describe.concurrent("mark ready and review threads", () => {
  test("marks the Job's pull request ready once", async (t) => {
    const { github, job } = await published(t);
    github.loseAnswer(posts("/graphql"));

    await t.expect(job().markReady()).rejects.toThrow();
    t.expect(await job().markReady()).toMatchObject({ sent: false });
    t.expect(github.pulls[0]?.draft).toBe(false);
    t.expect(github.writes.filter((write) => write.startsWith("ready"))).toHaveLength(1);
  });

  test("resolves the owner's thread once, found on a later page", async (t) => {
    const { github, job, pull } = await published(t);
    github.settings.pageSize = 1;
    github.addThread(pull.number, STRANGER);
    const mine = github.addThread(pull.number, OWNER);

    t.expect(await job().reviewThreads()).toMatchObject([
      { owners: false, author: STRANGER.login },
      { owners: true, id: mine.id },
    ]);
    t.expect(await job().resolveThread(mine.id)).toMatchObject({ sent: true });
    t.expect(await job().resolveThread(mine.id)).toMatchObject({ sent: false });
    t.expect(github.writes.filter((write) => write.startsWith("resolve"))).toHaveLength(1);
  });

  test("leaves anyone else's thread without a Gate's answer", async (t) => {
    const { github, job, pull } = await published(t);
    const theirs = github.addThread(pull.number, STRANGER);
    const bots = github.addThread(pull.number, { login: `${OWNER.login}[bot]`, type: "Bot" });
    const before = [...github.writes];

    for (const answer of [
      undefined,
      { send: "resolve-thread", thread: bots.id } as const,
      { send: "comment", issue: 7, text: "x" } as const,
    ]) {
      await t.expect(job().resolveThread(theirs.id, answer)).rejects.toMatchObject({
        reason: "needs-gate",
      });
    }
    await t.expect(job().resolveThread(bots.id)).rejects.toMatchObject({ reason: "needs-gate" });
    t.expect(github.writes).toEqual(before);

    const answer = { send: "resolve-thread", thread: theirs.id } as const;
    t.expect(await job().resolveThread(theirs.id, answer)).toMatchObject({ sent: true });
  });

  test("does not reach a thread of another pull request", async (t) => {
    const { github, job } = await published(t);
    const elsewhere = github.addThread(999, OWNER);

    await t.expect(job().resolveThread(elsewhere.id)).rejects.toMatchObject({
      reason: "unknown-thread",
    });
  });
});

describe.concurrent("any other write", () => {
  test("is refused without a Gate's answer for that very text and target", async (t) => {
    const { github, job } = await setUp(t);
    const request = { ...PUBLISH, issue: 8, text: "Hello" };

    for (const answer of [
      undefined,
      { send: "comment", issue: 9, text: "Hello" } as const,
      { send: "comment", issue: 8, text: "Hello!" } as const,
      { send: "resolve-thread", thread: "T_1" } as const,
    ]) {
      await t.expect(job().comment(request, answer)).rejects.toMatchObject({
        reason: "needs-gate",
      });
    }
    t.expect(github.writes).toEqual([]);

    const answer = { send: "comment", issue: 8, text: "Hello" } as const;
    t.expect(await job().comment(request, answer)).toMatchObject({ sent: true });
    t.expect(await job().comment(request, answer)).toMatchObject({ sent: false });
    t.expect(github.comments(8)).toHaveLength(1);
  });
});
