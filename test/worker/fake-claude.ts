// A stand-in for Claude Code, scripted by files of the Job brief, or of the folder FAKE_SCRIPTS:
// it runs `script.sh` as its first turn and `reminder.sh` when a message is typed into it, and
// fires the hooks of its settings file. A script is given the status line's command as STATUSLINE,
// to feed it JSON as Claude Code does.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// An agent that cannot start.
if (existsSync(join(process.env.FAKE_SCRIPTS ?? "", "no-start"))) process.exit(1);

const args = process.argv.slice(2);
const message = args.at(-1) as string;
const brief = message.match(/Read the Job brief in (\S+),/)?.[1] as string;
const result = message.match(/Stage result: (\S+)$/)?.[1] as string;
const out = dirname(result);
const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1] as string, "utf8"));
const config = JSON.parse(
  readFileSync(join(process.env.CLAUDE_CONFIG_DIR as string, ".claude.json"), "utf8"),
);
writeFileSync(join(out, "argv.json"), JSON.stringify(args));

const fire = (event: string, input: object = {}) =>
  spawnSync("sh", ["-c", settings.hooks[event][0].hooks[0].command], {
    input: JSON.stringify(input),
  });

function turn(name: string) {
  const inBrief = join(brief, name);
  const script = existsSync(inBrief) ? inBrief : join(process.env.FAKE_SCRIPTS ?? brief, name);
  fire("UserPromptSubmit");
  const STATUSLINE = settings.statusLine?.command ?? "";
  const env = { ...process.env, BRIEF: brief, OUT: out, RESULT: result, STATUSLINE };
  const code = existsSync(script)
    ? spawnSync("bash", [script], { env, stdio: "inherit" }).status
    : 0;
  if (code === 7) process.exit(0);
  if (code === 42) fire("StopFailure", { error: "rate_limit" });
  else fire("Stop");
}

// Without the answers given in advance, or when the brief asks for it, a dialog waits for a human.
const dialog =
  !config.hasCompletedOnboarding ||
  !config.projects?.[process.cwd()]?.hasTrustDialogAccepted ||
  existsSync(join(brief, "dialog"));
if (!dialog) turn("script.sh");

let seen = "";
setInterval(() => {
  const sent = process.env.FAKE_SENT;
  if (dialog || !sent || !existsSync(sent)) return;
  const text = readFileSync(sent, "utf8");
  if (text === seen) return;
  seen = text;
  turn("reminder.sh");
}, 50);
