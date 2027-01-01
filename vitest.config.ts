import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Most tests run real git and real processes, several at once: a small CI runner needs the time.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    // Removing the many worlds of one file takes long on a busy machine.
    hookTimeout: 30_000,
    // With a file per core on a large machine, tests that write many files pass their time limit.
    maxWorkers: Math.max(1, Math.min(6, availableParallelism() - 1)),
  },
});
