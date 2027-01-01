/**
 * The start rules for subscription Stages: what a status line says about the limit windows, when
 * that stops new Stages, and what is kept of it. A Worker writes what is read here, so it is
 * checked, and no reading can block for longer than one window.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Limits } from "../settings/policy.ts";

export const PACE_FILE = "pace.json";

const HOUR = 60 * 60_000;
export const WINDOW_MS = { fiveHour: 5 * HOUR, week: 7 * 24 * HOUR } as const;

/** One limit window: the share used, in %, and when it resets, in milliseconds since 1970. */
export interface Window {
  used: number;
  resetsAt: number;
}

export interface Reading {
  fiveHour?: Window;
  week?: Window;
}

export interface Stop {
  reason: string;
  /** When new Stages may start again. */
  until: number;
}

const object = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const within = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;

/** The estimate that a status line gives for the session, if it is a believable one. */
export function statusCost(text: string): number | undefined {
  try {
    const cost = object(object(JSON.parse(text)).cost).total_cost_usd;
    return within(cost, 1_000_000) ? cost : undefined;
  } catch {
    return undefined;
  }
}

/** The windows of a status line's JSON. A window that cannot be true is left out. */
export function parseStatus(text: string, now: number): Reading {
  let limits: Record<string, unknown>;
  try {
    limits = object(object(JSON.parse(text)).rate_limits);
  } catch {
    return {};
  }
  const window = (value: unknown, length: number): Window | undefined => {
    const { used_percentage: used, resets_at: seconds } = object(value);
    if (!within(used, 100) || typeof seconds !== "number") return undefined;
    const resetsAt = seconds * 1000;
    // A reset further away than the window is long is made up.
    return resetsAt > now && resetsAt - now <= length ? { used, resetsAt } : undefined;
  };
  const fiveHour = window(limits.five_hour, WINDOW_MS.fiveHour);
  const week = window(limits.seven_day, WINDOW_MS.week);
  return { ...(fiveHour && { fiveHour }), ...(week && { week }) };
}

/** Whether a Pace stop is on, and until when. A window past its reset counts as 0 %. */
export function paceStop(
  { fiveHour, week }: Reading,
  limits: Limits,
  now: number,
): Stop | undefined {
  const stops: Stop[] = [];
  const percent = (used: number) => `${Math.round(used)} %`;
  if (fiveHour && fiveHour.resetsAt > now && fiveHour.used >= limits.fiveHourStopPercent) {
    const reason = `the 5-hour limit is at ${percent(fiveHour.used)}`;
    stops.push({ reason, until: fiveHour.resetsAt });
  }
  if (week && week.resetsAt > now) {
    const { used, resetsAt } = week;
    const start = resetsAt - WINDOW_MS.week;
    const line = ((now - start) / WINDOW_MS.week) * 100;
    if (used >= limits.weeklyStopPercent) {
      stops.push({ reason: `the weekly limit is at ${percent(used)}`, until: resetsAt });
    } else if (used - line > limits.weeklyMarginPoints) {
      const until = start + ((used - limits.weeklyMarginPoints) / 100) * WINDOW_MS.week;
      const reason = `the weekly limit is at ${percent(used)}, ahead of the Pace line at ${percent(line)}`;
      stops.push({ reason, until: Math.ceil(until) });
    }
  }
  return stops.sort((a, b) => b.until - a.until)[0];
}

/** From here a window counts as the one that a limit hit was about. */
const NEARLY_FULL = 90;

/** The resets of the windows that read nearly full. */
const fullResets = ({ fiveHour, week }: Reading, now: number) =>
  [fiveHour, week].flatMap((window) =>
    window && window.resetsAt > now && window.used >= NEARLY_FULL ? [window.resetsAt] : [],
  );

/** When a Stage may start again after a Worker hit a limit. */
export function limitEnd(reading: Reading, now: number, waitMs: number): number {
  const full = fullResets(reading, now);
  // The first to reset: if the other is still full, its own rule or the next hit says so.
  return full.length > 0 ? Math.min(...full) : now + waitMs;
}

/** Two resets this close are of one window. */
const SAME_WINDOW_MS = 60_000;

