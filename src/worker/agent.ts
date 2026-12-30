import { accessSync, constants, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { quote } from "./quote.ts";

/** The folders and choices of one Worker that an agent is started with. */
export interface AgentStage {
  cloneDir: string;
  /** The Worker's own config folder, writable. */
  configDir: string;
  /** Read-only inside the sandbox. */
  controlDir: string;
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
  /** The variable the agent reads its login token from. The Worker gets a placeholder there. */
  credentialEnv: string;
  /**
   * The agent's model API. The real token is put, on the host, into the `Authorization` header of
   * these requests only; every other request to this host is refused. The token stays out of the
   * sandbox as long as none of these paths sends that header back in its answer.
   */
  api: {
    /** `host`, or `host:port` when the port is not 443. */
    host: string;
    /** Each as `METHOD /path`, without the query. */
    requests: string[];
  };
  prepare(stage: AgentStage): AgentLaunch;
}

function findProgram(name: string): string {
  if (name.includes("/")) return realpathSync(resolve(name));
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return realpathSync(join(dir, name));
    } catch {}
  }
  throw new Error(`${name} is not on PATH`);
}

export function claudeAgent(options: { bin?: string; readPaths?: string[] } = {}): Agent {
  return {
    credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    api: {
      host: "api.anthropic.com",
      requests: ["POST /v1/messages", "POST /v1/messages/count_tokens"],
    },
    prepare(stage) {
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
      writeFileSync(
        settings,
        JSON.stringify({
          skipDangerousModePermissionPrompt: true,
          // No dialog and no question may wait for a human.
          enableAllProjectMcpServers: true,
          permissions: { deny: ["AskUserQuestion"] },
          hooks: {
            UserPromptSubmit: hook(`echo started >> ${events}`),
            Stop: hook(`echo turn-end >> ${events}`),
            StopFailure: hook(
              `if grep -Eq '"error"[[:space:]]*:[[:space:]]*"rate_limit"'; then echo limit; ` +
                `else echo turn-error; fi >> ${events}`,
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
        },
        readPaths: [bin, ...(options.readPaths ?? [])],
      };
    },
  };
}
