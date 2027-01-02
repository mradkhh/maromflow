/**
 * A labelled issue without local state is asked about on GitHub before it counts as new. What the
 * App wrote there, the Job's branch and its pull request say what there was of a Job; it is rebuilt
 * from them, and where they leave a doubt it goes on earlier in the chain, never later.
 */
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { gitAsk } from "../outbox/git.ts";
import type { GitHubClient } from "../outbox/github.ts";
import { readMarker } from "../outbox/marker.ts";
import { changedByOthers } from "../outbox/threads.ts";
import type { RepoConfig } from "../settings/repo-config.ts";
import { killStagesIn } from "../worker/process-tree.ts";
import { endLeftovers } from "../worker/script.ts";
import type { baseBranches } from "./base.ts";
import type { Issue } from "./brief.ts";
import { explain } from "./errors.ts";
import { openGate, sayWaiting } from "./gate.ts";
import { readLedger } from "./ledger.ts";
import {
  after,
  answeredOn,
  branchIn,
  builtIn,
  done,
  pullsOf,
  runsOf,
  wasReady,
  writtenOn,
} from "./rebuild-github.ts";
import { asideBranches, asideTip, type Making, tipOf, worktreeAt } from "./rebuild-worktree.ts";
import { branchName, publicText, STAGES, worktreeOf } from "./stages.ts";
import type { JobState, StageName } from "./state.ts";
import { numbered, readTickets } from "./tickets.ts";

export interface Rebuilding extends Making {
  configDir: string;
  config: RepoConfig;
  github: GitHubClient;
  base: ReturnType<typeof baseBranches>;
  now: () => number;
}

type Found = Issue & { sub_issues_summary?: { total: number } };

/** The report of a Prepare that took the spec's tickets, which were all there then. */
const TOOK_TICKETS = "Tickets, in the order they are built:";

