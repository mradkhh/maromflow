/** `maromflow notice`: shows the Exit notice of a Job. It takes no answer. */
import { parseArgs } from "node:util";
import { jobTotal } from "../router/ledger.ts";
import { readJob } from "../router/state.ts";
import { BELL, CLEAR_SCREEN, noticeSignals, noticeText, noticeTitle } from "./text.ts";

/** Between the `working` report and the `blocked` one, so that Orca sees a change. */
const BLOCKED_AFTER_MS = 2000;

const USAGE = `Usage: maromflow notice --config-dir <dir> --job <issue> --id <id> [--alert]

Shows the Exit notice of a Job. The Router starts it in an Orca terminal.
`;

export async function noticeCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      "config-dir": { type: "string" },
      job: { type: "string" },
      id: { type: "string" },
      alert: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const { job: number, id, help } = values;
  const configDir = values["config-dir"];
  if (help || !configDir || !number || !id) {
    process.stdout.write(USAGE);
    return help ? 0 : 2;
  }
  const job = readJob(configDir, Number(number));
  if (!job?.watch || job.watch.notice?.id !== id) {
    process.stdout.write("This notice is out of date.\n");
    return 0;
  }
  process.stdout.write(`${CLEAR_SCREEN}\x1b]0;${noticeTitle(job.issue)}\x07`);
  const total = jobTotal(configDir, job.issue);
  process.stdout.write(noticeText(job.issue, job.watch, job.summary, total));
  let alert: NodeJS.Timeout | undefined;
  if (values.alert) {
    const [working, blocked] = noticeSignals(job.issue, job.watch.title);
    process.stdout.write(working);
    // As a Gate does it: the status marks the pane, and the bell sends the push.
    alert = setTimeout(() => process.stdout.write(`${blocked}${BELL}`), BLOCKED_AFTER_MS);
  }
  // It stays until its terminal is closed, so that it can be read at any time.
  await new Promise((resolve) => process.stdin.on("data", () => {}).once("end", resolve));
  clearTimeout(alert);
  return 0;
}
