/**
 * The Router: polls GitHub and runs the Jobs through their Stages, a few Stages at a time; it goes
 * on polling while they run. It holds no LLM. It reads GitHub with a token that can only read; the
 * Outbox is its only way to write.
 *
 * While a Stage runs, its Job's state belongs to that Stage: a poll does not load it. What ends a
 * Stage from outside, `maromflow stop` or a closed issue, aborts it; the Job's state is changed
 * once the Stage has ended.
 */

import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { answers } from "../doctor/host.ts";
import { type Places, places } from "../doctor/options.ts";
import { blocks, problem, type Result, show } from "../doctor/result.ts";
import { runChecks } from "../doctor/run.ts";
import { readAnswer } from "../gate/answer.ts";
import { removeDrafts } from "../gate/drafts.ts";
import { createGitHubClient, GitHubError, readPrivateKey } from "../outbox/github.ts";
import { createOutbox } from "../outbox/index.ts";
import { type AgentName, readPolicy, settingsPrint } from "../settings/policy.ts";
import type { RepoConfig } from "../settings/repo-config.ts";
import { type Agent, claudeAgent, claudeLocalAgent } from "../worker/agent.ts";
import { orcaRunning } from "../worker/orca.ts";
import { killStage } from "../worker/process-tree.ts";
import { hostMatches } from "../worker/sandbox.ts";
import { endLeftovers } from "../worker/script.ts";
import { readSession } from "../worker/session.ts";
import { applyAnswer } from "./answered.ts";
import { baseBranches } from "./base.ts";
import { dropBlocked, saveBlocked } from "./blocked.ts";
import type { Issue } from "./brief.ts";
import { cleanUp } from "./cleanup.ts";
import { type Clock, systemClock } from "./clock.ts";
import { askedWait, explain, isRateLimit, isTokenError } from "./errors.ts";
import { dropFolders } from "./folders.ts";
import { closeGate, keepTerminal, resume } from "./gate.ts";
import { advanceJob, type Turn } from "./job.ts";
import { record } from "./ledger.ts";
import { lockRouter, SecondRouter } from "./lock.ts";
import { closeNotice } from "./notice.ts";
import { createPace } from "./pace.ts";
import { rebuild } from "./rebuild.ts";
import { serial } from "./serial.ts";
import { branchName, choose, isWorkerStage, publicText, type StageContext } from "./stages.ts";
import {
  draftsOf,
  type JobState,
  jobDir,
  jobNumbers,
  readJob,
  type StageName,
  saveJob,
} from "./state.ts";
import { applyStop, stopRequested } from "./stop.ts";
import { sendUnsent } from "./unsent.ts";
import { dropJob, isIdle, look, tidy } from "./watch.ts";

/** How often the answer of an open Gate is looked for. Only the disk is read. */
const ANSWER_CHECK_MS = 2000;
/** How often a request of `maromflow stop` is looked for, in real time, whatever the Router does. */
const STOP_CHECK_MS = 500;

export interface RouterOptions {
  configDir: string;
  signal: AbortSignal;
  log?: (line: string) => void;
  /** The rest is for tests; the command passes none of it. */
  clock?: Clock;
  agent?: Agent;
  /** The program that claude-local runs; its server is the Policy's. */
  localProgram?: { bin?: string; readPaths?: string[] };
  apiUrl?: string;
  gitUrl?: string;
  orcaBin?: string;
  /** The checks of `doctor`, before any Stage starts: where they look, or `false` for none. */
  checks?: Partial<Places> | false;
  workerPollMs?: number;
  scriptLauncher?: string;
}

type ListedIssue = Issue & {
  created_at: string;
  pull_request?: object;
  labels?: { name: string }[];
  parent_issue_url?: string | null;
  sub_issues_summary?: { total: number };
  issue_dependencies_summary?: { blocked_by: number };
};

type IssueEvent = { event: string; created_at: string; label?: { name: string } };

/** With these GitHub says that an issue is transferred or deleted. */
const GONE = [301, 404, 410];
/** One such answer can be a fault of GitHub's: this many full polls in a row must say it. */
const GONE_POLLS = 2;

/** A Stage that runs, and which of the numbers of the Policy it counts for. */
interface Running {
  stage: StageName;
  /** Of a Stage that a Worker does. */
  agent: AgentName | undefined;
  /** Ends this Stage and no other. */
  end: AbortController;
  done: Promise<void>;
  /** The folder of a Stage whose Worker an earlier Router started, until it is taken up. */
  resume?: string | undefined;
}

