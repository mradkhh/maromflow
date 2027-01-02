/** A world whose Router runs the checks of `doctor`. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostGit } from "../fake-github/server.ts";
import { ENTRY, type World, world } from "./world.ts";

export { removeWorlds } from "./world.ts";
export const MINUTES = 60_000;

/** A world whose Router runs the checks, and in which nothing is wrong but the token. */
export async function checked() {
  const tools: { claudeBin: string; toolDirs: string[] } = { claudeBin: "", toolDirs: [] };
  const w = await world({ checks: tools });
  // Filled in before the first Router starts: the world's folders are made by then.
  const version = join(w.root, "claude-version");
  writeFileSync(version, "#!/bin/sh\necho 2.1.300\n", { mode: 0o755 });
  for (const tool of ["bwrap", "socat", "rg"]) {
    writeFileSync(join(w.root, tool), "#!/bin/sh\n", { mode: 0o755 });
  }
  Object.assign(tools, { claudeBin: version, toolDirs: [w.root] });
  const url = `${w.github.url}/${w.github.repository}.git`;
  hostGit(w.checkout, "remote", "set-url", "origin", url);
  w.github.repoLabels.add(ENTRY);
  return w;
}

export const token = (w: World, content: string) =>
  writeFileSync(join(w.configDir, "claude-token"), `${content}\n`);
