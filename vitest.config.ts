import { defineConfig } from "vitest/config";

// Most tests run real git and real processes, several at once: a small CI runner needs the time.
export default defineConfig({ test: { testTimeout: 30_000 } });
