/** CI of one commit: its check runs and commit statuses, and the logs of what failed. */
import { plain } from "../gate/text.ts";
import type { GitHubClient } from "../outbox/github.ts";
import { outputTail } from "../worker/output.ts";

export interface FailedCheck {
  name: string;
  /** The id of the GitHub Actions job, whose log can be read. */
  job?: number;
  /** What GitHub says of it beside a log. */
  note: string;
}

export interface Ci {
  /** There is no check run and no status at all. */
  none: boolean;
  pending: boolean;
  failed: FailedCheck[];
  /** Ended in a way that only a human can do something about, each with how. */
  stuck: string[];
  /** Names the checks there are, so that two looks can be compared. */
  seen: string;
}

type CheckRun = {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  details_url: string | null;
  app: { slug: string } | null;
  output: { title: string | null; summary: string | null; text: string | null } | null;
};
type Status = {
  context: string;
  state: "error" | "failure" | "pending" | "success";
  description: string | null;
  target_url: string | null;
};

const PASSED = ["success", "neutral", "skipped"];
const FAILED = ["failure", "timed_out", "startup_failure"];
const MAX_NOTE_CHARS = 8000;
const MAX_LOG_BYTES = 32 * 1024;

const name = (value: string) => plain(value, 200).replaceAll("\n", " ");

export async function readCi(github: GitHubClient, head: string): Promise<Ci> {
  const at = `${github.repoPath}/commits/${head}`;
  const runs = (
    await github.pollItems<CheckRun>(`${at}/check-runs?per_page=100`, "check_runs")
  ).filter((run) => run.head_sha === head);
  // Without any status the combined state says "pending", so only the list counts.
  const statuses = await github.pollItems<Status>(`${at}/status?per_page=100`, "statuses");
  const failed: FailedCheck[] = [];
  const stuck: string[] = [];
  let pending = false;
  for (const run of runs) {
    if (run.status !== "completed") pending = true;
    else if (FAILED.includes(run.conclusion ?? "")) {
      const job =
        run.app?.slug === "github-actions"
          ? run.details_url?.match(/\/job\/(\d+)$/)?.[1]
          : undefined;
      const { title, summary, text } = run.output ?? {};
      failed.push({
        name: name(run.name),
        ...(job !== undefined && { job: Number(job) }),
        note: [run.conclusion, title, summary, text].filter(Boolean).join("\n"),
      });
    } else if (!PASSED.includes(run.conclusion ?? "")) {
      stuck.push(`${name(run.name)}: ${name(run.conclusion ?? "no conclusion")}`);
    }
  }
  for (const status of statuses) {
    if (status.state === "pending") pending = true;
    else if (status.state !== "success") {
      const note = [status.state, status.description].filter(Boolean).join("\n");
      failed.push({ name: name(status.context), note });
    }
  }
  const names = [...runs.map((run) => run.name), ...statuses.map((status) => status.context)];
  return {
    none: names.length === 0,
    pending,
    failed,
    stuck,
    seen: JSON.stringify(names.sort()),
  };
}

/** What the fix Worker is given of one failed check: bounded, and as plain text. */
export async function checkLog(github: GitHubClient, check: FailedCheck): Promise<string> {
  const note = outputTail(check.note, MAX_NOTE_CHARS);
  if (check.job === undefined) return note;
  try {
    const path = `${github.repoPath}/actions/jobs/${check.job}/logs`;
    const log = await github.download(path, MAX_LOG_BYTES);
    return `${note}\n\n${outputTail(log, MAX_LOG_BYTES)}`;
  } catch (error) {
    // A log can be gone, and the check has failed all the same.
    return `${note}\n\n(The log could not be read: ${plain((error as Error).message, 200)})`;
  }
}
