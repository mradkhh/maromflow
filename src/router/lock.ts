import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer } from "node:net";

/**
 * One Router per config folder. The lock is a socket in Linux's abstract namespace: the kernel
 * frees it when the process ends, however it ends. Returns how to give it up.
 */
export async function lockRouter(configDir: string): Promise<() => void> {
  const name = createHash("sha256").update(realpathSync(configDir)).digest("hex");
  const server = createServer();
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(`another Router is running with the config folder ${configDir}`)
          : error,
      );
    });
    server.listen(`\0maromflow-router-${name}`, resolve);
  });
  return () => server.close();
}
