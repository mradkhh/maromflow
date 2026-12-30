import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { runStage, type StageOptions } from "./run-stage.ts";

const USAGE = `Usage: maromflow run-worker [options]

Runs one Worker in the sandbox and prints how its Stage ended.

  --worktree <path>      Orca worktree with the Job's branch checked out
  --branch <name>        The Job's branch
  --base <name>          The branch the Job's branch started from
  --task <file>          A file of the Job brief (repeatable)
  --model <model>        The agent's model
  --effort <level>       The agent's effort level
  --token-file <path>    The agent's login token, readable only by you
  --job-dir <path>       The Job's own folder, outside the repository
  --tab-worktree <sel>   Orca selector for the Worker's tab (default: the worktree)
  --time-limit <min>     Stage time limit in minutes (default: 60)
  --allow-host <host>    Another host the Worker may reach (repeatable)
`;

export async function runWorkerCommand(args: string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      options: {
        worktree: { type: "string" },
        branch: { type: "string" },
        base: { type: "string" },
        task: { type: "string", multiple: true },
        model: { type: "string" },
        effort: { type: "string" },
        "token-file": { type: "string" },
        "job-dir": { type: "string" },
        "tab-worktree": { type: "string" },
        "time-limit": { type: "string", default: "60" },
        "allow-host": { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const required = (
      name: "worktree" | "branch" | "base" | "model" | "token-file" | "job-dir",
    ) => {
      const value = values[name];
      if (!value) throw new Error(`--${name} is required`);
      return value;
    };
    const minutes = Number(values["time-limit"]);
    if (!(minutes > 0)) throw new Error("--time-limit must be a number of minutes");
    if (!values.task) throw new Error("--task is required");
    const options: StageOptions = {
      worktree: required("worktree"),
      branch: required("branch"),
      baseBranch: required("base"),
      model: required("model"),
      tokenFile: required("token-file"),
      jobDir: required("job-dir"),
      brief: values.task.map((file) => ({
        name: basename(file),
        content: readFileSync(file, "utf8"),
      })),
      timeLimitMs: minutes * 60_000,
      allowedHosts: values["allow-host"] ?? [],
      ...(values.effort && { effort: values.effort }),
      ...(values["tab-worktree"] && { tabWorktree: values["tab-worktree"] }),
    };
    // A signal ends the Worker first. It is caught every time, so that a second one cannot cut
    // that short.
    const stop = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(signal, () => stop.abort());
    }
    const outcome = await runStage({ ...options, signal: stop.signal });
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
    return outcome.status === "done" ? 0 : outcome.status === "limit-hit" ? 3 : 1;
  } catch (error) {
    process.stderr.write(`maromflow run-worker: ${(error as Error).message}\n`);
    return 2;
  }
}
