import { setTimeout as sleep } from "node:timers/promises";

/** What the Router knows about time, so that a test can hold it. */
export interface Clock {
  now(): number;
  /** Resolves after `ms`, or as soon as `signal` aborts. `busy`: Stages run meanwhile. */
  sleep(ms: number, signal: AbortSignal, busy?: boolean): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  async sleep(ms, signal) {
    await sleep(ms, undefined, { signal }).catch((error: Error) => {
      if (error.name !== "AbortError") throw error;
    });
  },
};
