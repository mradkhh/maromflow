#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE = `Usage: maromflow <command>

Commands:
  run-worker     Run one Worker in the sandbox (--help for its options)

Options:
  -h, --help     Show this help
  -v, --version  Show the version
`;

function version(): string {
  const manifest = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return (JSON.parse(manifest) as { version: string }).version;
}

async function main(args: string[]): Promise<number> {
  if (args[0] === "run-worker") {
    const { runWorkerCommand } = await import("./worker/command.ts");
    return runWorkerCommand(args.slice(1));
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

process.exitCode = await main(process.argv.slice(2));
