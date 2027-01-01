/**
 * CI of one commit: its check runs, commit statuses and workflow runs, the checks that the base
 * branch asks for, and the logs of what failed.
 */
import { plain } from "../gate/text.ts";
import { type GitHubClient, GitHubError } from "../outbox/github.ts";
import { outputTail } from "../worker/output.ts";
import { isRateLimit } from "./errors.ts";

export interface FailedCheck {
  name: string;
  /** The id of the GitHub Actions job, whose log can be read. */
  job?: number;
  /** What GitHub says of it beside a log. */
  note: string;
}

export interface Ci {
  /** There is no check run, no status and no workflow run at all. */
  none: boolean;
  pending: boolean;
  /** What is waited for. */
  waiting: string[];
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
  check_suite: { id: number } | null;
  output: { title: string | null; summary: string | null; text: string | null } | null;
};
type Status = {
  context: string;
  state: "error" | "failure" | "pending" | "success";
  description: string | null;
  target_url: string | null;
};

type WorkflowRun = {
  workflow_id: number;
  event: string;
  name: string | null;
  path: string;
  run_number: number;
  status: string;
  conclusion: string | null;
  check_suite_id: number;
};

/**
 * Of each workflow and event the newest run: an older one says nothing any more, as when a pull
 * request is marked ready or labelled. A run that skipped all its jobs takes the place of none.
 */
function newest(runs: WorkflowRun[]): WorkflowRun[] {
  const found = new Map<string, WorkflowRun>();
  for (const run of [...runs].sort((a, b) => a.run_number - b.run_number)) {
    const key = `${run.workflow_id} ${run.event}`;
    if (run.conclusion !== "skipped" || !found.has(key)) found.set(key, run);
  }
  return [...found.values()];
}

/** A read of the base branch's settings; what the App may not read is not known. */
async function allowed<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    const hidden = error instanceof GitHubError && (error.status === 403 || error.status === 404);
    if (!hidden || isRateLimit(error)) throw error;
    return undefined;
  }
}

/** The checks that protection and rules of the base branch require to pass. */
async function requiredChecks(github: GitHubClient, base: string): Promise<string[]> {
  const branch = base.split("/").map(encodeURIComponent).join("/");
  type Required = { contexts?: string[]; checks?: { context: string }[] };
  const found = await allowed(
    github.poll<{ protection?: { required_status_checks?: Required } }>(
      `${github.repoPath}/branches/${branch}`,
    ),
  );
  type Rule = { type: string; parameters?: { required_status_checks?: { context: string }[] } };
  const rules = await allowed(
    github.pollList<Rule>(`${github.repoPath}/rules/branches/${branch}?per_page=100`),
  );
  const protection = found?.protection?.required_status_checks;
  const ruled = (rules ?? [])
    .filter((rule) => rule.type === "required_status_checks")
    .flatMap((rule) => rule.parameters?.required_status_checks ?? []);
  return [
    ...new Set([
      ...(protection?.contexts ?? []),
      ...[...(protection?.checks ?? []), ...ruled].map((check) => check.context),
    ]),
  ];
}

const PASSED = ["success", "neutral", "skipped"];
const FAILED = ["failure", "timed_out", "startup_failure"];
const MAX_NOTE_CHARS = 8000;
const MAX_LOG_BYTES = 32 * 1024;

const name = (value: string) => plain(value, 200).replaceAll("\n", " ");

export async function readCi(github: GitHubClient, head: string, base: string): Promise<Ci> {
  const at = `${github.repoPath}/commits/${head}`;
  const all = await github.pollItems<CheckRun>(`${at}/check-runs?per_page=100`, "check_runs");
  // Without any status the combined state says "pending", so only the list counts.
  const statuses = await github.pollItems<Status>(`${at}/status?per_page=100`, "statuses");
  // A run that did not start, or waits to be approved or for another, can have no check run.
  const workflows = await github.pollItems<WorkflowRun>(
    `${github.repoPath}/actions/runs?head_sha=${head}&per_page=100`,
    "workflow_runs",
  );
  const current = newest(workflows);
  const suites = new Set(current.map((run) => run.check_suite_id));
  const old = new Set(workflows.map((run) => run.check_suite_id).filter((id) => !suites.has(id)));
  const runs = all.filter((run) => run.head_sha === head && !old.has(run.check_suite?.id ?? 0));

  const failed: FailedCheck[] = [];
  const stuck: string[] = [];
  const waiting: string[] = [];
  for (const run of runs) {
    if (run.status !== "completed") waiting.push(name(run.name));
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
    if (status.state === "pending") waiting.push(name(status.context));
    else if (status.state !== "success") {
      const note = [status.state, status.description].filter(Boolean).join("\n");
      failed.push({ name: name(status.context), note });
    }
  }
  for (const run of current) {
    const title = `workflow ${name(run.name ?? run.path)}`;
    const how = run.conclusion ?? "";
    if (run.status === "action_required" || how === "action_required") {
      stuck.push(`${title}: action_required`);
    } else if (run.status !== "completed") waiting.push(title);
    else if (!PASSED.includes(how)) {
      // Its check runs say what failed; without one of them, only the run does.
      const told = runs.some(
        (check) =>
          check.check_suite?.id === run.check_suite_id && !PASSED.includes(check.conclusion ?? ""),
      );
      if (told) continue;
      if (FAILED.includes(how)) {
        failed.push({ name: title, note: `The workflow run ended: ${how}` });
      } else stuck.push(`${title}: ${name(how)}`);
    }
  }
  const reported = [...runs.map((run) => run.name), ...statuses.map((status) => status.context)];
  const required = await requiredChecks(github, base);
  for (const context of required.filter((context) => !reported.includes(context))) {
    waiting.push(`${name(context)} (required, not reported)`);
  }
  const ran = current.map((run) => `${run.workflow_id} ${run.event}`);
  return {
    none: reported.length === 0 && current.length === 0,
    pending: waiting.length > 0,
    waiting,
    failed,
    stuck,
    seen: JSON.stringify([...reported, ...ran].sort()),
  };
}

/** What the fix Worker is given of one failed check: bounded, and as plain text. */
export async function checkLog(github: GitHubClient, check: FailedCheck): Promise<string> {
  const note = outputTail(check.note, MAX_NOTE_CHARS);
  if (check.job === undefined) return note;
  try {
    const path = `${github.repoPath}/actions/jobs/${check.job}/logs`;
    const { text, cut } = await github.download(path, MAX_LOG_BYTES);
    const short = cut ? "\n\n(The download broke off: this is not the end of the log.)" : "";
    return `${note}\n\n${outputTail(text, MAX_LOG_BYTES)}${short}`;
  } catch (error) {
    // A log can be gone, and the check has failed all the same.
    return `${note}\n\n(The log could not be read: ${plain((error as Error).message, 200)})`;
  }
}
