import { accessSync, constants, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { AgentName } from "../settings/policy.ts";
import { quote } from "./quote.ts";

/** The folders and choices of one Worker that an agent is started with. */
export interface AgentStage {
  cloneDir: string;
  /** The Worker's own config folder, writable. */
  configDir: string;
  /** Read-only inside the sandbox. */
  controlDir: string;
  /** Where the latest that a status line is given goes, in one piece. */
  statusFile: string;
  /** The agent appends one line per event: `started`, `turn-end`, `turn-error` or `limit`. */
  eventsFile: string;
  model: string;
  effort?: string | undefined;
  message: string;
}

export interface AgentLaunch {
  argv: string[];
  env: Record<string, string>;
  /** Paths the program needs to read, besides the system folders. */
  readPaths: string[];
}

/** What maromflow needs to know about an agent to run it as a Worker. */
export interface Agent {
  name: AgentName;
  /**
   * The variable the agent reads its login token from. The Worker gets a placeholder there.
   * Without it there is no login, and the token file is not read.
   */
  credentialEnv?: string;
  /**
   * The agent's model API. Only these requests to its host pass. The real token is put, on the
   * host, into their `Authorization` header; it stays out of the sandbox as long as none of these
   * paths sends that header back in its answer.
   */
  api: {
    /** `host`, or `host:port` when the port is not 443. */
    host: string;
    /** Each as `METHOD /path`, without the query. */
    requests: string[];
    /** Plain HTTP: a server on this machine. */
    plain?: true;
  };
  /**
   * The agent runs on a subscription with limit windows. Without them nothing a Worker says is
   * taken as a limit hit: it would pause every subscription Stage.
   */
  limits: boolean;
  /** Hosts that no Worker of this agent may reach, whatever else is allowed. */
  deniedHosts?: string[];
  prepare(stage: AgentStage): AgentLaunch;
}

/** Where `name` is, links followed. Throws when it is not on PATH. */
export function findProgram(name: string): string {
  if (name.includes("/")) return realpathSync(resolve(name));
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return realpathSync(join(dir, name));
    } catch {}
  }
  throw new Error(`${name} is not on PATH`);
}

const CLAUDE_API = "api.anthropic.com";
const MESSAGES = ["POST /v1/messages", "POST /v1/messages/count_tokens"];

interface Program {
  bin?: string;
  readPaths?: string[];
}

/** Claude Code as a Worker: what both of its ways to a model share. */
function claudeCode(
  options: Program,
  stage: AgentStage,
  model: {
    env: Record<string, string>;
    /** `StopFailure`, which is also how a usage limit shows. */
    limits: boolean;
  },
): AgentLaunch {
  const bin = findProgram(options.bin ?? "claude");

  // The first-run questions, answered in advance.
  writeFileSync(
    join(stage.configDir, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      projects: { [stage.cloneDir]: { hasTrustDialogAccepted: true } },
    }),
  );

  const events = quote(stage.eventsFile);
  const hook = (command: string) => [{ hooks: [{ type: "command", command }] }];
  const settings = join(stage.controlDir, "settings.json");
  // Written beside and moved over, so that the Router never reads half of it.
  const beside = quote(`${stage.statusFile}.`);
  const status = `cat > ${beside}$$ && mv -f ${beside}$$ ${quote(stage.statusFile)}`;
  writeFileSync(
    settings,
    JSON.stringify({
      skipDangerousModePermissionPrompt: true,
      // No dialog and no question may wait for a human.
      enableAllProjectMcpServers: true,
      permissions: { deny: ["AskUserQuestion"] },
      ...(model.limits && { statusLine: { type: "command", command: status } }),
      hooks: {
        UserPromptSubmit: hook(`echo started >> ${events}`),
        Stop: hook(`echo turn-end >> ${events}`),
        StopFailure: hook(
          model.limits
            ? `if grep -Eq '"error"[[:space:]]*:[[:space:]]*"rate_limit"'; then echo limit; ` +
                `else echo turn-error; fi >> ${events}`
            : `echo turn-error >> ${events}`,
        ),
      },
    }),
  );

  return {
    argv: [
      bin,
      "--permission-mode",
      "bypassPermissions",
      "--model",
      stage.model,
      ...(stage.effort ? ["--effort", stage.effort] : []),
      "--settings",
      settings,
      stage.message,
    ],
    env: {
      CLAUDE_CONFIG_DIR: stage.configDir,
      DISABLE_AUTOUPDATER: "1",
      // So that the end of a turn means that nothing is still running.
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      ...model.env,
    },
    readPaths: [bin, ...(options.readPaths ?? [])],
  };
}

export function claudeAgent(options: Program = {}): Agent {
  return {
    name: "claude",
    limits: true,
    credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    api: { host: CLAUDE_API, requests: MESSAGES },
    prepare: (stage) => claudeCode(options, stage, { env: {}, limits: true }),
  };
}

/** Claude Code with a model that a server on this machine runs. It uses no subscription. */
export function claudeLocalAgent(
  options: Program & { url: string; contextTokens?: number },
): Agent {
  const { url, contextTokens } = options;
  return {
    name: "claude-local",
    limits: false,
    api: { host: new URL(url).host, requests: MESSAGES, plain: true },
    deniedHosts: [CLAUDE_API],
    prepare(stage) {
      const { model } = stage;
      const aliases = ["OPUS", "SONNET", "HAIKU", "FABLE"];
      const env = {
        ANTHROPIC_BASE_URL: url,
        // Not a secret: with it, Claude Code asks for no login.
        ANTHROPIC_AUTH_TOKEN: "maromflow-local",
        ANTHROPIC_MODEL: model,
        ...Object.fromEntries(aliases.map((name) => [`ANTHROPIC_DEFAULT_${name}_MODEL`, model])),
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ...(contextTokens !== undefined && {
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextTokens),
        }),
      };
      return claudeCode(options, stage, { env, limits: false });
    },
  };
}
