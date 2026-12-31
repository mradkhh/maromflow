// A stand-in for the launcher of scripts: it runs the command of the launch file without the
// sandbox, with the same folder and environment. It sets no time limit of its own. A file
// `no-sandbox` among the fake agent's scripts makes it fail as a sandbox that cannot start does.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const launch = JSON.parse(readFileSync(process.argv[2] as string, "utf8"));
const [program, ...args] = launch.argv;
const env = {
  PATH: process.env.PATH,
  MAROMFLOW_STAGE: process.env.MAROMFLOW_STAGE,
  GIT_CONFIG_GLOBAL: "/dev/null",
  ...launch.env,
};
if (existsSync(join(process.env.FAKE_SCRIPTS ?? "", "no-sandbox"))) process.exit(1);
const run = spawnSync(program, args, { cwd: launch.cwd, env, stdio: "inherit" });
process.exitCode = run.status ?? 1;
