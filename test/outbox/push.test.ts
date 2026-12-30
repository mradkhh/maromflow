import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, type TestContext, test } from "vitest";
import { commitFile, hostGit } from "../fake-github/server.ts";
import { BRANCH, type World, world } from "./world.ts";

async function setUp(
  { onTestFinished }: TestContext,
  options?: Parameters<typeof world>[0],
): Promise<World> {
  const made = await world(options);
  onTestFinished(() => made.github.close());
  return made;
}

const WORKFLOW = ".github/workflows/ci.yml";

describe.concurrent("push", () => {
  test("sends the Job's branch with a token of this repo only, without Workflows", async (t) => {
    const { github, head, job } = await setUp(t);

    t.expect(await job().push()).toEqual({ sent: true, head });

    t.expect(github.branchHead(BRANCH)).toBe(head);
    t.expect(github.writes).toEqual([`push refs/heads/${BRANCH}`]);
    t.expect(github.tokenRequests[0]).toEqual({
      repositories: ["widgets"],
      permissions: { contents: "write", pull_requests: "write", issues: "write" },
    });
  });

  test("sends nothing the second time", async (t) => {
    const { github, job } = await setUp(t);
    await job().push();

    t.expect(await job().push()).toMatchObject({ sent: false });
    t.expect(github.writes).toHaveLength(1);
  });

  test("sends nothing again when the answer to the first push was lost", async (t) => {
    const { github, head, job } = await setUp(t);
    github.loseAnswer((request) => request.path.endsWith("/git-receive-pack"));

    await t.expect(job().push()).rejects.toThrow(/pushing job\/7-widgets failed/);
    t.expect(github.branchHead(BRANCH)).toBe(head);

    t.expect(await job().push()).toMatchObject({ sent: false });
    t.expect(github.writes).toHaveLength(1);
  });

  test("adds later commits on top", async (t) => {
    const { github, repo, job } = await setUp(t);
    await job().push();
    const next = commitFile(repo, "second.txt", "2\n");

    t.expect(await job().push()).toEqual({ sent: true, head: next });
    t.expect(github.branchHead(BRANCH)).toBe(next);
  });

  test("leaves a branch that already holds these commits and more", async (t) => {
    const { github, job, onGitHub } = await setUp(t);
    await job().push();
    const theirs = onGitHub(BRANCH, BRANCH, "theirs.txt", "human\n");

    t.expect(await job().push()).toMatchObject({ sent: false });
    t.expect(github.branchHead(BRANCH)).toBe(theirs);
  });

  test("never force-pushes over commits it does not have", async (t) => {
    const { github, repo, job, onGitHub } = await setUp(t);
    await job().push();
    const theirs = onGitHub(BRANCH, BRANCH, "theirs.txt", "human\n");
    commitFile(repo, "ours.txt", "worker\n");

    await t.expect(job().push()).rejects.toMatchObject({ reason: "diverged" });
    t.expect(github.branchHead(BRANCH)).toBe(theirs);
  });

  test("never writes to the base branch or the default branch", async (t) => {
    const { github, repo, head, job } = await setUp(t);
    const main = github.branchHead("main");
    hostGit(repo, "branch", "-f", "main", head);
    hostGit(repo, "branch", "dev", head);

    for (const settings of [
      { branch: "main" },
      { branch: "main", base: "dev" },
      { branch: "dev", base: "dev" },
    ]) {
      await t.expect(job(settings).push()).rejects.toMatchObject({ reason: "base-branch" });
    }
    for (const branch of ["+main", "refs/heads/main", "a:main", "-f", "a..b", ""]) {
      await t.expect(job({ branch }).push()).rejects.toThrow();
    }
    t.expect(github.branchHead("main")).toBe(main);
    t.expect(github.writes).toEqual([]);
  });

  test("runs no hook and follows no config of the main repo", async (t) => {
    const { github, repo, head, job } = await setUp(t);
    const ran = join(github.root, "hook-ran");
    const hooks = join(github.root, "hooks");
    mkdirSync(hooks);
    for (const hook of [join(hooks, "pre-push"), join(repo, ".git/hooks/pre-push")]) {
      writeFileSync(hook, `#!/bin/sh\ntouch ${ran}\n`);
      chmodSync(hook, 0o755);
    }
    hostGit(repo, "config", "core.hooksPath", hooks);
    // Would send the push, and the token with it, somewhere else.
    hostGit(repo, "config", "url.http://127.0.0.1:1/.insteadOf", `${github.url}/`);
    hostGit(repo, "config", "push.followTags", "true");
    hostGit(repo, "tag", "-a", "v1", "-m", "v1");

    await job().push();

    t.expect(github.branchHead(BRANCH)).toBe(head);
    t.expect(existsSync(ran)).toBe(false);
    t.expect(github.writes).toEqual([`push refs/heads/${BRANCH}`]);
  });

  test("refuses a branch the main repo does not have", async (t) => {
    const { job } = await setUp(t);
    await t.expect(job({ branch: "job/none" }).push()).rejects.toMatchObject({
      reason: "no-branch",
    });
  });
});

