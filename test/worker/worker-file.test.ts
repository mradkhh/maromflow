import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { readStageResult } from "../../src/worker/worker-file.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "maromflow-file-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const valid = JSON.stringify({ status: "blocked", summary: "which colour?" });
function file(name: string, content: string) {
  writeFileSync(join(root, name), content);
  return join(root, name);
}

function made(name: string, make: (path: string) => unknown) {
  make(join(root, name));
  return join(root, name);
}

test("accepts a regular file of the expected shape", () => {
  expect(readStageResult(file("ok", valid))).toEqual({
    result: { status: "blocked", summary: "which colour?" },
  });
});

test.each([
  ["missing", () => join(root, "nothing"), "there is no file"],
  ["not JSON", () => file("text", "done"), "it is not JSON"],
  ["another shape", () => file("shape", '{"status":"done"}'), "it is not {"],
  ["an extra field", () => file("extra", `{"run":1,${valid.slice(1)}`), "it is not {"],
  ["too large", () => file("large", valid + " ".repeat(70_000)), "larger than"],
  ["a folder", () => made("folder", mkdirSync), "not a regular file"],
  ["a pipe", () => made("pipe", (path) => execFileSync("mkfifo", [path])), "not a regular file"],
  ["a link", () => made("link", (path) => symlinkSync(file("to", valid), path)), "a link"],
  [
    "in a linked folder",
    () => {
      file("inner", valid);
      symlinkSync(root, join(root, "alias"));
      return join(root, "alias", "inner");
    },
    "folder is a link",
  ],
])("refuses a file that is %s", (_, make, problem) => {
  expect(readStageResult(make())).toEqual({ problem: expect.stringContaining(problem) });
});