/**
 * What is kept of one window as a new reading arrives. Use only grows within a window, so of two
 * readings of one the higher is the newer, and a Worker that is behind cannot lift a Pace stop.
 */
function newer(before: Window | undefined, found: Window | undefined): Window | undefined {
  if (!before || !found) return found ?? before;
  if (Math.abs(found.resetsAt - before.resetsAt) <= SAME_WINDOW_MS) {
    return { used: Math.max(before.used, found.used), resetsAt: found.resetsAt };
  }
  return found.resetsAt > before.resetsAt ? found : before;
}

interface Saved extends Reading {
  /** Until when a limit hit pauses new subscription Stages. */
  limitUntil?: number;
  /** The Pace stop as it is now, for whoever wants to show it. */
  stop?: Stop;
}

/** What was saved, as far as it can be true: the file may be old, or changed by hand. */
function load(file: string, now: number): Saved {
  let saved: Record<string, unknown>;
  try {
    saved = object(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
  const window = (value: unknown, length: number): Window | undefined => {
    const { used, resetsAt } = object(value);
    const good = within(used, 100) && within(resetsAt, now + length);
    return good ? { used, resetsAt: resetsAt as number } : undefined;
  };
  const fiveHour = window(saved.fiveHour, WINDOW_MS.fiveHour);
  const week = window(saved.week, WINDOW_MS.week);
  const { limitUntil } = saved;
  return {
    ...(fiveHour && { fiveHour }),
    ...(week && { week }),
    ...(within(limitUntil, now + WINDOW_MS.week) && { limitUntil }),
  };
}

const when = (time: number) => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function createPace(options: {
  configDir: string;
  limits: Limits;
  limitWaitMs: number;
  now: () => number;
  log: (line: string) => void;
}) {
  const { configDir, limits, limitWaitMs, now, log } = options;
  const file = join(configDir, PACE_FILE);
  const saved = load(file, now());
  let stopped = false;

  function save() {
    const next = `${file}.new`;
    writeFileSync(next, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, file);
  }
  // Nothing of an earlier run's Pace stop stays unless it still holds.
  save();

  /** The Pace stop that is on now. Saved, and logged once as it starts and once as it ends. */
  function stop(): Stop | undefined {
    const at = now();
    const { limitUntil } = saved;
    const hit =
      limitUntil !== undefined && limitUntil > at
        ? { reason: "a Worker hit a usage limit", until: limitUntil }
        : undefined;
    const rule = paceStop(saved, limits, at);
    const found = hit && (!rule || hit.until >= rule.until) ? hit : rule;
    if (found && !stopped) {
      log(
        `Pace stop: ${found.reason}; new Stages on the subscription wait until ${when(found.until)}`,
      );
    } else if (!found && stopped) {
      log("Pace stop over; new Stages start again");
    }
    stopped = found !== undefined;
    if (JSON.stringify(found) !== JSON.stringify(saved.stop)) {
      if (found) saved.stop = found;
      else delete saved.stop;
      save();
    }
    return found;
  }

  return {
    stop,
    /** Whether any status line has given a window yet. */
    hasReading: () => saved.fiveHour !== undefined || saved.week !== undefined,
    /** Takes what a status line says. True when it is the first reading there is. */
    read(text: string): boolean {
      const reading = parseStatus(text, now());
      if (!reading.fiveHour && !reading.week) return false;
      const first = saved.fiveHour === undefined && saved.week === undefined;
      const before = JSON.stringify(saved);
      const fiveHour = newer(saved.fiveHour, reading.fiveHour);
      const week = newer(saved.week, reading.week);
      Object.assign(saved, { ...(fiveHour && { fiveHour }), ...(week && { week }) });
      if (JSON.stringify(saved) !== before) save();
      return first;
    },
    /**
     * A Worker stopped on a limit: no new subscription Stage of any Job until it is over. True
     * when a window reads nearly full, which explains the hit.
     */
    limitHit(): boolean {
      const full = fullResets(saved, now()).length > 0;
      const until = limitEnd(saved, now(), limitWaitMs);
      saved.limitUntil = Math.max(until, saved.limitUntil ?? 0);
      save();
      stop();
      return full;
    },
  };
}

export type Pace = ReturnType<typeof createPace>;
