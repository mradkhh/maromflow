/**
 * The Router: polls GitHub and runs one Job at a time through its Stages; a Job at a Gate takes no
 * Stage. It holds no LLM. It reads
 * GitHub with a token that can only read; the Outbox is its only way to write.
 */

import { readAnswer } from "../gate/answer.ts";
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
import { askedWait, explain, isRateLimit, isTokenError } from "./errors.ts";
import { closeGate, keepTerminal, noteOf, resume } from "./gate.ts";
import { advanceJob, dropFolders } from "./job.ts";
import { lockRouter } from "./lock.ts";
import { branchName } from "./stages.ts";
import { type JobState, jobNumbers, readJob, saveJob } from "./state.ts";
import { sendUnsent } from "./unsent.ts";

/** How often the answer of an open Gate is looked for. Only the disk is read. */
const ANSWER_CHECK_MS = 2000;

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
  async function labelledAt(issue: number, label: string, createdAt?: string): Promise<number> {
    const events = await github.pollList<IssueEvent>(
      `${github.repoPath}/issues/${issue}/events?per_page=100`,
    );
    const last = events.findLast(
      (event) =>
        event.event === "labeled" && event.label?.name.toLowerCase() === label.toLowerCase(),
    );
    return Date.parse(last?.created_at ?? createdAt ?? "1970-01-01T00:00:00Z");
  }

  const jobOutbox = (job: JobState) =>
    outbox.job({
      id: String(job.issue),
      issue: job.issue,
      branch: job.branch,
      base: job.base,
      repoDir: policy.checkout,
    });

  /**
   * Does what the answer of the Job's Gate asks, when it has one. `listed`: its open issue has the
   * entry label, without which a "retry" leads nowhere until it does.
   */
  async function takeAnswer(job: JobState, listed: boolean, config: RepoConfig): Promise<void> {
    const { gate } = job;
    const answer = gate && readAnswer(configDir, job.issue, gate.id);
    if (!gate || !answer) return;
    // Asked before anything changes: without it the answer is taken at a later poll.
    const hold = answer.answer === "hold" && {
      stage: gate.stage,
      labelledAt: await labelledAt(job.issue, config.entryLabel),
    };
    const record = {
      retry:
        answer.answer === "retry" && answer.note !== undefined ? "retry, with a note" : "retry",
      hold: "hold. Put the label back to go on",
      stop: "stop. The Job is stopped",
    }[answer.answer];
    let unlabelled = "";
    if (answer.answer === "retry" && !listed) {
      unlabelled =
        ` Nothing runs for now: the issue is not open with the \`${config.entryLabel}\` label.` +
        " Put it back to go on.";
      log(`#${job.issue}:${unlabelled}`);
    }
    job.unsent = [
      ...(job.unsent ?? []),
      {
        stage: `${gate.stage}.answer-${gate.id.slice(0, 8)}`,
        attempt: Math.max(job.attempt, 1),
        text: `**maromflow** Gate: the owner answered ${record}.${unlabelled}`,
      },
      ...(answer.answer === "retry" ? [] : [{ unlabel: config.entryLabel }]),
    ];
    if (hold) job.hold = hold;
    else if (answer.answer === "stop") {
      job.status = "stopped";
      delete job.report;
    } else {
      resume(job, gate.stage, noteOf(gate, answer));
    }
    delete job.gate;
    // Saved before the answer is removed, so that a stop in between loses nothing.
    saveJob(configDir, job);
    await closeGate(orcaBin, configDir, policy.checkout, job.issue, gate);
    if (job.status === "stopped") await dropFolders({ configDir, log }, job);
    log(`#${job.issue}: the Gate was answered: ${answer.answer}`);
  }

  /** Goes on with a Job on Hold whose issue got the entry label anew. */
  async function endHold(job: JobState, listed: boolean, config: RepoConfig): Promise<void> {
    if (!job.hold || !listed) return;
    // Only a label put on anew counts: one whose removal has not gone through resumes nothing.
    if ((await labelledAt(job.issue, config.entryLabel)) <= job.hold.labelledAt) return;
    job.unsent = job.unsent?.filter((write) => !("unlabel" in write)) ?? [];
    resume(job, job.hold.stage);
    delete job.hold;
    saveJob(configDir, job);
    log(`#${job.issue}: the label is back; the Job goes on`);
  }

  const send = (job: JobState) =>
    sendUnsent({ configDir, outbox: jobOutbox(job), clock, pollMs: policy.pollMs, log }, job);

  async function showGate(job: JobState): Promise<void> {
    if (await keepTerminal(orcaBin, configDir, policy.checkout, job)) saveJob(configDir, job);
  }

  /**
   * Runs `step` for each Job. One Job's trouble holds up no other; a limit on everything is thrown,
   * once every Job has had its turn.
   */
  async function forEach(jobs: JobState[], step: (job: JobState) => Promise<void>): Promise<void> {
    let limit: unknown;
    for (const job of jobs) {
      try {
        await step(job);
      } catch (error) {
        if (isRateLimit(error) || isTokenError(error)) limit ??= error;
        else note(`job ${job.issue}`, `#${job.issue}: ${explain(error)}; trying again later`);
      }
    }
    if (limit !== undefined) throw limit;
  }

  /** The Jobs on this machine. One whose state cannot be read is left out, never started anew. */
  function localJobs(): Map<number, JobState | "unreadable"> {
    const jobs = new Map<number, JobState | "unreadable">();
    for (const number of jobNumbers(configDir)) {
      try {
        const job = readJob(configDir, number);
        if (job) jobs.set(number, job);
      } catch (error) {
        note(`#${number}`, `${(error as Error).message}; #${number} is skipped`);
        jobs.set(number, "unreadable");
      }
    }
    return jobs;
  }

  const readable = (jobs: Map<number, JobState | "unreadable">) =>
    [...jobs.values()].filter((job) => job !== "unreadable");

  /** The Job that is under way, or else a new one for the issue that was labelled first. */
  async function nextJob(config: RepoConfig): Promise<[JobState, ListedIssue] | undefined> {
    const query = new URLSearchParams({
      state: "open",
      labels: config.entryLabel,
      per_page: "100",
    });
    const issues = await github.pollList<ListedIssue>(`${github.repoPath}/issues?${query}`);
    const labelled = new Set(issues.map((issue) => issue.number));
    const jobs = localJobs();
    const local = readable(jobs);
    const listed = (job: JobState) => labelled.has(job.issue);
    // Every answer is taken before anything is sent: a limit that GitHub puts on sending holds up
    // none. The Gates have their terminals by now.
    await forEach(local, (job) => takeAnswer(job, listed(job), config));
    await forEach(local, (job) => endHold(job, listed(job), config));
    await forEach(local, send);
    const open: [JobState, ListedIssue][] = [];
    const ready: ListedIssue[] = [];
    for (const issue of issues) {
      if (issue.pull_request) continue;
      const subject = `#${issue.number}`;
      const job = jobs.get(issue.number);
      if (job === "unreadable") continue;
      if (job) {
        if (job.gate) note(subject, `#${issue.number} waits for your answer at a Gate`);
        else if (job.hold) note(subject, `#${issue.number} is on Hold`);
        else if (job.status === "open") open.push([job, issue]);
        else note(subject, `#${issue.number}: its Job is ${job.status}`);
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
    // Jobs that have been answered may be under way beside one that waits for a later attempt.
    // Those that can run now go in the order of their labels.
    if (open.length > 1) {
      const at = new Map<number, number>();
      for (const [, { number, created_at }] of open) {
        at.set(number, await labelledAt(number, config.entryLabel, created_at));
      }
      open.sort(([a], [b]) => (at.get(a.issue) ?? 0) - (at.get(b.issue) ?? 0) || a.issue - b.issue);
    }
    const due = open.find(([job]) => job.notBefore === undefined || clock.now() >= job.notBefore);
    if (due ?? open[0]) return due ?? open[0];
    const queue: { issue: ListedIssue; at: number }[] = [];
    for (const issue of ready) {
      queue.push({
        issue,
        at: await labelledAt(issue.number, config.entryLabel, issue.created_at),
      });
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
      // Before GitHub is asked anything, which a limit may refuse for a long time.
      await forEach(readable(localJobs()), showGate);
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
        outbox: jobOutbox(job),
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

  /** The Gates whose answer has ended a wait, so that no answer ends a second one. */
  const answered = new Set<string>();

  /** Sleeps until the next poll is due, or until an open Gate gets its answer. */
  async function rest(wait: number): Promise<void> {
    const until = clock.now() + wait;
    const gates = [...localJobs().values()].flatMap((job) =>
      job !== "unreadable" && job.gate ? [{ issue: job.issue, id: job.gate.id }] : [],
    );
    while (!signal.aborted && clock.now() < until) {
      const left = until - clock.now();
      await clock.sleep(gates.length > 0 ? Math.min(ANSWER_CHECK_MS, left) : left, signal);
      const gate = gates.find(
        ({ issue, id }) => !answered.has(id) && readAnswer(configDir, issue, id),
      );
      if (gate) {
        answered.add(gate.id);
        return;
      }
    }
  }

  const unlock = await lockRouter(configDir);
  try {
    log(`watching ${policy.repository} every ${policy.pollMs / 1000} s`);
    while (!signal.aborted) {
      let wait = policy.pollMs;
      let failed = false;
      try {
        await poll();
        said.delete("error");
      } catch (error) {
        // Nothing is lost: the Job's state says where to go on.
        note("error", `${explain(error)}; trying again later`);
        failed = true;
        wait = Math.max(wait, askedWait(error, clock.now()));
      }
      // After a failure no answer cuts the wait short: GitHub may have asked for it.
      if (signal.aborted) break;
      if (failed) await clock.sleep(wait, signal);
      else await rest(wait);
    }
    log("stopped");
  } finally {
    unlock();
  }
}
