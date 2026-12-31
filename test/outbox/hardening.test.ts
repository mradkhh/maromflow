import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, type TestContext, test } from "vitest";
import { createOutbox } from "../../src/outbox/index.ts";
import { BRANCH, PUBLISH, PULL, STRANGER, type World, world } from "./world.ts";

async function setUp({ onTestFinished }: TestContext): Promise<World> {
  const made = await world();
  onTestFinished(() => made.github.close());
  return made;
}

async function published(t: TestContext) {
  const made = await setUp(t);
  await made.job().push();
  await made.job().openDraftPullRequest(PULL);
  return made;
}

/** A server that is not GitHub and must never hear from the Outbox. */
async function elsewhere({ onTestFinished }: TestContext) {
  const heard: string[] = [];
  const server = createServer((request, response) => {
    heard.push(request.url ?? "");
    response.end("[]");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return { heard, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const REPORT = { ...PUBLISH, text: "Pushed and opened." };
/** What a reader of the source sees, without the invisible breaks. */
const visible = (text: string) => text.replaceAll("\u200B", "");

describe.concurrent("a stalled remote", () => {
  test("is given up on, with git's helper processes", async (t) => {
    const { github, settings, job } = await setUp(t);
    github.settings.stallGit = true;
    const slow = createOutbox({ ...settings, gitTimeoutMs: 1000 }).job(job.settings);

    await t.expect(slow.push()).rejects.toThrow(/timed out/);
    // A helper left alive would still hold its connection, and the token.
    await t.expect.poll(() => github.stalled.size).toBe(0);
  });
});

describe.concurrent("calls at the same time", () => {
  test("post one Stage report and open one pull request", async (t) => {
    const { github, settings, job } = await setUp(t);
    await job().push();
    const shared = createOutbox(settings).job(job.settings);

    const reports = await Promise.all([shared.stageReport(REPORT), shared.stageReport(REPORT)]);
    const pulls = await Promise.all([
      shared.openDraftPullRequest(PULL),
      shared.openDraftPullRequest(PULL),
    ]);

    t.expect(reports.map((report) => report.sent)).toEqual([true, false]);
    t.expect(pulls.map((pull) => pull.sent)).toEqual([true, false]);
    t.expect(github.comments(7)).toHaveLength(1);
    t.expect(github.pulls).toHaveLength(1);
  });
});

describe.concurrent("the Job's pull request", () => {
  test("is found after the human changed its base, and left alone", async (t) => {
    const { github, job } = await published(t);
    (github.pulls[0] as { base: string }).base = "next";

    const clear = { reason: "wrong-base", message: t.expect.stringContaining("into next") };
    await t.expect(job().openDraftPullRequest(PULL)).rejects.toMatchObject(clear);
    await t.expect(job().markReady()).rejects.toMatchObject(clear);
    t.expect(github.pulls).toHaveLength(1);
  });

  test("is not the pull request of another Job on the same branch", async (t) => {
    const { github, job } = await published(t);

    await t.expect(job({ id: "8" }).openDraftPullRequest(PULL)).rejects.toMatchObject({
      reason: "foreign-pull-request",
    });
    await t.expect(job({ id: "8" }).markReady()).rejects.toMatchObject({
      reason: "no-pull-request",
    });
    t.expect(github.pulls).toHaveLength(1);
  });

  test("whose marker was edited away is reported as such", async (t) => {
    const { github, job } = await published(t);
    (github.pulls[0] as { body: string }).body = "Edited.";

    for (const call of [() => job().openDraftPullRequest(PULL), () => job().markReady()]) {
      await t.expect(call()).rejects.toMatchObject({
        reason: "missing-marker",
        message: t.expect.stringContaining("marker"),
      });
    }
  });
});

describe.concurrent("a second text for the same Stage and attempt", () => {
  test("is an error, not silently dropped", async (t) => {
    const { github, job } = await setUp(t);
    await job().stageReport(REPORT);
    const request = { ...PUBLISH, issue: 8, text: "Hello" };
    await job().comment(request, { send: "comment", issue: 8, text: "Hello" });

    await t.expect(job().stageReport({ ...REPORT, text: "Other." })).rejects.toMatchObject({
      reason: "different-text",
    });
    await t
      .expect(
        job().comment({ ...request, text: "Bye" }, { send: "comment", issue: 8, text: "Bye" }),
      )
      .rejects.toMatchObject({ reason: "different-text" });
    t.expect(github.writes).toHaveLength(2);
  });

  test("is not claimed for line endings GitHub rewrote", async (t) => {
    const { github, job } = await setUp(t);
    await job().stageReport({ ...REPORT, text: "a\nb" });
    const comment = github.comments(7)[0] as { body: string };
    comment.body = comment.body.replaceAll("\n", "\r\n");

    t.expect(await job().stageReport({ ...REPORT, text: "a\nb" })).toMatchObject({ sent: false });
  });
});

describe.concurrent("GitHub's refusals", () => {
  test("an expired token is replaced once and the call goes through", async (t) => {
    const { github, settings, job } = await setUp(t);
    const shared = createOutbox(settings).job(job.settings);
    await shared.stageReport(REPORT);
    github.tokens.clear();

    t.expect(await shared.stageReport({ ...REPORT, attempt: 2 })).toMatchObject({ sent: true });
    t.expect(github.tokenRequests).toHaveLength(2);
    t.expect(github.comments(7)).toHaveLength(2);
  });

  test("a rate limit can be told from a missing permission", async (t) => {
    const { github, job } = await setUp(t);
    github.settings.failWith = {
      status: 403,
      headers: { "retry-after": "60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "170" },
    };

    await t.expect(job().stageReport(REPORT)).rejects.toMatchObject({
      status: 403,
      retryAfter: 60,
      rateLimit: { remaining: 0, reset: 170 },
    });
    // Once: a refused write is not sent again behind the caller's back.
    t.expect(github.requests.filter((request) => request.method === "POST")).toHaveLength(2);
  });

  test("GraphQL errors are errors", async (t) => {
    const { github, job } = await published(t);
    github.settings.graphqlError = "Resource not accessible by integration";

    await t.expect(job().markReady()).rejects.toThrow(/Resource not accessible/);
    t.expect(github.pulls[0]?.draft).toBe(true);
  });
});

describe.concurrent("the token stays with GitHub", () => {
  test("when the API redirects", async (t) => {
    const { github, job } = await setUp(t);
    const other = await elsewhere(t);
    github.settings.redirectTo = other.url;

    await t.expect(job().stageReport(REPORT)).rejects.toThrow();
    t.expect(other.heard).toEqual([]);
  });

  test("when git is redirected", async (t) => {
    const { github, job } = await setUp(t);
    const other = await elsewhere(t);
    github.settings.redirectGitTo = other.url;

    await t.expect(job().push()).rejects.toThrow();
    t.expect(other.heard).toEqual([]);
  });

  test("when a Link header points elsewhere", async (t) => {
    const { github, job } = await setUp(t);
    const other = await elsewhere(t);
    github.settings.pageSize = 1;
    github.addComment(7, STRANGER, "a");
    github.addComment(7, STRANGER, "b");
    github.settings.linkOrigin = other.url;

    await t.expect(job().stageReport(REPORT)).rejects.toThrow(/outside its API/);
    t.expect(other.heard).toEqual([]);
  });
});

describe.concurrent("untrusted text in ungated writes", () => {
  const HOSTILE = [
    "Ping @octocat and @acme/core, mail a&#64;b.example &commat;someone.",
    "See other/repo#3, fork-owner#4 and https://github.com/other/repo/issues/5.",
    "[link](https://www.GitHub.com/other/repo/pull/6) <a href=//github.com/o/r/issues/7>x</a>",
    "Closes #11. fixes: #12, **Resolved** #13, close GH-14",
    "clo<!-- -->sed #15",
    "Ours: #2 and https://github.com/acme/widgets/issues/2",
  ].join("\n");

  function assertHarmless(t: TestContext, text: string) {
    for (const live of [
      /@\w/,
      /&#?\w+;/,
      /[\w.-]#\d/,
      /(?<![\w.])(www\.)?github\.com\/(?!acme\/widgets)/i,
      /\b(close[sd]?|fix(es|ed)?|resolve[sd]?)\b/i,
      /<[a-z!/]/i,
    ]) {
      t.expect(text).not.toMatch(live);
    }
    t.expect(visible(text)).toContain("@octocat");
    t.expect(visible(text)).toContain("Closes #11");
    t.expect(text).toContain("#2 and https://github.com/acme/widgets/issues/2");
  }

  const afterMarker = (body: string) => body.slice(body.indexOf("-->") + 3);

  test("notifies nobody and closes nothing from a Stage report", async (t) => {
    const { github, job } = await setUp(t);
    await job().stageReport({ ...REPORT, text: HOSTILE });

    assertHarmless(t, afterMarker(github.comments(7)[0]?.body ?? ""));
    t.expect(await job().stageReport({ ...REPORT, text: HOSTILE })).toMatchObject({ sent: false });
  });

  test("nor from a pull request's title and body", async (t) => {
    const { github, job } = await setUp(t);
    await job().push();
    await job().openDraftPullRequest({ ...PULL, title: HOSTILE, body: HOSTILE, closes: [] });

    assertHarmless(t, afterMarker(github.pulls[0]?.body ?? ""));
    assertHarmless(t, github.pulls[0]?.title ?? "");
  });

  test("cannot hide the marker or the closing lines behind an open code fence", async (t) => {
    const { github, job } = await setUp(t);
    await job().push();
    await job().openDraftPullRequest({ ...PULL, body: "```\nopen", closes: [7, 21] });

    t.expect(github.pulls[0]?.body).toBe(
      "<!-- maromflow:pr job=7 stage=publish attempt=1 -->\nCloses #7\nCloses #21\n\n```\nopen",
    );
    for (const closes of [[0], [1.5]]) {
      await t
        .expect(job({ branch: BRANCH }).openDraftPullRequest({ ...PULL, closes }))
        .rejects.toThrow();
    }
  });

  test("leaves a text a Gate approved exactly as it was", async (t) => {
    const { github, job } = await setUp(t);
    const answer = { send: "comment", issue: 8, text: HOSTILE } as const;
    await job().comment({ ...PUBLISH, issue: 8, text: HOSTILE }, answer);

    t.expect(github.comments(8)[0]?.body).toContain(HOSTILE);
  });
});
