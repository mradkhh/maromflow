// `doctor` or `setup` as a process of its own, with what a test controls: where GitHub is, and
// where the checks look. Everything else is what the command does.
import { doctorCommand } from "../../src/doctor/command.ts";
import { setupCommand } from "../../src/setup/command.ts";

const [command, places = "{}", ...args] = process.argv.slice(2);
const run = command === "setup" ? setupCommand : doctorCommand;
process.exitCode = await run(args, JSON.parse(places));
