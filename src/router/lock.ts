import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { connect, createServer } from "node:net";

/**
 * One Router per config folder. The lock is a socket in Linux's abstract namespace: the kernel
 * frees it when the process ends, however it ends. Returns how to give it up.
 */
export async function lockRouter(configDir: string): Promise<() => void> {
  // Whoever only asks whether it is held is not kept.
  const server = createServer((asker) => asker.destroy());
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(`another Router is running with the config folder ${configDir}`)
          : error,
      );
    });
    server.listen(address(configDir), resolve);
  });
  return () => server.close();
}

const address = (configDir: string) =>
  `\0maromflow-router-${createHash("sha256").update(realpathSync(configDir)).digest("hex")}`;

/** Whether a Router holds the lock. It takes none. */
export function routerRunning(configDir: string): Promise<boolean> {
  return new Promise((resolve) => {
    let path: string;
    try {
      path = address(configDir);
    } catch {
      return resolve(false);
    }
    const socket = connect(path);
    const say = (running: boolean) => () => {
      socket.destroy();
      resolve(running);
    };
    socket.once("connect", say(true)).once("error", say(false));
  });
}
