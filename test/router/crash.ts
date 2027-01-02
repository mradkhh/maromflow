// Loaded into a Router of a test with `--import`: kills it just before or just after the n-th save
// of one of its state files takes effect, and notes every save. `CRASH_SAVE` is
// "<file> <n> before" or "<file> <n> after", of `state.json` or `session.json`.
// A save that only says that a clean-up waits is not counted: how many there are depends on how
// busy the machine is, and the points of one run are to be the points of every run.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const [file, at, when] = (process.env.CRASH_SAVE ?? "").split(" ");
const rename = fs.renameSync;
const saves: Record<string, number> = { "state.json": 0, "session.json": 0 };

fs.renameSync = (from, to) => {
  const name = basename(String(to));
  if (saves[name] === undefined) return rename(from, to);
  if (JSON.parse(fs.readFileSync(from, "utf8")).cleanup?.waiting) return rename(from, to);
  saves[name] += 1;
  if (process.env.SAVES_FILE) fs.appendFileSync(process.env.SAVES_FILE, `${name}\n`);
  const here = name === file && saves[name] === Number(at);
  if (here && when === "before") process.kill(process.pid, "SIGKILL");
  rename(from, to);
  if (here && when === "after") process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
