/** `maromflow outbox-check`: every write of the Outbox, once, against a real throwaway repo. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { git, gitOk, remoteAccess } from "./git.ts";
import { createOutbox } from "./index.ts";

const USAGE = `Usage: maromflow outbox-check --app-id <id> --installation-id <id>
         --repo <owner/name> --owner <login> --issue <number>
         [--key <file>] [--base <branch>]

Pushes a branch, opens a draft pull request, posts a Stage report on the issue, marks the
pull request ready and resolves one of your review threads. Use a throwaway PUBLIC repo.
Running it again sends nothing twice.

  --key    App private key (default: ~/.config/maromflow/github-app.pem, mode 600)
  --base   base branch of the repo (default: main)
`;

async function prepareBranch(repoUrl: string, base: string, branch: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "maromflow-check-"));
  // The repo is public, so reading it needs no token.
  const { args } = remoteAccess(repoUrl, undefined);
  const run = (...command: string[]) => gitOk(["-C", dir, ...args, ...command]);
  const identity = {
    GIT_AUTHOR_NAME: "maromflow",
    GIT_AUTHOR_EMAIL: "maromflow@localhost",
    GIT_COMMITTER_NAME: "maromflow",
    GIT_COMMITTER_EMAIL: "maromflow@localhost",
  };
  try {
    await gitOk(["init", "--quiet", "--template=", dir]);
    const earlier = await git(["-C", dir, ...args, "fetch", "--quiet", repoUrl, branch]);
    if (earlier.code === 0) {
      await run("update-ref", `refs/heads/${branch}`, "FETCH_HEAD");
      return dir;
    }
    await run("fetch", "--quiet", repoUrl, base);
    await run("checkout", "--quiet", "-b", branch, "FETCH_HEAD");
    await writeFile(join(dir, "maromflow-check.txt"), "Written by maromflow outbox-check.\n");
    await run("add", "maromflow-check.txt");
    await gitOk(["-C", dir, "commit", "--quiet", "-m", "maromflow outbox check"], identity);
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function outboxCheck(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      "app-id": { type: "string" },
      "installation-id": { type: "string" },
      repo: { type: "string" },
      owner: { type: "string" },
      issue: { type: "string" },
      key: { type: "string", default: join(homedir(), ".config", "maromflow", "github-app.pem") },
      base: { type: "string", default: "main" },
      "api-url": { type: "string", default: "https://api.github.com" },
      "git-url": { type: "string", default: "https://github.com" },
      help: { type: "boolean", short: "h" },
    },
  });
  const { repo, owner, base, key } = values;
  const appId = values["app-id"];
  const installationId = values["installation-id"];
  const issue = Number(values.issue);
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!appId || !installationId || !repo || !owner || !Number.isInteger(issue) || issue < 1) {
    process.stderr.write(USAGE);
    return 2;
  }

  const outbox = createOutbox({
    appId,
    installationId,
    keyFile: key,
    repository: repo,
    owner,
    apiUrl: values["api-url"],
    gitUrl: values["git-url"],
  });
  const branch = `maromflow-check/${issue}`;
  const dir = await prepareBranch(`${values["git-url"]}/${repo}.git`, base, branch);

  let failures = 0;
  const say = (mark: "OK" | "FAILED" | "NOT DONE", step: string, detail: string) => {
    if (mark !== "OK") failures++;
    process.stdout.write(`${mark.padEnd(9)}${step}: ${detail}\n`);
  };
  const attempt = async (step: string, run: () => Promise<string>) => {
    try {
      say("OK", step, await run());
      return true;
    } catch (error) {
      say("FAILED", step, error instanceof Error ? error.message : String(error));
      return false;
    }
  };
  const outcome = (sent: boolean, url: string) => `${sent ? "done" : "already there"} ${url}`;

  try {
    const job = outbox.job({ id: `check-${issue}`, issue, branch, base, repoDir: dir });
    const first = { stage: "publish", attempt: 1 };
    let pullUrl = "";

    const pushed = await attempt("push the branch", async () => {
      const { sent, head } = await job.push();
      return `${sent ? "done" : "already there"} ${branch} at ${head.slice(0, 7)}`;
    });
    const opened =
      pushed &&
      (await attempt("open a draft pull request", async () => {
        const pull = await job.openDraftPullRequest({
          ...first,
          title: "maromflow outbox check",
          body: "A live check of the maromflow Outbox. Close it without merging.",
        });
        pullUrl = pull.url;
        return outcome(pull.sent, pull.url);
      }));
    await attempt("post a Stage report", async () => {
      const report = await job.stageReport({ ...first, text: "maromflow outbox check: report." });
      return outcome(report.sent, report.url);
    });
    if (!opened) {
      say("NOT DONE", "mark ready and resolve a review thread", "there is no pull request");
      return 1;
    }
    await attempt("mark the pull request ready", async () => {
      const ready = await job.markReady();
      return outcome(ready.sent, ready.url);
    });

    const step = "resolve a review thread";
    try {
      const own = (await job.reviewThreads()).filter((thread) => thread.owners);
      const open = own.find((thread) => !thread.resolved);
      if (open) {
        await job.resolveThread(open.id);
        say("OK", step, `done ${open.path} on ${pullUrl}`);
      } else if (own.length > 0) {
        say("OK", step, `already resolved on ${pullUrl}`);
      } else {
        say(
          "NOT DONE",
          step,
          `as ${owner}, add one comment on a changed line in ${pullUrl}/files ` +
            '("Add single comment"), then run this command again',
        );
      }
    } catch (error) {
      say("FAILED", step, error instanceof Error ? error.message : String(error));
    }
    return failures === 0 ? 0 : 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
