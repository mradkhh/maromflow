import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import manifest from "../package.json" with { type: "json" };

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function maromflow(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("prints its version", () => {
  const run = maromflow("--version");
  expect(run.stdout).toBe(`${manifest.version}\n`);
  expect(run.status).toBe(0);
});

test("prints the usage on request", () => {
  const run = maromflow("--help");
  expect(run.stdout).toContain("Usage: maromflow <command>");
  expect(run.status).toBe(0);
});

test("refuses an unknown command", () => {
  const run = maromflow("nonsense");
  expect(run.stderr).toContain('unknown command "nonsense"');
  expect(run.status).toBe(2);
});

test("shows the usage as an error when no command is given", () => {
  const run = maromflow();
  expect(run.stderr).toContain("Usage: maromflow <command>");
  expect(run.status).toBe(2);
});
