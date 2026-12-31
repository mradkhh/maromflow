import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { startFakeGitHub } from "../fake-github/server.ts";
import { OWNER } from "./world.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

function maromflow(args: string[]): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args]);
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("close", (status) => resolve({ status, stdout }));
  });
}

test("outbox-check does every write once, over two runs", async () => {
  const github = await startFakeGitHub({ publicRepo: true });
  onTestFinished(() => github.close());
  const args = [
    "outbox-check",
    ...["--app-id", github.app.appId, "--installation-id", github.app.installationId],
    ...["--key", github.app.keyFile, "--repo", github.repository],
    ...["--owner", OWNER.login, "--issue", "1"],
    ...["--api-url", github.apiUrl, "--git-url", github.url],
  ];

  const first = await maromflow(args);
  expect(first.stdout).toMatch(/OK +push the branch: done/);
  expect(first.stdout).toMatch(/OK +open a draft pull request: done/);
  expect(first.stdout).toMatch(/OK +post a Stage report: done/);
  expect(first.stdout).toMatch(/OK +mark the pull request ready: done/);
  expect(first.stdout).toMatch(/NOT DONE resolve a review thread:.*run this command again/);
  expect(first.status).toBe(1);

  const thread = github.addThread(100, OWNER);
  const second = await maromflow(args);
  expect(second.stdout).toMatch(/OK +push the branch: already there/);
  expect(second.stdout).toMatch(/OK +resolve a review thread: done/);
  expect(second.status).toBe(0);
  expect(github.writes).toEqual([
    "push refs/heads/maromflow-check/1",
    "pull #100",
    "comment #1",
    "ready #100",
    `resolve ${thread.id}`,
  ]);
});
