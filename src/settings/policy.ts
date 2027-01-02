import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fields, SettingsError } from "./fields.ts";

export const POLICY_FILE = "policy.json";

/** What a Router holds in memory of the settings: it differs when the Policy or the key does. */
export function settingsPrint(configDir: string): string {
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  let key = "";
  try {
    key = read(readPolicy(configDir, { files: false }).app.keyFile);
  } catch {} // The Policy's own text tells then.
  return createHash("sha256")
    .update(`${read(join(configDir, POLICY_FILE))}\0${key}`)
    .digest("hex");
}

export const defaultConfigDir = () => join(homedir(), ".config", "maromflow");

export type AgentName = "claude" | "claude-local";

/** A model, with its effort and the agent that runs it. */
export interface Choice {
  model: string;
  effort?: string;
  /** Left out: `claude`. */
  agent?: "claude-local";
}

export interface Limits {
  /** Stages that run at once, and how many of them may be Verify or claude-local. */
  stages: number;
  verifyStages: number;
  claudeLocalStages: number;
  /** No new subscription Stage from here on, in % of the 5-hour window. */
  fiveHourStopPercent: number;
  /** How far above the Pace line the weekly use may be. */
  weeklyMarginPoints: number;
  /** No new subscription Stage from here on, in % of the weekly window. */
  weeklyStopPercent: number;
}

export interface Policy {
  repository: string;
  /** The local checkout of the target repo. */
  checkout: string;
  owner: string;
  app: { appId: string; installationId: string; keyFile: string };
  tokenFile: string;
  build: Choice;
  /** The Worker that proposes the tickets of a spec that has none. */
  split: Choice;
  /** The Worker that fixes a failed Verify or the findings of a Review. */
  fix: Choice;
  review: Choice;
  /**
   * After `after` failures of a fix loop, one more fix Worker with this choice, and then the Gate.
   * Without it a fix loop ends at `attempts`.
   */
  escalation?: Choice & { after: number };
  /** By label: what every Worker of a Job whose issue has it is run as. */
  overrides: Map<string, Choice>;
  stageTimeLimitMs: number;
  /** For one run of the install or verify command. */
  scriptTimeLimitMs: number;
  pollMs: number;
  /** How many times a Stage may fail before its Job stops. */
  attempts: number;
  limits: Limits;
  /** At this many limit hits of one Job in a row, with no window nearly full, a Gate opens. */
  limitRetries: number;
  /** The local server of claude-local. */
  claudeLocal?: { url: string; contextTokens?: number };
  /** How long after a push a commit without any check may still get one. */
  ciWaitMs: number;
  /** How long a limit hit pauses when no window reads as full. */
  limitWaitMs: number;
}

/**
 * Reads the Policy. Relative paths in it start at `configDir`. With `files: false` the checkout and
 * the token file are not looked at: `doctor` does that itself, to name the fix of each.
 */
