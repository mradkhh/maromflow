/** `maromflow stop <issue>`: asks the Router to stop a Job, and says what came of it. */
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { defaultConfigDir } from "../settings/policy.ts";
import { routerRunning } from "./lock.ts";
import { type JobState, readJob } from "./state.ts";
import { requestStop, stopRequested } from "./stop.ts";

const USAGE = `Usage: maromflow stop <issue> [--config-dir <dir>]

Ends the Worker or script of one Job at once and puts the Job on Hold: its entry label is
removed. Put the label on again to go on.

Exit code 0: the Job is on Hold, or will be. 1: there is no open Job to stop. 2: wrong call.
`;

/** How long the Router is given to do it. */
const WAIT_MS = 20_000;

const say = (text: string) => process.stdout.write(`${text}\n`);

const held = (issue: number, { hold }: JobState) => {
  const label = hold?.label === undefined ? "entry label" : `\`${hold.label}\` label`;
  return `#${issue} is on Hold. Put the ${label} on again to go on.`;
};

export async function stopCommand(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { "config-dir": { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const [given, ...more] = positionals;
    const number = more.length === 0 ? given?.match(/^#?([1-9]\d*)$/)?.[1] : undefined;
    if (number === undefined) {
      process.stderr.write(USAGE);
      return 2;
    }
    return await stop(resolve(values["config-dir"] ?? defaultConfigDir()), Number(number));
  } catch (error) {
    process.stderr.write(`maromflow stop: ${(error as Error).message}\n`);
    return 2;
  }
}

async function stop(configDir: string, issue: number): Promise<number> {
  let job: JobState | undefined;
  // A state that cannot be read does not keep its Worker from being ended.
  let unreadable = false;
  try {
    job = readJob(configDir, issue);
  } catch {
    unreadable = true;
  }
  if (!unreadable) {
    if (!job) {
      say(`maromflow has no Job for #${issue}.`);
      return 1;
    }
    if (job.status !== "open") {
      say(`The Job of #${issue} is over: there is nothing to stop.`);
      return 1;
    }
    if (job.hold && !stopRequested(configDir, issue)) {
      say(held(issue, job).replace("is on Hold", "is on Hold already"));
      return 0;
    }
  }
  requestStop(configDir, issue);
  const deadline = Date.now() + WAIT_MS;
  while (stopRequested(configDir, issue)) {
    if (!(await routerRunning(configDir))) {
      say(
        `No Router runs. The request waits: the next \`maromflow run\` stops #${issue} before ` +
          "it starts any Stage.",
      );
      return 0;
    }
    if (Date.now() > deadline) {
      say(`The Router has not stopped #${issue} yet. The request waits until it does.`);
      return 0;
    }
    await sleep(200);
  }
  if (unreadable) {
    say(`The Worker of #${issue} is ended. Its state cannot be read, so it is not on Hold.`);
    return 1;
  }
  const after = readJob(configDir, issue);
  if (after?.status !== "open") {
    say(`The Job of #${issue} ended before it could be stopped.`);
    return 1;
  }
  say(held(issue, after));
  return 0;
}
