import { expect, test } from "vitest";
import { readMarker } from "../../src/outbox/marker.ts";
import { neutraliseCommit } from "../../src/outbox/neutralise.ts";

test.each([
  "fix(auth): x",
  "Fixes the widgets, closes the dialog and resolves it",
  "Signed-off-by: Ada <ada@example.com>",
  "Co-authored-by: Claude <noreply@anthropic.com>",
  "Return Map<string, number> & <b>more</b> &#64;x",
  "See https://github.com/o/r and https://example.com/issues/1",
])("leaves a commit message without a reference or a mention as it is: %s", (message) => {
  expect(neutraliseCommit(message)).toBe(message);
});

test.each([
  ["fixes: #1", /#1/],
  ["Closes GH-1", /GH-1/i],
  ["closes gh-12", /GH-1/i],
  ["Fixes https://github.com/o/r/issues/1", /github\.com/],
  ["See http://www.github.com/o/r/pull/2", /github\.com/],
  ["Resolves o/r#1", /#1/],
  ["thanks (@user)", /@user/],
  ["ping @org/team", /@org/],
  ["@first thing", /@first/],
])("breaks what would refer or notify: %s", (message, live) => {
  const made = neutraliseCommit(message);
  expect(made).not.toMatch(live);
  expect(made.replaceAll("\u200B", "")).toBe(message);
});

test("leaves no maromflow marker to be read", () => {
  const marker = "<!-- maromflow:pr job=1 stage=publish attempt=1 -->";
  expect(readMarker(marker)).toBeDefined();
  expect(readMarker(neutraliseCommit(marker))).toBeUndefined();
});
