/**
 * The Router: polls GitHub and runs the Jobs through their Stages, a few Stages at a time; it goes
 * on polling while they run. It holds no LLM. It reads GitHub with a token that can only read; the
 * Outbox is its only way to write.
 *
 * While a Stage runs, its Job's state belongs to that Stage: a poll does not load it.
 */

import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { readAnswer } from "../gate/answer.ts";
import { removeDrafts } from "../gate/drafts.ts";
import { createGitHubClient, readPrivateKey } from "../outbox/github.ts";
import { createOutbox } from "../outbox/index.ts";
import { type AgentName, readPolicy } from "../settings/policy.ts";
import type { RepoConfig } from "../settings/repo-config.ts";
import { type Agent, claudeAgent, claudeLocalAgent } from "../worker/agent.ts";
import { orcaRunning } from "../worker/orca.ts";
import { killStagesIn } from "../worker/process-tree.ts";
import { hostMatches } from "../worker/sandbox.ts";
import { applyAnswer } from "./answered.ts";
import { baseBranches } from "./base.ts";
import type { Issue } from "./brief.ts";
import { type Clock, systemClock } from "./clock.ts";
import { askedWait, explain, isRateLimit, isTokenError } from "./errors.ts";
import { dropFolders } from "./folders.ts";
import { closeGate, keepTerminal, resume } from "./gate.ts";
import { advanceJob, type Turn } from "./job.ts";
import { readLedger, record } from "./ledger.ts";
import { lockRouter } from "./lock.ts";
import { closeNotice } from "./notice.ts";
import { createPace } from "./pace.ts";
import { serial } from "./serial.ts";
import { branchName, choose, isWorkerStage, publicText, type StageContext } from "./stages.ts";
import {
  type Gate,
  type JobState,
  jobDir,
  jobNumbers,
  readJob,
  type StageName,
  saveJob,
} from "./state.ts";
import { sendUnsent } from "./unsent.ts";
import { isIdle, look } from "./watch.ts";

/** How often the answer of an open Gate is looked for. Only the disk is read. */
const ANSWER_CHECK_MS = 2000;
/** How long a server of this machine may take to answer. */
const SERVER_CHECK_MS = 5000;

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

const draftsOf = (gate: Gate) =>
  gate.kind === "outbound-text"
    ? gate.texts.map((text) => text.file)
    : gate.kind === "ticket-split"
      ? [gate.file]
      : [];

/** Whether anything answers HTTP at `url`. */
async function answers(url: string): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(SERVER_CHECK_MS);
    const response = await fetch(`${url}/v1/models`, { redirect: "manual", signal });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/** A Stage that runs, and which of the numbers of the Policy it counts for. */
interface Running {
  stage: StageName;
  /** Of a Stage that a Worker does. */
  agent: AgentName | undefined;
  done: Promise<void>;
}

