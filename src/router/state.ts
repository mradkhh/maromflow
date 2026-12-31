import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type StageName = "prepare" | "build" | "publish";

/** What the Router keeps of one Job, in the Job's folder under the config folder. */
export interface JobState {
  issue: number;
  branch: string;
  base: string;
  status: "open" | "done" | "stopped";
  stage: StageName;
  /** The number of the Stage's latest attempt. Saved before the attempt starts. */
  attempt: number;
  failures: number;
  limitHits: number;
  /** Outages that this Job's work met, since it last got through. */
  outages?: number;
  /** No attempt before this time, in milliseconds since 1970. */
  notBefore?: number;
  /** The summary of Build, for the pull request. */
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
      ["prepare", "build", "publish"].includes(job?.stage ?? "") &&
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
