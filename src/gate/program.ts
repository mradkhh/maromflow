/**
 * `maromflow gate`: shows one Gate in its terminal and writes the owner's one answer. No LLM, and
 * no token or key: all it reads is the Job's state.
 */
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { readJob } from "../router/state.ts";
import { type Answer, parseAnswer, readAnswer, writeAnswer } from "./answer.ts";
import { dialogOf, type Turn } from "./dialog.ts";
import {
  BELL,
  CLEAR_SCREEN,
  CLEAR_SIGNAL,
  header,
  statusSignals,
  titleSignal,
  wrap,
} from "./text.ts";

/** A terminal in cooked mode keeps this much of a line, and drops the rest without a word. */
const LINE_BYTES = 4095;
/** Lines that arrive this close together are one paste. */
const PASTE_MS = 200;
/** Between the `working` report and the `blocked` one, so that Orca sees a change. */
const BLOCKED_AFTER_MS = 2000;

/** How the program says which answer it took. */
function taken(answer: Exclude<Answer, { answer: "texts" }>): string {
  if (answer.answer === "option") return `option ${answer.option}`;
  if (answer.answer === "free") return "your own words";
  return `${answer.answer}${"note" in answer ? ", with your note" : ""}`;
}

const USAGE = `Usage: maromflow gate --config-dir <dir> --job <issue> --id <id> [--alert]

Shows a Gate and takes its answer. The Router starts it in an Orca terminal.
`;

export async function gateCommand(args: string[]): Promise<number> {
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
  const issue = Number(number);
  const open = () => {
    const job = readJob(configDir, issue);
    return job?.gate?.id === id ? { job, gate: job.gate } : undefined;
  };
  const say = (text: string) => process.stdout.write(`${wrap(text)}\n`);
  const found = open();
  if (!found) {
    say("This Gate is closed.");
    return 0;
  }
  const { job, gate } = found;
  if (readAnswer(configDir, issue, gate)) {
    say("This Gate has its answer.");
    return 0;
  }

  process.stdout.write(`${CLEAR_SCREEN}${titleSignal(job, gate)}${header(job, gate)}`);
  let alert: NodeJS.Timeout | undefined;
  if (values.alert) {
    const [working, blocked] = statusSignals(job, gate);
    process.stdout.write(working);
    // The status marks the pane as waiting. An Orca window sends no push for the status of a
    // program that is no agent, and for a bell it does. Where the status does push, Orca takes a
    // bell in the same burst as part of it.
    alert = setTimeout(() => process.stdout.write(`${blocked}${BELL}`), BLOCKED_AFTER_MS);
  }

  const dialog = dialogOf(configDir, job, gate);
  // The terminal edits the line itself. Nothing is redrawn, which a phone shows garbled.
  const lines = createInterface({ input: process.stdin, terminal: false });
  let ended = false;
  // On a line of its own, with the typing under it.
  const prompt = () => process.stdout.write("\nYour answer:\n");
  /** Set while "stop" waits for its yes. */
  let confirming = false;
  const send = (answer: Answer) => {
    if (!open()) say("This Gate is closed.");
    else if (!writeAnswer(configDir, issue, gate, answer)) say("This Gate has its answer.");
    else if (answer.answer === "texts") say("All texts are answered.");
    else say(`Got it: ${taken(answer)}.`);
    ended = true;
    clearTimeout(alert);
    process.stdout.write(CLEAR_SIGNAL);
    lines.close();
  };
  /** The dialog's lines are wrapped where they are made. */
  const follow = ({ say: text, answer }: Turn) => {
    if (text !== undefined) process.stdout.write(`${text}\n`);
    if (answer) send(answer);
  };
  const take = (text: string, cut: boolean) => {
    if (ended) return;
    if (cut) {
      confirming = false;
      say(
        "That line is too long for the terminal, and its end is lost. Nothing was sent. " +
          "Send a shorter one.",
      );
    } else if (confirming) {
      confirming = false;
      if (/^y(es)?[.!]?$/i.test(text.trim())) return send({ answer: "stop" });
      say("Not stopped.");
    } else {
      const answer = parseAnswer(text);
      if (answer?.answer === "stop") {
        confirming = true;
        say("Stop the Job? Type yes to stop it.");
      } else if (answer?.answer === "hold") {
        return send(answer);
      } else if (!open()) {
        say("This Gate is closed.");
        ended = true;
        return lines.close();
      } else {
        follow(dialog.take(text));
      }
    }
    if (!ended) prompt();
  };
  let pasted: string[] = [];
  let pause: NodeJS.Timeout | undefined;
  lines.on("line", (line) => {
    pasted.push(line);
    clearTimeout(pause);
    pause = setTimeout(() => {
      const all = pasted;
      pasted = [];
      take(
        all.join("\n"),
        all.some((one) => Buffer.byteLength(one) >= LINE_BYTES),
      );
    }, PASTE_MS);
  });
  const closed = new Promise((resolve) => lines.once("close", resolve));
  follow(dialog.open());
  if (!ended) prompt();
  // The end of the input is no answer: the Gate stays, and the Router opens it again.
  await closed;
  clearTimeout(pause);
  clearTimeout(alert);
  process.stdin.destroy();
  return 0;
}
