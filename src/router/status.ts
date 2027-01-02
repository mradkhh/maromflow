/**
 * `maromflow status`: what the Jobs are at, from local files only. It takes no lock and changes
 * nothing, so it works while the Router writes, and without the Router, Orca or GitHub. It is made
 * for the width of a phone.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { kindName, plain, STAGE_TITLES, wrap } from "../gate/text.ts";
import { defaultConfigDir } from "../settings/policy.ts";
import { WORKER_STAGES } from "../settings/repo-config.ts";
import { readBlocked } from "./blocked.ts";
import { routerRunning } from "./lock.ts";
import { PACE_FILE } from "./pace.ts";
import { type JobState, jobNumbers, readJob } from "./state.ts";
import { stopRequested } from "./stop.ts";

const USAGE = `Usage: maromflow status [--config-dir <dir>]

Shows whether the Router runs, a Pace stop, and what each open Job is at.
`;

/** As a Gate marks what is not the program's own. */
const MARK = "| ";

export async function statusCommand(args: string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      options: { "config-dir": { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const configDir = resolve(values["config-dir"] ?? defaultConfigDir());
    process.stdout.write(await report(configDir, Date.now()));
    return 0;
  } catch (error) {
    process.stderr.write(`maromflow status: ${(error as Error).message}\n`);
    return 2;
  }
}

/** A time as the clock on this machine has it. */
function when(time: number): string {
  const at = new Date(time);
  const two = (part: number) => String(part).padStart(2, "0");
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${day} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

const quoted = (text: string, max: number) => wrap(plain(text, max) || "(nothing)", MARK);

/** The Pace stop that the Router last saved, if it is still on. */
function paceStop(configDir: string, now: number): { reason: string; until: number } | undefined {
  try {
    const { stop } = JSON.parse(readFileSync(join(configDir, PACE_FILE), "utf8"));
    const good = typeof stop?.reason === "string" && typeof stop.until === "number";
    return good && stop.until > now ? stop : undefined;
  } catch {
    return undefined;
  }
}

async function report(configDir: string, now: number): Promise<string> {
  const running = await routerRunning(configDir);
  const pace = paceStop(configDir, now);
  const head = [`Router: ${running ? "running" : "not running"}`];
  if (!running) head.push("If it should run: maromflow doctor");
  if (pace) {
    head.push(wrap(`Pace stop: ${plain(pace.reason, 200)}`), `until ${when(pace.until)}`);
  }
  const blocked = running ? readBlocked(configDir) : [];
  if (blocked.length > 0) {
    head.push("No Stage starts while this is so:", ...blocked.map((one) => plain(one, 1000)));
  }
  const jobs: string[] = [];
  for (const number of jobNumbers(configDir)) {
    try {
      const job = readJob(configDir, number);
      const stopping = stopRequested(configDir, number);
      const text = job && jobText(job, { running, paced: pace !== undefined, stopping, now });
      if (text) jobs.push(text);
    } catch {
      jobs.push(`#${number}: its state cannot be read`);
    }
  }
  return `${[head.join("\n"), ...(jobs.length > 0 ? jobs : ["No open Job."])].join("\n\n")}\n`;
}

interface Seen {
  running: boolean;
  paced: boolean;
  stopping: boolean;
  now: number;
}

/** One Job; nothing for one that is over and has left nothing behind. */
function jobText(job: JobState, seen: Seen): string | undefined {
  const { kept, waiting: waits } = job.cleanup ?? {};
  if (job.status !== "open") {
    const left = kept ?? waits;
    if (!left) return undefined;
    const what = kept
      ? [`#${job.issue}: merged. Clean-up kept the`, "worktree and the branch:"]
      : [`#${job.issue}: merged. Clean-up waits:`];
    return [...what, quoted(left.why, 300), quoted(left.path, 1000)].join("\n");
  }
  const title = job.title ?? job.watch?.title ?? job.gate?.title;
  // A Gate may be of another Stage than the one that comes next.
  const gate = job.gate ?? job.hold?.gate;
  const of = gate?.stage ?? job.hold?.stage ?? job.stage;
  const stage = STAGE_TITLES[of];
  const last = of === job.stage ? job.attempt : (job.runs?.[of] ?? 0);
  const attempt = job.running?.attempt ?? (gate && "attempt" in gate ? gate.attempt : last);
  const since = job.running?.startedAt ?? job.since;
  return [
    `#${job.issue}`,
    ...(title === undefined ? [] : [quoted(title, 70)]),
    attempt > 0 ? `${stage}, attempt ${attempt}` : stage,
    ...(since === undefined ? [] : [`since ${when(since)}`]),
    ...(seen.stopping ? [wrap("Stop requested.")] : []),
    wrap(waiting(job, seen)),
    ...(job.rebuilt ? [quoted(job.rebuilt, 600)] : []),
    // Whole on one line, so that it can be tapped.
    ...(job.watch ? [plain(job.watch.url, 2000).replaceAll("\n", "")] : []),
  ].join("\n");
}

/** What the Job waits for. */
function waiting(job: JobState, { running, paced, now }: Seen): string {
  const { gate, hold, watch } = job;
  if (gate) return `Gate: ${kindName(gate)}. Answer it in Orca.`;
  if (hold) {
    const how = {
      gate: "answered at a Gate",
      label: "label removed",
      stop: "maromflow stop",
    }[hold.by ?? "gate"];
    const label = hold.label === undefined ? "entry label" : `label ${plain(hold.label, 100)}`;
    return `Hold (${how}). To end it, put the ${label} on the issue again.`;
  }
  if (job.running) {
    return running ? "Running." : "Was running. The next Router takes it up.";
  }
  if (job.unlabelled !== undefined) {
    return `The issue lacks the label ${plain(job.unlabelled, 100)}. Put it on again.`;
  }
  if (!running) return "Waits for the Router.";
  if (job.notBefore !== undefined && job.notBefore > now) {
    return `Waits to retry at ${when(job.notBefore)}.`;
  }
  if (watch && job.stage === "watch") {
    return watch.notice
      ? "Watch: merge-ready. Review and merge it."
      : "Watch: the pull request is looked at each poll.";
  }
  const usesLimit = (WORKER_STAGES as readonly string[]).includes(job.stage);
  if (paced && usesLimit && job.agent !== "claude-local") {
    return "Waits for the usage limit (Pace stop).";
  }
  return "Waits for a free slot or the next poll.";
}
