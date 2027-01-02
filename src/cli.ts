#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE = `Usage: maromflow <command>

Commands:
  setup          Set maromflow up, step by step
  doctor         Check what maromflow needs (--help for more)
  run            Take labelled tickets to merge-ready pull requests (--help for more)
  status         Show what each Job is at
  stop <issue>   End a Job's Worker and put the Job on Hold
  gate           Show a Gate and take its answer (the Router starts it)
  notice         Show an Exit notice (the Router starts it)
  run-worker     Run one Worker in the sandbox (--help for its options)
  outbox-check   Check the GitHub App against a throwaway repo (--help for more)

Options:
  -h, --help     Show this help
  -v, --version  Show the version
`;

function version(): string {
  const manifest = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return (JSON.parse(manifest) as { version: string }).version;
}

async function main(args: string[]): Promise<number> {
  if (args[0] === "setup") {
    const { setupCommand } = await import("./setup/command.ts");
    return setupCommand(args.slice(1));
  }
  if (args[0] === "doctor") {
    const { doctorCommand } = await import("./doctor/command.ts");
    return doctorCommand(args.slice(1));
  }
  if (args[0] === "run") {
    const { routerCommand } = await import("./router/command.ts");
    return routerCommand(args.slice(1));
  }
  if (args[0] === "status") {
    const { statusCommand } = await import("./router/status.ts");
    return statusCommand(args.slice(1));
  }
  if (args[0] === "stop") {
    const { stopCommand } = await import("./router/stop-command.ts");
    return stopCommand(args.slice(1));
  }
  if (args[0] === "gate") {
    const { gateCommand } = await import("./gate/program.ts");
    return gateCommand(args.slice(1));
  }
  if (args[0] === "notice") {
    const { noticeCommand } = await import("./gate/notice.ts");
    return noticeCommand(args.slice(1));
  }
  if (args[0] === "run-worker") {
    const { runWorkerCommand } = await import("./worker/command.ts");
    return runWorkerCommand(args.slice(1));
  }
  if (args[0] === "outbox-check") {
    const { outboxCheck } = await import("./outbox/check.ts");
    return outboxCheck(args.slice(1));
  }

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  const [command] = positionals;
  if (command !== undefined) {
    process.stderr.write(`maromflow: unknown command "${command}"\n\n${USAGE}`);
    return 2;
  }
  if (values.version) {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`maromflow: ${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
}
