import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { SettingsError } from "../settings/fields.ts";
import { defaultConfigDir, POLICY_FILE } from "../settings/policy.ts";
import { SecondRouter } from "./lock.ts";
import { runRouter } from "./router.ts";

const USAGE = `Usage: maromflow run [--config-dir <dir>]

Watches the target repository and takes each labelled ticket to a merge-ready pull request.
Ctrl-C ends it, and the running Worker with it.

  --config-dir <dir>  Where ${POLICY_FILE} and the Job state are (default: ~/.config/maromflow)
`;

/** Aborts on the signals that ask a program to end. Caught every time: a second one is no kill. */
export function stopOnSignals(): AbortSignal {
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => stop.abort());
  }
  return stop.signal;
}

export async function routerCommand(args: string[]): Promise<number> {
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
    await runRouter({ configDir, signal: stopOnSignals() });
    return 0;
  } catch (error) {
    process.stderr.write(`maromflow run: ${(error as Error).message}\n`);
    // 2 for what a new start would not mend: the service then does not try one.
    const code = (error as NodeJS.ErrnoException).code ?? "";
    const wrong = error instanceof SettingsError || error instanceof SecondRouter;
    return wrong || code.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
  }
}