export function readPolicy(configDir: string, { files = true } = {}): Policy {
  const path = join(configDir, POLICY_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new SettingsError(`cannot read the Policy ${path}: ${(error as Error).message}`);
  }
  const f = fields(path, text);
  const root = f.root([
    "repository",
    "checkout",
    "owner",
    "app",
    "tokenFile",
    "stages",
    "escalation",
    "overrides",
    "limits",
    "claudeLocal",
  ]);
  const app = f.object(root.app, "app", ["id", "installationId", "keyFile"]);
  const stages = f.object(root.stages, "stages", ["split", "build", "fix", "review"]);
  const stage = (value: unknown, path: string, more: string[] = []): Choice => {
    const given = f.object(value, path, ["model", "effort", "agent", ...more]);
    const agent = given.agent ?? "claude";
    if (agent !== "claude" && agent !== "claude-local") {
      f.fail(`${path}.agent`, 'must be "claude" or "claude-local"');
    }
    if (agent === "claude-local" && root.claudeLocal === undefined) {
      f.fail(`${path}.agent`, 'needs "claudeLocal" to say where the local server is');
    }
    return {
      model: f.text(given.model, `${path}.model`),
      ...(given.effort !== undefined && { effort: f.text(given.effort, `${path}.effort`) }),
      ...(agent === "claude-local" && { agent }),
    };
  };
  const build = stage(stages.build, "stages.build");

  let escalation: Policy["escalation"];
  if (root.escalation !== undefined) {
    const choice = stage(root.escalation, "escalation", ["after"]);
    const { after } = root.escalation as { after?: unknown };
    escalation = { ...choice, after: f.count(after, "escalation.after", 2) };
  }

  const overrides = new Map<string, Choice>();
  const labels = root.overrides ?? {};
  if (typeof labels !== "object" || Array.isArray(labels)) f.fail("overrides", "must be an object");
  for (const [label, choice] of Object.entries(labels as object)) {
    // GitHub does not tell labels apart by their case.
    const name = label.toLowerCase();
    if (!name.trim()) f.fail("overrides", "cannot name an empty label");
    if (overrides.has(name)) f.fail(`overrides.${label}`, "is there twice");
    overrides.set(name, stage(choice, `overrides.${label}`));
  }
  const limits = f.object(root.limits ?? {}, "limits", [
    "stageMinutes",
    "scriptSeconds",
    "pollSeconds",
    "attempts",
    "stages",
    "verifyStages",
    "claudeLocalStages",
    "fiveHourStopPercent",
    "weeklyMarginPoints",
    "weeklyStopPercent",
    "limitRetries",
    "limitWaitMinutes",
    "ciWaitMinutes",
  ]);

  const file = (value: unknown, field: string) => {
    const given = f.text(value, field);
    return resolve(configDir, given.startsWith("~/") ? join(homedir(), given.slice(2)) : given);
  };
  const id = (value: unknown, field: string) => {
    const given = String(value);
    return /^\d+$/.test(given) ? given : f.fail(field, "must be a number");
  };
  const repository = f.text(root.repository, "repository");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    f.fail("repository", 'must be "owner/name"');
  }
  const checkout = file(root.checkout, "checkout");
  if (files && !statSync(checkout, { throwIfNoEntry: false })?.isDirectory()) {
    f.fail("checkout", "must be the folder of a local checkout");
  }
  const tokenFile = file(root.tokenFile, "tokenFile");
  const token = statSync(tokenFile, { throwIfNoEntry: false });
  if (files && (!token?.isFile() || (token.mode & 0o077) !== 0)) {
    f.fail("tokenFile", "must be a file that only its owner can read (chmod 600)");
  }
  const stageMinutes = f.count(limits.stageMinutes, "limits.stageMinutes", 60);
  // A timer holds at most this many minutes.
  if (stageMinutes > 35_000) f.fail("limits.stageMinutes", "is too large");

  const scriptSeconds = f.count(limits.scriptSeconds, "limits.scriptSeconds", stageMinutes * 60);
  if (scriptSeconds > 2_000_000) f.fail("limits.scriptSeconds", "is too large");

  const pollSeconds = f.count(limits.pollSeconds, "limits.pollSeconds", 120);
  if (pollSeconds > 2_000_000) f.fail("limits.pollSeconds", "is too large");

  const count = (name: string, fallback: number, min = 1) =>
    f.count(limits[name], `limits.${name}`, fallback, min);
  const percent = (name: string, fallback: number, min = 1) => {
    const given = count(name, fallback, min);
    return given <= 100 ? given : f.fail(`limits.${name}`, "is a percentage, at most 100");
  };

  let claudeLocal: Policy["claudeLocal"];
  if (root.claudeLocal !== undefined) {
    const given = f.object(root.claudeLocal, "claudeLocal", ["url", "contextTokens"]);
    const url = f.text(given.url, "claudeLocal.url");
    // The sandbox opens this one port of this machine to the Worker, and no other host.
    if (!/^http:\/\/(127\.0\.0\.1|localhost):[1-9]\d{0,4}\/?$/.test(url)) {
      f.fail("claudeLocal.url", 'must be "http://127.0.0.1:<port>" or "http://localhost:<port>"');
    }
    if (Number(url.match(/:(\d+)\/?$/)?.[1]) > 65535) f.fail("claudeLocal.url", "has no such port");
    claudeLocal = {
      url: url.replace(/\/$/, ""),
      ...(given.contextTokens !== undefined && {
        contextTokens: f.count(given.contextTokens, "claudeLocal.contextTokens", 0),
      }),
    };
  }

  return {
    repository,
    checkout,
    owner: f.text(root.owner, "owner"),
    app: {
      appId: id(app.id, "app.id"),
      installationId: id(app.installationId, "app.installationId"),
      keyFile: file(app.keyFile ?? "github-app.pem", "app.keyFile"),
    },
    tokenFile,
    build,
    split: stages.split === undefined ? build : stage(stages.split, "stages.split"),
    fix: stages.fix === undefined ? build : stage(stages.fix, "stages.fix"),
    review: stages.review === undefined ? build : stage(stages.review, "stages.review"),
    ...(escalation && { escalation }),
    overrides,
    stageTimeLimitMs: stageMinutes * 60_000,
    scriptTimeLimitMs: scriptSeconds * 1000,
    pollMs: pollSeconds * 1000,
    attempts: f.count(limits.attempts, "limits.attempts", 3),
    limits: {
      stages: count("stages", 2),
      verifyStages: count("verifyStages", 1),
      claudeLocalStages: count("claudeLocalStages", 1),
      fiveHourStopPercent: percent("fiveHourStopPercent", 80),
      weeklyMarginPoints: percent("weeklyMarginPoints", 10, 0),
      weeklyStopPercent: percent("weeklyStopPercent", 90),
    },
    limitRetries: count("limitRetries", 5),
    ...(claudeLocal && { claudeLocal }),
    ciWaitMs: f.count(limits.ciWaitMinutes, "limits.ciWaitMinutes", 10, 0) * 60_000,
    limitWaitMs: f.count(limits.limitWaitMinutes, "limits.limitWaitMinutes", 30) * 60_000,
  };
}
