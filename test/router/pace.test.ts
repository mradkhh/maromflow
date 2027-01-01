// The Pace rules as a function of a reading and the time, and what is taken from a status line.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  createPace,
  limitEnd,
  paceStop,
  parseStatus,
  statusCost,
  WINDOW_MS,
} from "../../src/router/pace.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2027-01-10T12:00:00Z");
const LIMITS = {
  stages: 2,
  verifyStages: 1,
  claudeLocalStages: 1,
  fiveHourStopPercent: 80,
  weeklyMarginPoints: 10,
  weeklyStopPercent: 90,
};

/** A 5-hour window that resets in `left`. */
const fiveHour = (used: number, left = HOUR) => ({ used, resetsAt: NOW + left });
/** A weekly window of which `passed` days are over. */
const week = (used: number, passed: number) => ({
  used,
  resetsAt: NOW + WINDOW_MS.week - passed * DAY,
});
/** When the Pace line plus the margin reaches `used`, in days from the window's start. */
const caughtUp = (used: number) => ((used - 10) / 100) * 7;

describe("paceStop", () => {
  test.each([
    ["no reading", {}],
    ["a 5-hour window below the limit", { fiveHour: fiveHour(79.9) }],
    ["a 5-hour window past its reset", { fiveHour: fiveHour(100, 0) }],
    ["a week on the Pace line", { week: week(50, 3.5) }],
    ["a week 10 points above the line, and no more", { week: week(60, 3.5) }],
    ["a week past its reset", { week: week(100, 7) }],
  ])("starts with %s", (_, reading) => {
    expect(paceStop(reading, LIMITS, NOW)).toBeUndefined();
  });

  test.each([
    ["the 5-hour limit until the reset", { fiveHour: fiveHour(80) }, NOW + HOUR, "5-hour"],
    [
      "a week too far ahead until the line catches up",
      { week: week(61, 3.5) },
      NOW - 3.5 * DAY + caughtUp(61) * DAY,
      "Pace line",
    ],
    ["90 % of the week until the reset", { week: week(90, 6.9) }, NOW + 0.1 * DAY, "weekly"],
    [
      "both until the later of the two, the week",
      { fiveHour: fiveHour(85), week: week(95, 3) },
      NOW + 4 * DAY,
      "weekly",
    ],
    [
      "both until the later of the two, the 5 hours",
      { fiveHour: fiveHour(85, 4 * HOUR), week: week(90, 6.95) },
      NOW + 4 * HOUR,
      "5-hour",
    ],
  ])("stops at %s", (_, reading, until, reason) => {
    const stop = paceStop(reading, LIMITS, NOW);
    expect(stop?.reason).toContain(reason);
    expect(Math.abs((stop?.until ?? 0) - until)).toBeLessThanOrEqual(2);
  });

  test("is over at the time it names", () => {
    const reading = { week: week(70, 1) };
    const until = paceStop(reading, LIMITS, NOW)?.until as number;
    expect(paceStop(reading, LIMITS, until - 1000)).toBeDefined();
    expect(paceStop(reading, LIMITS, until)).toBeUndefined();
  });

  test("takes its numbers from the Policy", () => {
    const strict = { ...LIMITS, fiveHourStopPercent: 20, weeklyMarginPoints: 0 };
    expect(paceStop({ fiveHour: fiveHour(20) }, strict, NOW)).toBeDefined();
    expect(paceStop({ week: week(51, 3.5) }, strict, NOW)).toBeDefined();
  });
});

describe("a status line", () => {
  const seconds = (time: number) => Math.round(time / 1000);
  const line = (five: object, seven: object = {}) =>
    JSON.stringify({ rate_limits: { five_hour: five, seven_day: seven } });

  test("gives both windows", () => {
    const text = line(
      { used_percentage: 12.5, resets_at: seconds(NOW + HOUR) },
      { used_percentage: 40, resets_at: seconds(NOW + DAY) },
    );
    expect(parseStatus(text, NOW)).toEqual({
      fiveHour: { used: 12.5, resetsAt: NOW + HOUR },
      week: { used: 40, resetsAt: NOW + DAY },
    });
  });

  test.each([
    ["above 100 %", { used_percentage: 101, resets_at: seconds(NOW + HOUR) }],
    ["below 0 %", { used_percentage: -1, resets_at: seconds(NOW + HOUR) }],
    ["as text", { used_percentage: "99", resets_at: seconds(NOW + HOUR) }],
    ["without a reset", { used_percentage: 99 }],
    ["that has reset", { used_percentage: 99, resets_at: seconds(NOW) }],
    ["longer than it can be", { used_percentage: 99, resets_at: seconds(NOW + 5 * HOUR + 2000) }],
    ["in the far future", { used_percentage: 99, resets_at: 1e300 }],
  ])("leaves out a window %s", (_, window) => {
    expect(parseStatus(line(window), NOW)).toEqual({});
  });

  test.each(["", "not JSON", "null", "[]", '{"rate_limits":null}', "{}"])(
    "gives nothing of %j",
    (text) => {
      expect(parseStatus(text, NOW)).toEqual({});
      expect(statusCost(text)).toBeUndefined();
    },
  );

  test("gives a cost only if it can be one", () => {
    const cost = (value: unknown) =>
      statusCost(JSON.stringify({ cost: { total_cost_usd: value } }));
    expect(cost(0.42)).toBe(0.42);
    expect([cost(-1), cost("1"), cost(1e30), cost(null)]).toEqual(Array(4).fill(undefined));
  });
});

test("a Worker that is behind lifts no Pace stop", () => {
  const dir = mkdtempSync(join(tmpdir(), "maromflow-pace-"));
  const log = () => {};
  const options = { configDir: dir, limits: LIMITS, limitWaitMs: 1000, now: () => NOW, log };
  const pace = createPace(options);
  const read = (used: number, left: number) =>
    pace.read(
      JSON.stringify({
        rate_limits: { five_hour: { used_percentage: used, resets_at: (NOW + left) / 1000 } },
      }),
    );
  read(85, HOUR);
  // The same window, with a reset that is a few seconds off.
  read(40, HOUR + 5000);
  expect(pace.stop()?.reason).toContain("85 %");
  // An earlier window is an old one.
  read(10, HOUR / 2);
  expect(pace.stop()?.reason).toContain("85 %");
  // A later window is a new one, whatever it reads.
  read(5, 4 * HOUR);
  expect(pace.stop()).toBeUndefined();
  rmSync(dir, { recursive: true });
});

test("a limit hit waits for the reset of the window that is nearly full, else as long as set", () => {
  const wait = 30 * 60_000;
  expect(limitEnd({}, NOW, wait)).toBe(NOW + wait);
  expect(limitEnd({ fiveHour: fiveHour(50) }, NOW, wait)).toBe(NOW + wait);
  expect(limitEnd({ fiveHour: fiveHour(97) }, NOW, wait)).toBe(NOW + HOUR);
  // Both full: the first to reset.
  expect(limitEnd({ fiveHour: fiveHour(97), week: week(99, 5) }, NOW, wait)).toBe(NOW + HOUR);
});
