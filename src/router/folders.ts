/** Deletes what a finished Job needs no more, and what a killed maromflow left of its Stages. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { removeTree } from "../worker/clone.ts";
import { jobDir } from "./state.ts";

export async function dropFolders(
  { configDir, log }: { configDir: string; log: (line: string) => void },
  job: { issue: number },
  /** Of a Job that goes on: its cache and the logs of its round stay. */
  open = false,
): Promise<void> {
  const folder = jobDir(configDir, job.issue);
  const stages = join(folder, "stages");
  const names = existsSync(stages) ? readdirSync(stages) : [];
  const left = names.flatMap((name) =>
    ["clone", "home", "tmp"].map((part) => join(stages, name, part)),
  );
  const kept = open ? [] : [join(folder, "cache"), join(folder, "watch")];
  for (const path of [...kept, ...left]) {
    await removeTree(path).catch((error: Error) => log(`#${job.issue}: ${path}: ${error.message}`));
  }
}
