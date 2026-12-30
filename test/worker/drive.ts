// Runs one Stage in a process of its own, so that a test can kill maromflow and see what stays.
import { readFileSync } from "node:fs";
import { claudeAgent } from "../../src/worker/agent.ts";
import { runStage } from "../../src/worker/run-stage.ts";

const { options, agent } = JSON.parse(readFileSync(process.argv[2] as string, "utf8"));
await runStage({ ...options, agent: claudeAgent(agent) });
