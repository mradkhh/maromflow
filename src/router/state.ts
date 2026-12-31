import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const STAGE_NAMES = ["prepare", "build", "verify", "fix", "publish"] as const;

export type StageName = (typeof STAGE_NAMES)[number];

/** What the Router keeps of one Job, in the Job's folder under the config folder. */
export interface JobState {
  issue: number;
  branch: string;
  base: string;
  status: "open" | "done" | "stopped";
  stage: StageName;
  /** The number of the Stage's latest attempt. Saved before the attempt starts. */
  attempt: number;
  /** The latest attempt of each Stage, so that a Stage that runs again does not reuse a number. */
  runs?: Partial<Record<StageName, number>>;
  failures: number;
  /** Failures of the Job's code, in Verify and in fixing it, over all rounds. */
  verifyFailures?: number;
  /** The last failure of Verify, for the fix Worker. */
  failed?: { step: "install" | "verify"; command: string; how: string; output: string };
  /** The commit that passed Verify. Only this one is published. */
  verified?: string;
  limitHits: number;
  /** Outages that this Job's work met, since it last got through. */
  outages?: number;
  /** No attempt before this time, in milliseconds since 1970. */
  notBefore?: number;
  /** The summaries of Build and of each Fix, for the pull request. */
  summary?: string;
  /**
   * The Stage report that is not yet on GitHub, and what follows once it is. Saved before it is
   * sent, so that a second send has the same text.
   */
  report?: { text: string; next: StageName | "done" | "stopped" };
}

export const jobDir = (configDir: string, issue: number) => join(configDir, "jobs", String(issue));

export function readJob(configDir: string, issue: number): JobState | undefined {
  const path = join(jobDir(configDir, issue), "state.json");
  try {
    const job = JSON.parse(readFileSync(path, "utf8")) as Partial<JobState> | null;
    const known =
      ["open", "done", "stopped"].includes(job?.status ?? "") &&
      (STAGE_NAMES as readonly string[]).includes(job?.stage ?? "") &&
      typeof job?.branch === "string";
    if (!known) throw new Error("it does not hold a Job");
    return job as JobState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read the Job state ${path}: ${(error as Error).message}`);
  }
}

export function saveJob(configDir: string, job: JobState): void {
  const dir = jobDir(configDir, job.issue);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const next = join(dir, "state.json.new");
  writeFileSync(next, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600, flush: true });
  renameSync(next, join(dir, "state.json"));
}
