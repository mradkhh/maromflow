import { expect, test } from "vitest";
import { outputTail } from "../../src/worker/output.ts";

test("keeps the end of an output, as plain text", () => {
  expect(outputTail("\u001b[31mred\u001b[0m\r\nend\0", 100)).toBe("red\nend");
  const long = outputTail(`${"a".repeat(100)}end`, 10);
  expect(long).toBe("[… the start is left out]\naaaaaaaend");
});

test("takes no time over a hostile output", () => {
  // Stripping the whole of this takes many seconds, and four times as much of it, minutes.
  const started = performance.now();
  outputTail("\u001b]".repeat(128 * 1024), 32 * 1024);
  expect(performance.now() - started).toBeLessThan(5000);
});