/** Runs until `signal` aborts. Throws only before the first poll, for wrong settings. */
export async function runRouter(options: RouterOptions): Promise<void> {
  const { configDir, signal } = options;
  const log = options.log ?? ((line) => process.stderr.write(`maromflow: ${line}\n`));
  const clock = options.clock ?? systemClock;
  const agent = options.agent ?? claudeAgent();
  const orcaBin = options.orcaBin ?? process.env.ORCA_CLI_COMMAND ?? "orca";
  const policy = readPolicy(configDir);
  const local =
    policy.claudeLocal && claudeLocalAgent({ ...policy.claudeLocal, ...options.localProgram });
  const agents: StageContext["agents"] = {
    claude: agent,
    ...(local && { "claude-local": local }),
  };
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
  const base = baseBranches(github, policy.checkout, `${gitUrl}/${policy.repository}.git`);
  const worktrees = serial();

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
  }

  /** Goes on with a Job on Hold whose issue got the entry label anew. */
  async function endHold(job: JobState, listed: boolean, config: RepoConfig): Promise<void> {
    if (!job.hold || !listed) return;
    // Only a label put on anew counts: one whose removal has not gone through resumes nothing.
    if ((await labelledAt(job.issue, config.entryLabel)) <= job.hold.labelledAt) return;
    job.unsent = job.unsent?.filter((write) => !("unlabel" in write)) ?? [];
    if (job.hold.gate) job.gate = job.hold.gate;
    else resume(job, job.hold.stage);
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
        note(`#${number}`, `${(error as Error).message}; #${number} is skipped`);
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
    // Every answer is taken before anything is sent: a limit that GitHub puts on sending holds up
    // none. The Gates have their terminals by now.
    await forEach(local, (job) => takeAnswer(job, listed(job), config));
    await forEach(local, (job) => endHold(job, listed(job), config));
    if (watch) {
      const watched = local.filter((job) => job.watch && job.status === "open");
      await forEach(watched, async (job) => {
        await look(watchContext(job, config), job, listed(job));
        // A Gate that the look opened has its terminal at once.
        await showGate(job);
      });
    }
    await forEach(local, send);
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
    return { open, ready };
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

  const contextOf = (job: JobState, issue: ListedIssue, config: RepoConfig) => ({
    configDir,
    policy,
    config,
    readConfig: repoConfig,
    github,
    base,
    outbox: jobOutbox(job),
    issue,
    agents,
    worktrees,
    orcaBin,
    workerPollMs: options.workerPollMs,
    scriptLauncher: options.scriptLauncher,
    signal,
    log,
    now: () => clock.now(),
    onStatus: () => {},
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
    if (signal.aborted || running.size >= limits.stages) return;
    const { stage } = job;
    const labels = (issue.labels ?? []).map(({ name }) => name);
    const choice = isWorkerStage(stage) ? choose(policy, job, stage, labels) : undefined;
    const agent = choice && !("kind" in choice) ? (choice.agent ?? "claude") : undefined;
    const count = (match: (other: Running) => boolean) =>
      [...running.values()].filter(match).length;
    if (stage === "verify" && count((other) => other.stage === stage) >= limits.verifyStages) {
      return;
    }
    const url = policy.claudeLocal?.url ?? "";
    const serverDown = async () => agent === "claude-local" && !(await answers(url));
    if (agent === "claude-local") {
      if (count((other) => other.agent === agent) >= limits.claudeLocalStages) return;
      if (await serverDown()) {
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
    const context = {
      ...contextOf(job, issue, config),
      ...(choice && { choice }),
      ...(agent === "claude" && {
        onStatus(text: string) {
          // The first reading may let another Worker start.
          if (pace.read(text)) wake.abort();
        },
      }),
    };
    const done = advanceJob(context, job, clock, turn({ run: true, serverDown }))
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
        running.delete(job.issue);
        wake.abort();
      });
    running.set(job.issue, { stage, agent, done });
  }

  /** One poll: what needs no Stage is done, and then the free slots are filled. */
  async function poll(watch: boolean): Promise<void> {
    if (!(await orcaRunning(orcaBin))) {
      note("orca", "Orca is closed; waiting for it");
      return;
    }
    if (said.has("orca")) log("Orca is back");
    said.delete("orca");
    // Before GitHub is asked anything, which a limit may refuse for a long time.
    await forEach(readable(localJobs()), showGate);
    pace.stop();
    const config = await repoConfig();
    const { open, ready } = await survey(config, watch);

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
    if (running.size >= policy.limits.stages) return;
    for (const issue of await byLabel(config, ready, (issue) => issue)) {
      if (signal.aborted || running.size >= policy.limits.stages) return;
      // A Stage that ended since the survey: its Job is due first, which the next poll sees.
      if (wake.signal.aborted) return;
      const job: JobState = {
        issue: issue.number,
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
   * Ends what a Router that stopped dead left running of a Stage, so that it does not run beside
   * the next one, and writes the Ledger entry it did not get to write.
   */
  async function recordLost(): Promise<void> {
    for (const job of readable(localJobs())) {
      const { running: lost } = job;
      if (!lost) continue;
      const stages = join(jobDir(configDir, job.issue), "stages");
      if (existsSync(stages) && !(await killStagesIn(realpathSync(stages)))) {
        log(`#${job.issue}: processes of an earlier Stage did not end`);
      }
      if (!readLedger(configDir).entries.some((entry) => entry.id === lost.id)) {
        try {
          record(configDir, job.issue, lost, "killed", undefined, clock.now());
        } catch (error) {
          ledgerFailed(error);
        }
      }
      delete job.running;
      saveJob(configDir, job);
    }
  }

  const unlock = await lockRouter(configDir);
  let pace: ReturnType<typeof createPace>;
  try {
    pace = createPace({
      configDir,
      limits: policy.limits,
      limitWaitMs: policy.limitWaitMs,
      now: () => clock.now(),
      log,
    });
    await recordLost();
    log(`watching ${policy.repository} every ${policy.pollMs / 1000} s`);
    let next = 0;
    let full = true;
    while (!signal.aborted) {
      wake = new AbortController();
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
        holdAll(error);
        continue;
      }
      // A poll that an ended Stage asked for does not move the next one.
      if (full) next = clock.now() + policy.pollMs;
      full = (await rest(next)) === "poll";
    }
  } finally {
    // The Stages end by the same signal; the lock is held until the last of them has.
    await Promise.all([...running.values()].map(({ done }) => done));
    log("stopped");
    unlock();
  }
}