describe.concurrent("CI workflow files", () => {
  async function refused(t: TestContext, { github, job }: World, file = WORKFLOW) {
    const before = github.branchHead(BRANCH);
    await t.expect(job().push()).rejects.toMatchObject({
      reason: "workflow-files",
      files: t.expect.arrayContaining([file]),
      message: t.expect.stringContaining("CI workflow files"),
    });
    t.expect(github.branchHead(BRANCH)).toBe(before);
    t.expect(github.requests.filter((r) => r.path.endsWith("/git-receive-pack"))).toHaveLength(
      before ? 1 : 0,
    );
  }

  test("refuses a new workflow before anything is pushed", async (t) => {
    const made = await setUp(t);
    commitFile(made.repo, WORKFLOW, "on: push\n");
    await refused(t, made);
  });

  test("refuses one that a later commit removes again", async (t) => {
    const made = await setUp(t);
    await made.job().push();
    commitFile(made.repo, WORKFLOW, "on: push\n");
    hostGit(made.repo, "rm", "--quiet", WORKFLOW);
    hostGit(made.repo, "commit", "--quiet", "-m", "revert");
    await refused(t, made);
  });

  test("refuses a renamed workflow and odd spellings of the path", async (t) => {
    const made = await setUp(t);
    commitFile(made.repo, ".GitHub/Workflows/x.yml", "on: push\n");
    await refused(t, made, ".GitHub/Workflows/x.yml");
  });

  test("refuses a .github that is a link to another folder", async (t) => {
    const made = await setUp(t);
    mkdirSync(join(made.repo, "ci"));
    symlinkSync("ci", join(made.repo, ".github"));
    commitFile(made.repo, "ci/workflows/x.yml", "on: push\n");
    await refused(t, made, ".github");
  });

  test("refuses a workflow slipped into a merge of the base", async (t) => {
    const made = await setUp(t);
    const { repo, onGitHub } = made;
    const base = onGitHub("main", "main", "base.txt", "base\n");
    hostGit(repo, "fetch", "--quiet", made.github.bare, "main");
    hostGit(repo, "merge", "--quiet", "--no-commit", base);
    commitFile(repo, WORKFLOW, "on: push\n");
    await refused(t, made);
  });

  test("lets through a merge that only brings the base's own workflow", async (t) => {
    const made = await setUp(t);
    const { github, repo, job, onGitHub } = made;
    await job().push();
    onGitHub("main", "main", WORKFLOW, "on: push\n");
    // The main repo has not fetched it: the Outbox reads the base from GitHub.
    hostGit(repo, "fetch", "--quiet", github.bare, "main");
    hostGit(repo, "merge", "--quiet", "--no-edit", "FETCH_HEAD");

    t.expect(await job().push()).toMatchObject({ sent: true });
  });

  test("is not fooled by a stale base in the main repo", async (t) => {
    const { job, onGitHub } = await setUp(t);
    onGitHub("main", "main", WORKFLOW, "on: push\n");

    t.expect(await job().push()).toMatchObject({ sent: true });
  });

  test("refuses a merge of the base that keeps our side over the base's new workflow", async (t) => {
    const made = await setUp(t);
    const { github, repo, job, onGitHub } = made;
    await job().push();
    onGitHub("main", "main", WORKFLOW, "on: push\n");
    hostGit(repo, "fetch", "--quiet", github.bare, "main");
    hostGit(repo, "merge", "--quiet", "--no-edit", "-s", "ours", "FETCH_HEAD");
    await refused(t, made);
  });

  test("refuses a merge that keeps our side over the base's changed workflow", async (t) => {
    const made = await setUp(t);
    const { github, repo, job, onGitHub } = made;
    onGitHub("main", "main", WORKFLOW, "on: push\n");
    hostGit(repo, "fetch", "--quiet", github.bare, "main");
    hostGit(repo, "merge", "--quiet", "--no-edit", "FETCH_HEAD");
    await job().push();
    onGitHub("main", "main", WORKFLOW, "on: pull_request\n");
    hostGit(repo, "fetch", "--quiet", github.bare, "main");
    hostGit(repo, "merge", "--quiet", "--no-edit", "-s", "ours", "FETCH_HEAD");
    await refused(t, made);
  });

  test("refuses one slipped into a merge and removed by a later commit", async (t) => {
    const made = await setUp(t);
    const { github, repo, job, onGitHub } = made;
    await job().push();
    const base = onGitHub("main", "main", "base.txt", "base\n");
    hostGit(repo, "fetch", "--quiet", github.bare, "main");
    hostGit(repo, "merge", "--quiet", "--no-commit", base);
    commitFile(repo, WORKFLOW, "on: push\n");
    hostGit(repo, "rm", "--quiet", WORKFLOW);
    hostGit(repo, "commit", "--quiet", "-m", "remove");
    await refused(t, made);
  });

  test("refuses a shallow main repo and says so", async (t) => {
    const { github, job } = await setUp(t);
    const shallow = join(github.root, "shallow");
    hostGit(github.root, "clone", "--quiet", "--depth=1", `file://${github.bare}`, shallow);
    hostGit(shallow, "checkout", "--quiet", "-b", BRANCH);
    commitFile(shallow, "x.txt", "x\n");

    await t.expect(job({ repoDir: shallow }).push()).rejects.toMatchObject({
      reason: "shallow-repo",
      message: t.expect.stringContaining("shallow"),
    });
    t.expect(github.writes).toEqual([]);
  });

  test("goes on after the human pushed the workflow change", async (t) => {
    const { github, repo, job } = await setUp(t);
    commitFile(repo, WORKFLOW, "on: push\n");
    hostGit(repo, "push", "--quiet", github.bare, BRANCH);

    t.expect(await job().push()).toMatchObject({ sent: false });
    const next = commitFile(repo, "after.txt", "after\n");
    t.expect(await job().push()).toEqual({ sent: true, head: next });
  });
});
