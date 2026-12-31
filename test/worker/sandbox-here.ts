/** Whether the real sandbox can run here, for the tests that need it. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { srtCli } from "../../src/worker/sandbox.ts";

function missing(): string | undefined {
  const dir = mkdtempSync("/tmp/mf-check-");
  const settings = join(dir, "srt.json");
  writeFileSync(
    settings,
    JSON.stringify({
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    }),
  );
  const run = spawnSync(process.execPath, [srtCli, "--settings", settings, "--", "true"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  rmSync(dir, { recursive: true, force: true });
  return run.status === 0 ? undefined : `${run.stderr}`.trim().split("\n").slice(-3).join(" ");
}

export const sandboxMissing = missing();
if (sandboxMissing && process.env.MAROMFLOW_REQUIRE_SANDBOX) {
  throw new Error(`the real sandbox is required and cannot run: ${sandboxMissing}`);
}
if (sandboxMissing) {
  process.stderr.write(
    `\nSKIPPED: the tests with the real sandbox cannot run: ${sandboxMissing}\n`,
  );
}