/** The Job of an issue that GitHub has traces of; undefined when there are none. */
export async function rebuild(context: Rebuilding, issue: Found): Promise<JobState | undefined> {
  const { configDir, policy, config, github, base, log } = context;
  const { checkout } = policy;
  const { number } = issue;
  const reports = await writtenOn(github, number, `/issues/${number}/comments`);
  const aside = await asideBranches(checkout, number);
  // What was edited since is no proof of how far the Job got.
  const edited = await changedByOthers(
    github,
    reports.flatMap(({ comment }) => (comment ? [comment.node_id] : [])),
  );
  const proof = reports.filter(({ comment }) => !edited.has(comment?.id ?? 0));
  const names = new Set([
    ...reports.flatMap((report) => branchIn(report) ?? []),
    ...aside,
    branchName(issue),
  ]);
  const pulls = await pullsOf(context, number, [...names], proof);
  const pull = pulls[0];
  // A branch that only has the Job's kind of name is no trace: anyone may have made it.
  if (reports.length === 0 && !pull && aside.length === 0) return undefined;

  // A Worker can still run although the Job's folder is gone.
  const stages = join(realpathSync(configDir), "jobs", String(number), "stages");
  if (existsSync(stages)) await endLeftovers(stages);
  else await killStagesIn(stages);

  const onPull = pull
    ? [
        ...(await writtenOn(github, number, `/issues/${pull.number}/comments`)),
        ...(await writtenOn(github, number, `/pulls/${pull.number}/comments`)),
      ]
    : [];
  const marker = readMarker(pull?.body);
  const runs = runsOf([
    ...reports,
    ...onPull,
    ...(marker ? [{ ...marker, body: pull?.body ?? "" }] : []),
  ]);
  // The branch that is proven to be the Job's; without one its name is all that is known.
  const proven =
    pull?.head.ref ?? proof.flatMap((report) => branchIn(report) ?? []).at(-1) ?? aside[0];
  const branch = proven ?? branchName(issue);
  const job: JobState = {
    issue: number,
    title: issue.title.slice(0, 200),
    branch,
    base: config.baseBranch,
    status: "open",
    stage: "prepare",
    attempt: 0,
    runs,
    failures: 0,
    ...(proven !== undefined && { proven: true as const }),
  };
  const at = (stage: StageName) => {
    job.stage = stage;
    job.attempt = runs[stage] ?? 0;
  };
  const has = readLedger(configDir).entries.some((entry) => entry.job === number);
  const lost =
    `Lost: ${has ? "" : "the Ledger's entries, "}failure counts, the summaries of the Workers, ` +
    "the findings of a Review, a Gate that had no answer, approved texts that were not sent, " +
    "and what you said at a Gate, such as a note or a decision.";
  const rebuilt = (what: string, more = "") => {
    job.rebuilt = `Rebuilt from GitHub: ${what}. ${lost}${more}`;
    log(`#${number}: ${job.rebuilt}`);
    return job;
  };
  /** The Job waits for the owner, who is told why on the issue too. */
  const ask = async (why: string) => {
    const worktree = await worktreeOf(checkout, branch);
    const gate = openGate(configDir, job, {
      why,
      title: issue.title,
      checkout,
      worktree,
      noNote: true,
    });
    sayWaiting(job, gate, why, (text) => publicText(text, context));
  };
  /** False when there is no worktree to be had: the Job is then rebuilt anew after a "retry". */
  const inWorktree = async (tip: string) => {
    try {
      await worktreeAt(context, job, tip);
      return true;
    } catch (error) {
      job.rebuildAgain = true;
      await ask(
        `maromflow cannot have a worktree for the branch \`${branch}\`, to rebuild the Job in: ` +
          `${explain(error)}\n\nAnswer \`retry\` to have it tried once more.`,
      );
      return false;
    }
  };
  const noWorktree = () => rebuilt("it waits at a Gate for a worktree");

  // What ends a Job counts also when it was edited: to leave it ended is the safe side.
  const stopped = reports.some(
    (report) =>
      report.stage === "drop.end" ||
      (report.stage.includes(".answer-") &&
        after(report.body, "**maromflow** Gate: the owner answered stop.") !== undefined),
  );
  if (pull?.state === "closed" || reports.some((report) => report.stage === "watch.end")) {
    job.status = "done";
    at("watch");
    return rebuilt("its pull request is merged or closed, so the Job has ended");
  }
  if (stopped) {
    job.status = "stopped";
    return rebuilt("the Job was stopped or dropped, and is not started again");
  }

  const head = await base.fetchBranch(config.baseBranch);
  const refs = await github.list<{ ref: string }>(
    `${github.repoPath}/git/matching-refs/heads/${branch}`,
  );
  const there = refs.some(({ ref }) => ref === `refs/heads/${branch}`)
    ? await base.fetchBranch(branch)
    : undefined;
  const here =
    proven === undefined
      ? undefined
      : ((await tipOf(checkout, `refs/heads/${branch}`)) ??
        (await asideTip(checkout, number, branch)));
  const isAncestor = (one: string, of: string) =>
    gitAsk(["-C", checkout, "merge-base", "--is-ancestor", one, of]);
  const tip = here ?? (proven === undefined ? undefined : there);
  const spec = (issue.sub_issues_summary?.total ?? 0) > 0;
  // A Prepare starts the Job's branch: what was built before it is not known to be on the branch.
  const since = reports.findLastIndex((report) => report.stage === "prepare");
  const fresh = proof.filter((report) => reports.indexOf(report) > since);
  const builds = fresh.filter((report) => done(report, "build") !== undefined);

  if (pull) {
    if (!(await inWorktree(tip ?? pull.head.sha))) return noWorktree();
    const known = tip && (await isAncestor(tip, pull.head.sha)) ? tip : pull.head.sha;
    const { handled, resolve, open } = await answeredOn(context, pull.number, onPull);
    at("watch");
    job.watch = {
      pull: pull.number,
      url: pull.html_url,
      title: issue.title.slice(0, 200),
      head: known,
      since: context.now(),
      handled,
      tried: [],
      // A draft that was ready before is the owner's.
      ...((!pull.draft || (await wasReady(context, pull.number))) && { marked: true as const }),
    };
    if (spec) {
      const built = builtIn(builds);
      job.spec = { tickets: built, built };
    }
    if (resolve.length > 0) job.unsent = resolve.map((thread) => ({ resolve: thread }));
    const left =
      open.length > 0
        ? ` The threads on ${open.join(", ")} that were answered stay unresolved.`
        : "";
    return rebuilt(`its pull request #${pull.number} is watched; Verify runs first`, left);
  }

  const commits = tip !== undefined && !(await isAncestor(tip, head));
  if (commits && !(await inWorktree(tip))) return noWorktree();
  if (commits) {
    // For the description of the pull request, whose summaries are gone.
    job.summary =
      "*maromflow rebuilt this Job and no longer has the summaries of its Workers; " +
      `the Stage reports on #${number} have them.*`;
  }
  const prepared = proof.some((report) => done(report, "prepare") !== undefined);
  const last = reports[since];
  const took = last && proof.includes(last) && done(last, "prepare")?.includes(TOOK_TICKETS);

  // Tickets of a split whose creation was not reported as over: how many there were is not known.
  if (!took && builds.length === 0 && !fresh.some((report) => done(report, "split"))) {
    const query = new URLSearchParams({
      state: "all",
      creator: await github.botLogin(),
      per_page: "100",
    });
    const own = await github.list<{ number: number; body: string | null }>(
      `${github.repoPath}/issues?${query}`,
    );
    const made = own.filter((one) => readMarker(one.body)?.kind === "ticket");
    const tickets = made.filter((one) => readMarker(one.body)?.job === String(number));
    if (tickets.length > 0) {
      // After the retry Prepare takes the sub-issues that are there, or has the spec split anew.
      await ask(
        `maromflow was creating the tickets of this spec, and made ` +
          `${numbered(tickets.map((one) => one.number))}. It no longer knows whether more were ` +
          "to follow. Make each ticket that is to be built a sub-issue of the spec, and close " +
          "what is not, then answer `retry`.",
      );
      return rebuilt("it waits at a Gate for the tickets of the spec");
    }
  }

  if (!prepared || !commits) {
    at("prepare");
    return rebuilt(
      commits ? "it starts at Prepare" : "it starts at Prepare; no commits of it are left",
    );
  }
  if (!spec) {
    at(builds.length > 0 ? "verify" : "build");
    return rebuilt(`its branch is here, and it goes on at ${STAGES[job.stage].title}`);
  }
  const built = builtIn(builds);
  const read = await readTickets(github, number, built);
  if ("problem" in read) {
    at("prepare");
    return rebuilt("it starts at Prepare");
  }
  const left = read.order.map((ticket) => ticket.number);
  job.spec = { tickets: [...built, ...left], built };
  at(left.length > 0 ? "build" : "verify");
  return rebuilt(
    `${built.length > 0 ? `the tickets ${numbered(built)} are built, and ` : ""}` +
      `it goes on at ${STAGES[job.stage].title}`,
  );
}