/** Runs until `signal` aborts. Throws only before the first poll, for wrong settings. */
export async function runRouter(options: RouterOptions): Promise<void> {
  const { configDir, signal } = options;
  const log = options.log ?? ((line) => process.stderr.write(`maromflow: ${line}\n`));
  const clock = options.clock ?? systemClock;
  const agent = options.agent ?? claudeAgent();
  const orcaBin = options.orcaBin ?? process.env.ORCA_CLI_COMMAND ?? "orca";
  const apiUrl = options.apiUrl ?? "https://api.github.com";
  const gitUrl = options.gitUrl ?? "https://github.com";
  // A Policy that cannot be read or is invalid ends the start. What it names may be repaired
  // while the Router waits.
  let policy = readPolicy(configDir, { files: false });
  let agents: StageContext["agents"];
  let outbox: ReturnType<typeof createOutbox>;
  let github: ReturnType<typeof createGitHubClient>;
  let base: ReturnType<typeof baseBranches>;
  /** The print of the settings that are held; none until they could be used. */
  let loaded: string | undefined;

  /** Reads all that is held of the settings. Throws, and changes nothing, when they cannot be used. */
  function load(): void {
    const print = settingsPrint(configDir);
    const next = readPolicy(configDir);
    const local =
      next.claudeLocal && claudeLocalAgent({ ...next.claudeLocal, ...options.localProgram });
    // Checks the URLs and the App's key before anything is sent anywhere.
    const made = createOutbox({
      ...next.app,
      repository: next.repository,
      owner: next.owner,
      apiUrl,
      gitUrl,
    });
    const [owner = "", name = ""] = next.repository.split("/");
    github = createGitHubClient(
      apiUrl,
      { ...next.app, key: readPrivateKey(next.app.keyFile) },
      { owner, name },
      {
        contents: "read",
        issues: "read",
        pull_requests: "read",
        // CI of the pull requests, and the logs of what failed.
        actions: "read",
        checks: "read",
        statuses: "read",
      },
    );
    policy = next;
    outbox = made;
    agents = { claude: agent, ...(local && { "claude-local": local }) };
    base = baseBranches(github, next.checkout, `${gitUrl}/${next.repository}.git`);
    loaded = print;
  }
  const where =
    options.checks === false
      ? undefined
      : places({
          apiUrl,
          webUrl: gitUrl,
          orcaBin,
          scriptLauncher: options.scriptLauncher,
          ...options.checks,
        });
  /** Until every check has passed once, no Job and no Stage starts. */
  let cleared = where === undefined;
  let warned = false;
  const worktrees = serial();

  /** What was said about each subject, so that a poll does not say it again. */
  const said = new Map<string, string>();
  const note = (subject: string, line: string) => {
    if (said.get(subject) !== line) log(line);
    said.set(subject, line);
  };

  let entryLabel: string | undefined;

  async function repoConfig(): Promise<RepoConfig> {
    const config = await base.repoConfig();
    const [host = "", port = "443"] = agent.api.host.split(":");
    if (config.allowedHosts.some((pattern) => hostMatches(pattern, host, Number(port)))) {
      throw new Error(`"allowedHosts" of the Repo config cannot hold ${agent.api.host}`);
    }
    entryLabel = config.entryLabel;
    return config;
  }

  /** What happened to the label on the issue, oldest first. */
  async function labelEvents(issue: number, label: string): Promise<IssueEvent[]> {
    const events = await github.pollList<IssueEvent>(
      `${github.repoPath}/issues/${issue}/events?per_page=100`,
    );
    return events.filter((event) => event.label?.name.toLowerCase() === label.toLowerCase());
  }

  const lastLabelled = (events: IssueEvent[], createdAt?: string) =>
    Date.parse(
      events.findLast(({ event }) => event === "labeled")?.created_at ??
        createdAt ??
        "1970-01-01T00:00:00Z",
    );

  /** When the entry label was last put on the issue. */
  const labelledAt = async (issue: number, label: string, createdAt?: string) =>
    lastLabelled(await labelEvents(issue, label), createdAt);

  const jobOutbox = (job: JobState) =>
    outbox.job({
      id: String(job.issue),
      issue: job.issue,
      branch: job.branch,
      base: job.base,
      repoDir: policy.checkout,
    });

  /** Does what the answer of the Job's Gate asks, when it has one. `listed`: see `Taking`. */
  async function takeAnswer(job: JobState, listed: boolean, config: RepoConfig): Promise<void> {
    const { gate } = job;
    const answer = gate && readAnswer(configDir, job.issue, gate);
    if (!gate || !answer) return;
    // Asked before anything changes: without it the answer is taken at a later poll.
    const at = answer.answer === "hold" ? await labelledAt(job.issue, config.entryLabel) : 0;
    const idle = applyAnswer({
      configDir,
      job,
      gate,
      answer,
      labelledAt: at,
      entryLabel: config.entryLabel,
      listed,
      forIssue: (text) => publicText(text, { configDir, policy }),
    });
    if (idle) log(`#${job.issue}: ${idle}`);
    // Saved before the answer is removed, so that a stop in between loses nothing.
    saveJob(configDir, job);
    await closeGate(orcaBin, configDir, policy.checkout, job.issue, gate);
    // The drafts stay only while the Job may open this Gate again.
    if (!job.hold) await removeDrafts(draftsOf(gate));
    if (job.status === "stopped") {
      await closeNotice({ orcaBin, configDir, policy }, job);
      await dropFolders({ configDir, log }, job);
    }
    log(`#${job.issue}: the Gate was answered: ${answer.answer}`);
    if (job.hold) log(`#${job.issue}: on Hold: answered at a Gate`);
  }

  /** Goes on with a Job on Hold whose issue got the entry label anew. */
  async function endHold(job: JobState, listed: boolean, config: RepoConfig): Promise<void> {
    const { hold } = job;
    if (!hold || hold.labelledAt === undefined || !listed) return;
    // Only a label put on anew counts: one whose removal has not gone through resumes nothing.
    if ((await labelledAt(job.issue, config.entryLabel)) <= hold.labelledAt) return;
    job.unsent = job.unsent?.filter((write) => !("unlabel" in write)) ?? [];
    if (hold.gate) job.gate = hold.gate;
    // Of a label or a stop the Job goes on where it was, with its counts.
    else if (hold.retry ?? hold.by === undefined) resume(job, hold.stage);
    delete job.hold;
    saveJob(configDir, job);
    log(`#${job.issue}: the label is back; the Job goes on`);
    // A Gate that the Hold put away is shown again at once.
    await showGate(job);
  }

  const send = (job: JobState) =>
    sendUnsent({ configDir, outbox: jobOutbox(job), clock, pollMs: policy.pollMs, log }, job);

  async function showGate(job: JobState): Promise<void> {
    if (await keepTerminal(orcaBin, configDir, policy.checkout, job)) saveJob(configDir, job);
  }

  /** After a `maromflow stop`: the label comes off, and only one put on anew counts. */
  async function settleStop(job: JobState, config: RepoConfig): Promise<void> {
    const { hold } = job;
    if (hold?.by !== "stop" || hold.labelledAt !== undefined) return;
    hold.labelledAt = await labelledAt(job.issue, config.entryLabel);
    hold.label = config.entryLabel;
    job.unsent = [...(job.unsent ?? []), { unlabel: config.entryLabel }];
    saveJob(configDir, job);
  }

  /** The label was removed: the Job is on Hold until it is put on again. */
  async function holdByLabel(job: JobState, config: RepoConfig): Promise<void> {
    if (job.gate || job.hold) return;
    const events = await labelEvents(job.issue, config.entryLabel);
    // Only when GitHub says that it was taken off: the list of issues can lag behind.
    if (events.at(-1)?.event !== "unlabeled") return;
    const { stage } = job;
    const label = config.entryLabel;
    job.hold = { stage, by: "label", labelledAt: lastLabelled(events), label };
    saveJob(configDir, job);
    log(`#${job.issue}: on Hold: the \`${label}\` label was removed`);
  }

  /** The issue as it is now, or that it is closed or gone. An outage or a refusal is thrown. */
  async function issueNow(number: number): Promise<ListedIssue | "closed" | "gone"> {
    try {
      const issue = await github.poll<ListedIssue & { state: string }>(
        `${github.repoPath}/issues/${number}`,
      );
      return issue.state === "closed" ? "closed" : issue;
    } catch (error) {
      if (error instanceof GitHubError && GONE.includes(error.status)) return "gone";
      throw error;
    }
  }

  /**
   * Runs `step` for each Job. One Job's trouble holds up no other; a limit on everything is thrown,
   * once every Job has had its turn.
   */
  async function forEach<T extends { issue: number }>(
    jobs: T[],
    step: (job: T) => Promise<void>,
  ): Promise<void> {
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

  const running = new Map<number, Running>();
  /** Jobs that go on at a later poll, not as soon as a slot is free. */
  const parked = new Set<number>();
  /** Until then nothing is sent and nothing is started: GitHub, or a setting, asked for it. */
  let heldUntil = 0;
  const held = () => clock.now() < heldUntil;
  /** Aborted to have the Router look again at once, as when a Stage has ended. */
  let wake = new AbortController();

  function holdAll(error: unknown): void {
    // Nothing is lost: the Job's state says where to go on.
    note("error", `${explain(error)}; trying again later`);
    const wait = Math.max(policy.pollMs, askedWait(error, clock.now()));
    heldUntil = Math.max(heldUntil, clock.now() + wait);
  }

  type Found = JobState | "unreadable" | "running";

  /**
   * The Jobs on this machine. One whose state cannot be read is left out, never started anew; of
   * one whose Stage runs there is no second copy.
   */
  function localJobs(): Map<number, Found> {
    const jobs = new Map<number, Found>();
    for (const number of jobNumbers(configDir)) {
      if (running.has(number)) {
        jobs.set(number, "running");
        continue;
      }
      try {
        const job = readJob(configDir, number);
        if (job) jobs.set(number, job);
      } catch (error) {
        const how = "Repair the file, or delete it: the Job is then rebuilt from what is on GitHub";
        note(`#${number}`, `${(error as Error).message}; #${number} is skipped. ${how}`);
        jobs.set(number, "unreadable");
      }
    }
    return jobs;
  }

  const readable = (jobs: Map<number, Found>) =>
    [...jobs.values()].filter((job) => typeof job !== "string");

  const watchContext = (job: JobState, config: RepoConfig) => ({
    configDir,
    policy,
    config,
    github,
    base,
    outbox: jobOutbox(job),
    orcaBin,
    log,
    now: () => clock.now(),
  });

  /** For how many full polls in a row GitHub has said that a Job's issue is gone. */
  const missed = new Map<number, number>();

  /** Whether an issue that was not found now is to count as gone. */
  async function isGone(number: number, full: boolean): Promise<boolean> {
    if (!full) return false;
    const times = (missed.get(number) ?? 0) + 1;
    missed.set(number, times);
    if (times < GONE_POLLS) return false;
    // A repository that does not answer says nothing about one issue of it.
    await github.request("GET", github.repoPath);
    return true;
  }

  /**
   * Of the open Jobs whose issue is not in the list, which costs a request each: one that is closed
   * or gone is dropped, and one whose label was removed is on Hold.
   */
  async function lookUnlisted(
    config: RepoConfig,
    jobs: Map<number, Found>,
    labelled: Set<number>,
    full: boolean,
  ): Promise<void> {
    for (const number of labelled) missed.delete(number);
    const unlisted = [...jobs]
      .filter(([number, job]) => {
        if (labelled.has(number) || job === "unreadable") return false;
        return job === "running" || job.status === "open";
      })
      .map(([issue, job]) => ({ issue, job }));
    await forEach(unlisted, async ({ issue: number, job }) => {
      const issue = await issueNow(number).catch((error) => {
        missed.delete(number);
        throw error;
      });
      if (issue !== "gone") missed.delete(number);
      else if (!(await isGone(number, full))) return;
      const over = typeof issue === "string";
      // The Stage ends at once. Its Job is dealt with at the next poll, which its end brings on.
      if (job === "running") {
        if (over) running.get(number)?.end.abort();
        return;
      }
      if (typeof job === "string") return;
      if (typeof issue === "string") {
        return dropJob(watchContext(job, config), job, issue === "gone");
      }
      const label = config.entryLabel.toLowerCase();
      if (issue.labels?.some(({ name }) => name.toLowerCase() === label)) return;
      // For `status`, also when GitHub has no event of it and so no Hold follows.
      if (job.unlabelled !== config.entryLabel) {
        job.unlabelled = config.entryLabel;
        saveJob(configDir, job);
      }
      await holdByLabel(job, config);
    });
  }

  /** Issues that GitHub has no trace of a Job of: asked once, until the Job is here. */
  const untraced = new Set<number>();

  /**
   * Rebuilds the Jobs of labelled issues whose local state is gone, into `jobs`, and those whose
   * rebuild is to be made anew.
   */
  async function rebuildLost(config: RepoConfig, issues: ListedIssue[], jobs: Map<number, Found>) {
    const context = {
      configDir,
      policy,
      config,
      github,
      base,
      worktrees,
      orcaBin,
      log,
      now: () => clock.now(),
    };
    for (const number of jobs.keys()) untraced.delete(number);
    const again = (number: number) => {
      const job = jobs.get(number);
      const open = typeof job === "object" && job.status === "open" && !job.gate && !job.hold;
      return open && job.rebuildAgain ? job : undefined;
    };
    const unknown = issues.filter(
      ({ number, pull_request, parent_issue_url }) =>
        again(number) !== undefined ||
        (!pull_request && !parent_issue_url && !jobs.has(number) && !untraced.has(number)),
    );
    await forEach(
      unknown.map((found) => ({ issue: found.number, found })),
      async ({ issue: number, found }) => {
        const old = again(number);
        try {
          let job = await rebuild(context, found);
          if (old) {
            const { unsent = [], tried } = old;
            if (job) {
              job.unsent = [...unsent, ...(job.unsent ?? [])];
              if (tried) job.tried = tried;
              // The object stays: this poll holds it. Only now: until here it is to be rebuilt.
              for (const key of Object.keys(old)) delete old[key as keyof JobState];
              job = Object.assign(old, job);
            } else {
              delete old.rebuildAgain;
              job = old;
            }
          }
          if (!job) {
            untraced.add(number);
            return;
          }
          saveJob(configDir, job);
          jobs.set(number, job);
          // A Gate that the rebuild opened has its terminal at once.
          await showGate(job);
        } catch (error) {
          // Without GitHub's word the issue is not new: it waits, and is asked about again.
          jobs.set(number, "unreadable");
          throw error;
        }
      },
    );
  }

  /** The labelled issues, once the answers, Holds, looks and writes of their Jobs are dealt with. */
  async function survey(config: RepoConfig, watch: boolean) {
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
    for (const issue of issues) {
      const job = jobs.get(issue.number);
      const title = issue.title.slice(0, 200);
      if (typeof job !== "object" || (job.title === title && !job.unlabelled)) continue;
      job.title = title;
      delete job.unlabelled;
      saveJob(configDir, job);
    }
    await forEach(local, (job) => tidy(watchContext(job, config), job));
    await lookUnlisted(config, jobs, labelled, watch);
    // Every answer is taken before anything is sent: a limit that GitHub puts on sending holds up
    // none. The Gates have their terminals by now.
    await forEach(local, (job) => takeAnswer(job, listed(job), config));
    await forEach(local, (job) => settleStop(job, config));
    await forEach(local, (job) => endHold(job, listed(job), config));
    // A rebuild makes a worktree: not while a check fails.
    if (cleared) await rebuildLost(config, issues, jobs);
    if (watch) {
      const watched = local.filter(
        (job) => job.watch && job.status === "open" && !job.rebuildAgain,
      );
      await forEach(watched, async (job) => {
        await look(watchContext(job, config), job, listed(job));
        // A Gate that the look opened has its terminal at once.
        await showGate(job);
      });
    }
    await forEach(local, send);
    if (watch) {
      const cleaning = { configDir, checkout: policy.checkout, orcaBin, base, worktrees, log };
      await forEach(local, (job) => cleanUp(cleaning, job));
    }
    const open: [JobState, ListedIssue][] = [];
    const ready: ListedIssue[] = [];
    for (const issue of issues) {
      if (issue.pull_request) continue;
      const subject = `#${issue.number}`;
      const job = jobs.get(issue.number);
      if (job === "unreadable" || job === "running") continue;
      if (job) {
        if (job.gate) note(subject, `#${issue.number} waits for your answer at a Gate`);
        else if (job.hold) note(subject, `#${issue.number} is on Hold`);
        else if (job.status === "open" && !isIdle(job)) {
          if (!parked.has(job.issue)) open.push([job, issue]);
        } else if (job.status === "open")
          note(subject, `#${issue.number}: its pull request is watched`);
        else note(subject, `#${issue.number}: its Job is ${job.status}`);
        continue;
      }
      if (issue.parent_issue_url) {
        note(subject, `#${issue.number} is a child ticket; its label starts nothing`);
      } else if (issue.issue_dependencies_summary?.blocked_by) {
        note(subject, `#${issue.number} waits: it is blocked by an open issue`);
      } else {
        ready.push(issue);
      }
    }
    return { open, ready, issues };
  }

  /** In the order in which the entry label was put on the issues. */
  async function byLabel<T>(config: RepoConfig, items: T[], issueOf: (item: T) => ListedIssue) {
    if (items.length < 2) return items;
    const at = new Map<T, number>();
    for (const item of items) {
      const { number, created_at } = issueOf(item);
      at.set(item, await labelledAt(number, config.entryLabel, created_at));
    }
    return items.sort(
      (a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0) || issueOf(a).number - issueOf(b).number,
    );
  }

  // What the settings give is read when it is used: a Worker that is watched over a change of them
  // ends with the new ones.
  const contextOf = (job: JobState, issue: ListedIssue, config: RepoConfig) => ({
    configDir,
    get policy() {
      return policy;
    },
    config,
    readConfig: repoConfig,
    get github() {
      return github;
    },
    get base() {
      return base;
    },
    get outbox() {
      return jobOutbox(job);
    },
    issue,
    get agents() {
      return agents;
    },
    worktrees,
    orcaBin,
    workerPollMs: options.workerPollMs,
    scriptLauncher: options.scriptLauncher,
    signal,
    log,
    now: () => clock.now(),
    onStatus: (_text: string) => {},
  });

  /** Said once, not for every attempt. */
  const ledgerFailed = (error: unknown) =>
    note("ledger", `the Ledger cannot be written: ${explain(error)}`);

  const turn = (more: Partial<Turn>): Turn => ({
    run: false,
    held,
    limitHit: () => pace.limitHit(),
    ledgerFailed,
    serverDown: async () => false,
    ...more,
  });

  /**
   * Starts the Job's next Stage, if the numbers of the Policy and the limits of the subscription
   * let it. One that is not started is asked about again at the next poll.
   */
  async function start(job: JobState, issue: ListedIssue, config: RepoConfig): Promise<void> {
    const { limits } = policy;
    if (signal.aborted || !cleared || running.size >= limits.stages) return;
    // A request that came during this poll: the Job is put on Hold first.
    if (stopRequested(configDir, job.issue)) return;
    const { stage } = job;
    const labels = (issue.labels ?? []).map(({ name }) => name);
    const choice = isWorkerStage(stage) ? choose(policy, job, stage, labels) : undefined;
    const agent = choice && !("kind" in choice) ? (choice.agent ?? "claude") : undefined;
    // For `status`: what the next Stage waits for depends on it.
    if (job.agent !== agent) {
      if (agent) job.agent = agent;
      else delete job.agent;
      saveJob(configDir, job);
    }
    const count = (match: (other: Running) => boolean) =>
      [...running.values()].filter(match).length;
    if (stage === "verify" && count((other) => other.stage === stage) >= limits.verifyStages) {
      return;
    }
    if (agent === "claude-local") {
      const url = policy.claudeLocal?.url ?? "";
      if (count((other) => other.agent === agent) >= limits.claudeLocalStages) return;
      if (!(await answers(url))) {
        note("claude-local", `claude-local: nothing answers at ${url}; its Stages wait`);
        return;
      }
      said.delete("claude-local");
    }
    if (agent === "claude") {
      if (pace.stop()) return;
      // Until a status line has told of the limits, one Worker finds out.
      if (!pace.hasReading() && count((other) => other.agent === agent) > 0) return;
    }
    const entry: Running = { stage, agent, end: new AbortController(), done: Promise.resolve() };
    advance(job, issue, config, entry, { ...(choice && { choice }) });
  }

  /** Runs the Job's Stage, or takes it up, beside the polls. */
  function advance(
    job: JobState,
    issue: ListedIssue,
    config: RepoConfig,
    entry: Running,
    more: { choice?: NonNullable<StageContext["choice"]>; resume?: string },
  ): void {
    const { agent, end } = entry;
    const url = policy.claudeLocal?.url ?? "";
    const serverDown = async () => agent === "claude-local" && !(await answers(url));
    // Not spread: that would fix what the settings give.
    const context = Object.assign(contextOf(job, issue, config), {
      signal: AbortSignal.any([signal, end.signal]),
      ...more,
      ...(agent === "claude" && {
        onStatus(text: string) {
          // The first reading may let another Worker start.
          if (pace.read(text)) wake.abort();
        },
      }),
    });
    entry.done = advanceJob(context, job, clock, turn({ run: true, serverDown }))
      .then(
        (result) => {
          if (result === "wait") parked.add(job.issue);
        },
        (error) => {
          if (isRateLimit(error) || isTokenError(error)) return holdAll(error);
          parked.add(job.issue);
          note(`job ${job.issue}`, `#${job.issue}: ${explain(error)}; trying again later`);
        },
      )
      .finally(() => {
        // Not taken up after all: its Worker is still to be.
        if (more.resume !== undefined && job.running) entry.resume = more.resume;
        else running.delete(job.issue);
        wake.abort();
      });
    running.set(job.issue, entry);
  }

  /**
   * Ends what a Router that stopped dead left of a Stage that has no Worker to take up, and writes
   * the Ledger entry it did not get to write. The Stage starts again.
   */
  async function recordLost(job: JobState): Promise<void> {
    const stages = join(jobDir(configDir, job.issue), "stages");
    if (existsSync(stages)) {
      if (!(await endLeftovers(realpathSync(stages)))) {
        log(`#${job.issue}: processes of an earlier Stage did not end`);
      }
      await dropFolders({ configDir, log }, job, true);
    }
    const lost = job.running as NonNullable<JobState["running"]>;
    try {
      record(configDir, job.issue, lost, "killed", undefined, clock.now());
    } catch (error) {
      ledgerFailed(error);
    }
    delete job.running;
    saveJob(configDir, job);
  }

  /**
   * Looks at the attempts that no Stage of this Router runs: a Worker that an earlier Router started
   * counts as running from here on, and is taken up once its issue has been looked at.
   */
  async function adopt(): Promise<void> {
    for (const job of readable(localJobs())) {
      const { running: lost } = job;
      if (!lost) continue;
      const worker = lost.worker;
      // An agent that the Policy no longer has cannot be watched: its Worker is ended.
      const known = worker && agents[worker.agent] !== undefined;
      if (!worker || !known || job.status !== "open" || !readSession(worker.stageDir)) {
        await recordLost(job);
        continue;
      }
      running.set(job.issue, {
        stage: lost.stage,
        agent: worker.agent,
        end: new AbortController(),
        done: Promise.resolve(),
        resume: worker.stageDir,
      });
    }
  }

  /** Takes up the adopted Workers. One whose issue is closed or gone is ended at once. */
  async function takeUp(config: RepoConfig, issues: ListedIssue[]): Promise<void> {
    const waiting = [...running].flatMap(([issue, entry]) =>
      entry.resume === undefined || parked.has(issue) ? [] : [{ issue, entry }],
    );
    await forEach(waiting, async ({ issue: number, entry }) => {
      const job = readJob(configDir, number);
      const { resume } = entry;
      if (!job?.running || resume === undefined) {
        running.delete(number);
        return;
      }
      let issue = issues.find((one) => one.number === number) ?? (await issueNow(number));
      // One answer that it is gone ends no Worker: `lookUnlisted` asks again.
      if (issue === "closed") entry.end.abort();
      if (typeof issue === "string") {
        issue = { number, title: job.title ?? "", body: "", created_at: "" };
      }
      // A stop may have come meanwhile, which takes the entry away.
      if (running.get(number) !== entry) return;
      delete entry.resume;
      advance(job, issue, config, entry, { resume });
    });
  }

  /** Says, once for each change of it, why no Stage starts. */
  function sayBlocked(results: Result[]): void {
    // Problems first: what is only not checked often hangs on them.
    const problems = results.filter(({ state }) => state === "problem");
    const shown = problems.length > 0 ? problems : results;
    note("checks", `no Stage starts while this is so:\n${shown.map(show).join("\n")}`);
    saveBlocked(configDir, shown);
  }

  const checks = async () =>
    where ? await runChecks(configDir, where, { service: false }) : ([] as Result[]);

  /** Runs the checks of `doctor`, and takes up what was changed while the Router waited. */
  async function check(): Promise<void> {
    if (!where) return;
    const results = await checks();
    if (settingsPrint(configDir) !== loaded) {
      // What is now read is checked in turn.
      if (await reload()) return check();
      return unusable();
    }
    if (!warned) {
      for (const one of results) if (one.state === "warning") log(show(one));
      warned = true;
    }
    const wrong = results.filter(blocks);
    if (wrong.length > 0) return sayBlocked(wrong);
    if (said.has("checks")) log("the checks pass; going on");
    said.delete("checks");
    cleared = true;
    dropBlocked(configDir);
  }

  /** Why the settings could last not be used. */
  let refused = "";

  async function unusable(): Promise<void> {
    const wrong = (await checks()).filter(blocks);
    const own = problem(refused, "Repair it: the Router goes on by itself.");
    sayBlocked(wrong.length > 0 ? wrong : [own]);
  }

  let unlock: (() => void) | undefined;
  let lockedFor = "";

  /** The locks of the checkout and the repository that the settings name now. */
  async function lock(): Promise<void> {
    const target = [policy.checkout, policy.repository, existsSync(policy.checkout)].join("\0");
    if (target === lockedFor) return;
    unlock?.();
    unlock = undefined;
    lockedFor = "";
    unlock = await lockRouter(configDir, policy.checkout, {
      api: apiUrl,
      repository: policy.repository,
    });
    lockedFor = target;
  }

  let pace: ReturnType<typeof createPace>;

  /**
   * Takes up the settings as they are now, in place of any held before. The Stages that run, and
   * the Workers still to be taken up, stay. False when they cannot be used.
   */
  async function reload(): Promise<boolean> {
    try {
      load();
    } catch (error) {
      refused = explain(error);
      return false;
    }
    await lock();
    pace = createPace({
      configDir,
      limits: policy.limits,
      limitWaitMs: policy.limitWaitMs,
      now: () => clock.now(),
      log,
    });
    entryLabel = undefined;
    for (const known of [untraced, missed, parked]) known.clear();
    log(`watching ${policy.repository} every ${policy.pollMs / 1000} s`);
    return true;
  }

  /** One poll: what needs no Stage is done, and then the free slots are filled. */
  async function poll(watch: boolean): Promise<void> {
    await adopt();
    if (!(await orcaRunning(orcaBin))) {
      note("orca", "Orca is closed; waiting for it");
      // A Worker needs no Orca to be watched: by its processes and files.
      if ([...running.values()].some(({ resume }) => resume !== undefined)) {
        await takeUp(await repoConfig(), []);
      }
      return;
    }
    if (said.has("orca")) log("Orca is back");
    said.delete("orca");
    // Before GitHub is asked anything, which a limit may refuse for a long time.
    await forEach(readable(localJobs()), showGate);
    pace.stop();
    if (!cleared && watch) {
      // Whatever goes wrong here, the Jobs that are under way are still looked after.
      try {
        await check();
      } catch (error) {
        if (error instanceof SecondRouter || isRateLimit(error)) throw error;
        note("check", `the checks could not be made: ${explain(error)}`);
      }
    }
    if (cleared) return work(watch);
    // Workers of an earlier Router are watched on as far as GitHub and the Repo config can be
    // read; else they are taken up after the repair. Their own time limit holds meanwhile.
    try {
      if ([...running.values()].some(({ resume }) => resume !== undefined)) {
        await takeUp(await repoConfig(), []);
      }
      await work(watch);
    } catch (error) {
      if (isRateLimit(error)) throw error;
      // The checks may not explain it.
      note("blocked", explain(error));
    }
  }

  /** The part of a poll that reads GitHub. */
  async function work(watch: boolean): Promise<void> {
    const config = await repoConfig();
    const { open, ready, issues } = await survey(config, watch);
    await takeUp(config, issues);

    const issueOf = new Map(open.map(([job, issue]) => [job, issue]));
    const due: [JobState, ListedIssue][] = [];
    await forEach([...issueOf.keys()], async (job) => {
      const issue = issueOf.get(job) as ListedIssue;
      const result = await advanceJob(contextOf(job, issue, config), job, clock, turn({}));
      if (result === "ready") due.push([job, issue]);
      else if (result === "wait") parked.add(job.issue);
      await send(job);
      await showGate(job);
    });

    // A free slot goes to a Job that is under way before a new one.
    for (const [job, issue] of await byLabel(config, due, ([, issue]) => issue)) {
      await start(job, issue, config);
    }
    if (!cleared || running.size >= policy.limits.stages) return;
    for (const issue of await byLabel(config, ready, (issue) => issue)) {
      if (signal.aborted || running.size >= policy.limits.stages) return;
      // A Stage that ended since the survey: its Job is due first, which the next poll sees.
      if (wake.signal.aborted) return;
      const job: JobState = {
        issue: issue.number,
        title: issue.title.slice(0, 200),
        branch: branchName(issue),
        base: config.baseBranch,
        status: "open",
        stage: "prepare",
        attempt: 0,
        failures: 0,
      };
      saveJob(configDir, job);
      await start(job, issue, config);
    }
  }

  /** The Gates whose answer has ended a wait, so that no answer ends a second one. */
  const answered = new Set<string>();

  /**
   * Sleeps until the next poll is due or an open Gate gets its answer ("poll"), or until a Stage
   * ends ("stage"), after which no pull request is looked at.
   */
  async function rest(next: number): Promise<"poll" | "stage"> {
    const gates = readable(localJobs()).flatMap((job) =>
      job.gate ? [{ issue: job.issue, gate: job.gate }] : [],
    );
    while (!signal.aborted) {
      const left = next - clock.now();
      // Before the Stages, so that ones that end often cannot put the poll off.
      if (left <= 0) break;
      if (wake.signal.aborted) return "stage";
      const ms = gates.length > 0 ? Math.min(ANSWER_CHECK_MS, left) : left;
      await clock.sleep(ms, AbortSignal.any([signal, wake.signal]), running.size > 0);
      const found = gates.find(
        ({ issue, gate }) => !answered.has(gate.id) && readAnswer(configDir, issue, gate),
      );
      if (found) {
        answered.add(found.gate.id);
        break;
      }
    }
    return "poll";
  }

  /**
   * A Stage of a Job that is to stop is ended at once; otherwise the Router is woken, and puts the
   * Job on Hold before it does anything else.
   */
  function watchStops(): void {
    try {
      for (const number of jobNumbers(configDir)) {
        if (!stopRequested(configDir, number)) continue;
        const stage = running.get(number);
        if (stage && stage.resume === undefined) stage.end.abort();
        else if (!stuck.has(number)) {
          // A Worker that is not yet taken up is ended with the Job's other processes.
          running.delete(number);
          wake.abort();
        }
      }
    } catch (error) {
      note("stop", `${explain(error)}; trying again later`);
    }
  }

  /** Stops that could not be carried out: tried again at the next full poll, and not before. */
  const stuck = new Set<number>();

  async function takeStops(): Promise<void> {
    const stopping = { configDir, orcaBin, checkout: policy.checkout, entryLabel, log };
    for (const number of jobNumbers(configDir)) {
      if (running.has(number) || stuck.has(number) || !stopRequested(configDir, number)) continue;
      try {
        await applyStop(stopping, number);
        said.delete(`stop ${number}`);
      } catch (error) {
        stuck.add(number);
        note(`stop ${number}`, `#${number}: ${explain(error)}; trying to stop it again later`);
      }
    }
  }

  // Before anything is looked at: a second Router ends here.
  await lock();
  let watching: NodeJS.Timeout | undefined;
  try {
    // Of a Router that was killed.
    dropBlocked(configDir);
    watching = setInterval(watchStops, STOP_CHECK_MS);
    let next = 0;
    let full = true;
    while (!signal.aborted) {
      wake = new AbortController();
      if (full) stuck.clear();
      await takeStops();
      // Nothing can be done yet: the key, the token file or the checkout is not there to use.
      if (loaded === undefined && !(await reload())) {
        await unusable();
        if (!wake.signal.aborted) {
          const until = AbortSignal.any([signal, wake.signal]);
          await clock.sleep(policy.pollMs, until, false);
        }
        continue;
      }
      const now = clock.now();
      if (now < heldUntil) {
        // No answer and no ended Stage cuts this short.
        await forEach(readable(localJobs()), showGate);
        if (!wake.signal.aborted) {
          const until = AbortSignal.any([signal, wake.signal]);
          await clock.sleep(heldUntil - now, until, running.size > 0);
        }
        full = true;
        continue;
      }
      if (full) parked.clear();
      try {
        await poll(full);
        said.delete("error");
      } catch (error) {
        if (error instanceof SecondRouter) throw error;
        holdAll(error);
        continue;
      }
      // A poll that an ended Stage asked for does not move the next one.
      if (full) next = clock.now() + policy.pollMs;
      full = (await rest(next)) === "poll";
    }
  } finally {
    clearInterval(watching);
    // The Stages end by the same signal; the lock is held until the last of them has.
    await Promise.all([...running.values()].map(({ done }) => done));
    // A clean stop ends every Stage, also one whose Worker was not yet taken up.
    await Promise.all([...running.values()].map(({ resume }) => resume && killStage(resume)));
    dropBlocked(configDir);
    log("stopped");
    unlock?.();
  }
}
