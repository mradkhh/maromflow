import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultConfigDir } from "../settings/policy.ts";
import { type Places, places } from "./options.ts";
import { type Result, show } from "./result.ts";
import { runChecks } from "./run.ts";

const USAGE = `Usage: maromflow doctor [--worker] [--config-dir <dir>]

Checks all that maromflow needs, and names the
fix of each problem. It changes nothing.
Exit code: 0 when there is no problem.

  --worker   also one tiny real Claude run in the
             sandbox, which proves the token. It
             uses a little of your subscription.
`;

/** The results, and one line that says what they amount to. */
export function report(results: Result[]): string {
  const count = (state: Result["state"]) => results.filter((one) => one.state === state).length;
  const end =
    count("problem") > 0
      ? `Problems: ${count("problem")}.`
      : count("unknown") > 0
        ? `No problem found. Not checked: ${count("unknown")}.`
        : "No problem found.";
  return `${results.map(show).join("\n")}\n\n${end}\n`;
}

export async function doctorCommand(args: string[], more: Partial<Places> = {}): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      options: {
        "config-dir": { type: "string" },
        worker: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const configDir = resolve(values["config-dir"] ?? defaultConfigDir());
    const where = places(more);
    const results = await runChecks(configDir, where);
    if (values.worker) {
      const { workerCheck } = await import("./worker.ts");
      results.push(await workerCheck(configDir, where));
    }
    process.stdout.write(report(results));
    // One that could not be checked is no verdict, so it is no success either.
    return results.some(({ state }) => state === "problem" || state === "unknown") ? 1 : 0;
  } catch (error) {
    process.stderr.write(`maromflow doctor: ${(error as Error).message}\n`);
    return 2;
  }
}
