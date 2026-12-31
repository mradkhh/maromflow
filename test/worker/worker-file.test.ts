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
  ["another shape", () => file("shape", '{"status":"done"}'), "summary must be"],
  ["an extra field", () => file("extra", `{"run":1,${valid.slice(1)}`), "it may hold only"],
  ["too large", () => file("large", valid + " ".repeat(300_000)), "larger than"],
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

const asked = (more: object, status = "blocked") =>
  readStageResult(file("asked", JSON.stringify({ status, summary: "s", ...more })));
const text = { target: 3, text: "Hello", reason: "Asked." };
const question = { question: "Which?", options: ["a", "b"], recommended: 2, why: "w" };

test("takes texts and a question, without what would not show", () => {
  const hidden = "He\u202ell\u200bo\u001b\t!  \r\n\r\nbye\n";
  expect(asked({ texts: [{ ...text, text: hidden, replyTo: 9 }] }, "done")).toMatchObject({
    result: { texts: [{ text: "Hello    !\n\nbye", replyTo: 9 }] },
  });
  expect(asked({ question })).toMatchObject({ result: { question } });
});

test.each([
  ["a text for another repository", { texts: [{ ...text, target: "other/repo#3" }] }],
  ["a target of 0", { texts: [{ ...text, target: 0 }] }],
  ["half a target", { texts: [{ ...text, target: 1.5 }] }],
  ["another field of a text", { texts: [{ ...text, repo: "other/repo" }] }],
  ["a text that shows nothing", { texts: [{ ...text, text: "\u200b \n" }] }],
  ["a long text", { texts: [{ ...text, text: "x".repeat(16_001) }] }],
  ["a text without a reason", { texts: [{ target: 3, text: "Hello" }] }],
  ["no text in the list", { texts: [] }],
  ["too many texts", { texts: Array(11).fill(text) }],
  ["one option", { question: { ...question, options: ["a"] } }],
  ["seven options", { question: { ...question, options: Array(7).fill("a") } }],
  ["a recommendation of no option", { question: { ...question, recommended: 3 } }],
  ["both texts and a question", { texts: [text], question }],
])("refuses %s", (_, more) => {
  expect(asked(more)).toHaveProperty("problem");
});

test("refuses a question with done", () => {
  expect(asked({ question }, "done")).toEqual({ problem: 'a question goes only with "blocked"' });
});
