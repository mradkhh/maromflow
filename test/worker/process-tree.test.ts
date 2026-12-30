import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import { killProcess, startTime } from "../../src/worker/process-tree.ts";

test("a process that only has the number of an earlier one is not killed", async () => {
  const child = spawn("sleep", ["30"]);
  const ended = new Promise((done) => child.on("exit", done));
  const pid = child.pid as number;
  const start = startTime(pid) as string;

  expect(killProcess(pid, `${Number(start) - 1}`)).toBe(false);
  expect(child.exitCode).toBeNull();
  expect(startTime(pid)).toBe(start);

  expect(killProcess(pid, start)).toBe(true);
  await ended;
  expect(child.signalCode).toBe("SIGKILL");
});
