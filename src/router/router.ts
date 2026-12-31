/**
 * The Router: polls GitHub and runs one Job at a time through its Stages. It holds no LLM. It reads
 * GitHub with a token that can only read; the Outbox is its only way to write.
 */

import { createGitHubClient, readPrivateKey } from "../outbox/github.ts";
import { createOutbox } from "../outbox/index.ts";
import { readPolicy } from "../settings/policy.ts";
import type { RepoConfig } from "../settings/repo-config.ts";
import { type Agent, claudeAgent } from "../worker/agent.ts";
import { orcaRunning } from "../worker/orca.ts";
import { hostMatches } from "../worker/sandbox.ts";
import { baseBranches } from "./base.ts";
import type { Issue } from "./brief.ts";
import { type Clock, systemClock } from "./clock.ts";
import { askedWait, explain } from "./errors.ts";
import { advanceJob } from "./job.ts";
import { lockRouter } from "./lock.ts";
import { branchName } from "./stages.ts";
import { type JobState, readJob, saveJob } from "./state.ts";

export interface RouterOptions {
  configDir: string;
  signal: AbortSignal;
  log?: (line: string) => void;
  /** The rest is for tests; the command passes none of it. */
  clock?: Clock;
  agent?: Agent;
  apiUrl?: string;
  gitUrl?: string;
  orcaBin?: string;
  workerPollMs?: number;
  scriptLauncher?: string;
}

type ListedIssue = Issue & {
  created_at: string;
  pull_request?: object;
  parent_issue_url?: string | null;
  sub_issues_summary?: { total: number };
  issue_dependencies_summary?: { blocked_by: number };
};

type IssueEvent = { event: string; created_at: string; label?: { name: string } };

/** Runs until `signal` aborts. Throws only before the first poll, for wrong settings. */
export async function runRouter(options: RouterOptions): Promise<void> {
  const { configDir, signal } = options;
  const log = options.log ?? ((line) => process.stderr.write(`maromflow: ${line}\n`));
  const clock = options.clock ?? systemClock;
  const agent = options.agent ?? claudeAgent();
  const orcaBin = options.orcaBin ?? process.env.ORCA_CLI_COMMAND ?? "orca";
  const policy = readPolicy(configDir);
  const apiUrl = options.apiUrl ?? "https://api.github.com";
  const gitUrl = options.gitUrl ?? "https://github.com";
  // Checks the URLs and the App's key before anything is sent anywhere.
  const outbox = createOutbox({
    ...policy.app,
    repository: policy.repository,
    owner: policy.owner,
    apiUrl,
    gitUrl,
  });
  const [owner = "", name = ""] = policy.repository.split("/");
  const github = createGitHubClient(
    apiUrl,
    { ...policy.app, key: readPrivateKey(policy.app.keyFile) },
    { owner, name },
    { contents: "read", issues: "read", pull_requests: "read" },
  );
  const base = baseBranches(github, policy.checkout, `${gitUrl}/${policy.repository}.git`);

  /** What was said about each subject, so that a poll does not say it again. */
  const said = new Map<string, string>();
  const note = (subject: string, line: string) => {
    if (said.get(subject) !== line) log(line);
    said.set(subject, line);
  };

  async function repoConfig(): Promise<RepoConfig> {
    const config = await base.repoConfig();
    const [host = "", port = "443"] = agent.api.host.split(":");
    if (config.allowedHosts.some((pattern) => hostMatches(pattern, host, Number(port)))) {
      throw new Error(`"allowedHosts" of the Repo config cannot hold ${agent.api.host}`);
    }
    return config;
  }

  /** When the entry label was last put on the issue. */
  async function labelledAt(issue: ListedIssue, label: string): Promise<number> {
    const events = await github.pollList<IssueEvent>(
      `${github.repoPath}/issues/${issue.number}/events?per_page=100`,
    );
    const last = events.findLast(
      (event) =>
        event.event === "labeled" && event.label?.name.toLowerCase() === label.toLowerCase(),
    );
    return Date.parse((last ?? issue).created_at);
  }

  /** The Job that is under way, or else a new one for the issue that was labelled first. */
  async function nextJob(config: RepoConfig): Promise<[JobState, ListedIssue] | undefined> {
    const query = new URLSearchParams({
      state: "open",
      labels: config.entryLabel,
      per_page: "100",
    });
    const issues = await github.pollList<ListedIssue>(`${github.repoPath}/issues?${query}`);
    const ready: ListedIssue[] = [];
    for (const issue of issues) {
      if (issue.pull_request) continue;
      const subject = `#${issue.number}`;
      let job: JobState | undefined;
      try {
        job = readJob(configDir, issue.number);
      } catch (error) {
        // Skipped, never started anew: what it has done is not known.
        note(subject, `${(error as Error).message}; #${issue.number} is skipped`);
        continue;
      }
      if (job?.status === "open") return [job, issue];
      if (job) {
        note(subject, `#${issue.number}: its Job is ${job.status}`);
        continue;
      }
      if (issue.parent_issue_url) {
        note(subject, `#${issue.number} is a child ticket; its label starts nothing`);
      } else if (issue.sub_issues_summary?.total) {
        note(subject, `#${issue.number} is a spec; specs are not built yet, skipped`);
      } else if (issue.issue_dependencies_summary?.blocked_by) {
        note(subject, `#${issue.number} waits: it is blocked by an open issue`);
      } else {
        ready.push(issue);
      }
    }
    const queue: { issue: ListedIssue; at: number }[] = [];
    for (const issue of ready) {
      queue.push({ issue, at: await labelledAt(issue, config.entryLabel) });
    }
    queue.sort((a, b) => a.at - b.at || a.issue.number - b.issue.number);
    const issue = queue[0]?.issue;
    if (!issue) return undefined;
    const job: JobState = {
      issue: issue.number,
      branch: branchName(issue),
      base: config.baseBranch,
      status: "open",
      stage: "prepare",
      attempt: 0,
      failures: 0,
      limitHits: 0,
    };
    saveJob(configDir, job);
    return [job, issue];
  }

  /** One poll, and all the work that can be done after it. */
  async function poll(): Promise<void> {
    while (!signal.aborted) {
      if (!(await orcaRunning(orcaBin))) {
        note("orca", "Orca is closed; waiting for it");
        return;
      }
      if (said.has("orca")) log("Orca is back");
      said.delete("orca");
      const config = await repoConfig();
      const next = await nextJob(config);
      if (!next) return;
      const [job, issue] = next;
      const context = {
        configDir,
        policy,
        config,
        readConfig: repoConfig,
        github,
        base,
        outbox: outbox.job({
          id: String(job.issue),
          issue: job.issue,
          branch: job.branch,
          base: job.base,
          repoDir: policy.checkout,
        }),
        issue,
        agent,
        orcaBin,
        workerPollMs: options.workerPollMs,
        scriptLauncher: options.scriptLauncher,
        signal,
        log,
      };
      if ((await advanceJob(context, job, clock)) === "wait") return;
    }
  }

  const unlock = await lockRouter(configDir);
  try {
    log(`watching ${policy.repository} every ${policy.pollMs / 1000} s`);
    while (!signal.aborted) {
      let wait = policy.pollMs;
      try {
        await poll();
        said.delete("error");
      } catch (error) {
        // Nothing is lost: the Job's state says where to go on.
        note("error", `${explain(error)}; trying again later`);
        wait = Math.max(wait, askedWait(error, clock.now()));
      }
      if (!signal.aborted) await clock.sleep(wait, signal);
    }
    log("stopped");
  } finally {
    unlock();
  }
}
