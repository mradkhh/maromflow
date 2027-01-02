// Loaded into a Router of a test with `--import`: kills it just before or just after the n-th save
// of a Job's state takes effect, and notes every save. `CRASH_SAVE` is "<n> before" or "<n> after".
// A save that only says that a clean-up waits is not counted: how many there are depends on how
// busy the machine is, and the points of one run are to be the points of every run.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const [at, when] = (process.env.CRASH_SAVE ?? "0").split(" ");
const rename = fs.renameSync;
let saves = 0;

fs.renameSync = (from, to) => {
  if (!String(to).endsWith("/state.json")) return rename(from, to);
  if (JSON.parse(fs.readFileSync(from, "utf8")).cleanup?.waiting) return rename(from, to);
  saves += 1;
  if (process.env.SAVES_FILE) fs.appendFileSync(process.env.SAVES_FILE, "save\n");
  if (saves === Number(at) && when === "before") process.kill(process.pid, "SIGKILL");
  rename(from, to);
  if (saves === Number(at) && when === "after") process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
