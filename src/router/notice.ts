/** The Router's side of the Exit notice: its terminal. The notice itself is in the Job's state. */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { noticeTitle } from "../gate/text.ts";
import { orcaTerminals } from "../worker/orca.ts";
import { quote } from "../worker/quote.ts";
import { worktreeOf } from "./stages.ts";
import { type JobState, saveJob } from "./state.ts";

interface Place {
  orcaBin: string;
  configDir: string;
  policy: { checkout: string };
}

const placeOf = async ({ policy }: Place, job: JobState) =>
  `path:${(await worktreeOf(policy.checkout, job.branch)) ?? policy.checkout}`;

/** Opens the notice once. One that was opened is never opened again: closing it does nothing. */
export async function openNotice(context: Place, job: JobState): Promise<boolean> {
  const { orcaBin, configDir } = context;
  const { watch } = job;
  if (!watch || watch.notice?.terminal !== undefined) return false;
  const id = watch.notice?.id ?? randomUUID();
  const place = await placeOf(context, job);
  const title = noticeTitle(job.issue);
  const orca = orcaTerminals(orcaBin);
  // What an earlier attempt left, whose answer was lost.
  await orca.closeTitled(place, title);
  watch.notice = { id };
  saveJob(configDir, job);
  const cli = join(import.meta.dirname, "..", `cli${import.meta.filename.slice(-3)}`);
  const words = [process.execPath, cli, "notice", "--config-dir", configDir];
  words.push("--job", String(job.issue), "--id", id);
  if (!watch.quiet) words.push("--alert");
  const command = `exec ${words.map(quote).join(" ")}`;
  watch.notice.terminal = await orca.create(place, title, command);
  delete watch.quiet;
  saveJob(configDir, job);
  return true;
}

/** Takes the notice away: what it says no longer holds. */
export async function closeNotice(context: Place, job: JobState): Promise<void> {
  const { watch } = job;
  if (!watch?.notice) return;
  // A terminal that cannot be closed holds a notice that says it is out of date.
  await orcaTerminals(context.orcaBin)
    .closeTitled(await placeOf(context, job), noticeTitle(job.issue))
    .catch(() => {});
  // After the terminal, so that a Router that is killed in between closes it at its next start.
  delete watch.notice;
  saveJob(context.configDir, job);
}
