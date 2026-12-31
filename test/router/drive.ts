// The Router in a process of its own, with what a test controls: the clock (over IPC), the agent
// and where GitHub is. Everything else is what `maromflow run` does.
import { systemClock } from "../../src/router/clock.ts";
import { stopOnSignals } from "../../src/router/command.ts";
import { runRouter } from "../../src/router/router.ts";
import { claudeAgent } from "../../src/worker/agent.ts";

const { agent, ...options } = JSON.parse(process.argv[2] as string);

let now = systemClock.now();
let until = 0;
let wake: (() => void) | undefined;
const sleeping = () => process.send?.({ sleeping: until - now });
process.on("message", ({ advance }: { advance: number }) => {
  now += advance;
  if (now >= until) wake?.();
  else sleeping();
});

try {
  await runRouter({
    ...options,
    agent: claudeAgent(agent),
    workerPollMs: 50,
    signal: stopOnSignals(),
    clock: {
      now: () => now,
      sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
          until = now + ms;
          const abort = () => wake?.();
          wake = () => {
            wake = undefined;
            signal.removeEventListener("abort", abort);
            resolve();
          };
          signal.addEventListener("abort", abort, { once: true });
          sleeping();
        }),
    },
  });
} catch (error) {
  process.stderr.write(`maromflow run: ${(error as Error).message}\n`);
  process.exitCode = 2;
}
process.disconnect();
