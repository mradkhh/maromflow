import { afterAll, expect, test } from "vitest";
import { createGitHubClient, readPrivateKey } from "../../src/outbox/github.ts";
import { startFakeGitHub } from "../fake-github/server.ts";

const github = await startFakeGitHub();
afterAll(() => github.close());

test("sees what is added after a full last page, although its ETag does not change", async () => {
  const [owner = "", name = ""] = github.repository.split("/");
  const client = createGitHubClient(
    github.apiUrl,
    { ...github.app, key: readPrivateKey(github.app.keyFile) },
    { owner, name },
  );
  const event = { event: "labeled", created_at: "2026-01-01T00:00:00Z", label: { name: "x" } };
  const issue = github.addIssue({
    number: 1,
    title: "t",
    events: Array.from({ length: 100 }, () => event),
  });
  const events = () => client.pollList(`${client.repoPath}/issues/1/events?per_page=100`);
  expect(await events()).toHaveLength(100);
  issue.events.push(event);
  expect(await events()).toHaveLength(101);
});
