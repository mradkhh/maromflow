import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { connect, createServer } from "node:net";
import { resolve } from "node:path";
import { git } from "../outbox/git.ts";

/** The one start that a wait cannot mend. */
export class SecondRouter extends Error {}

/**
 * One Router per config folder, one per repository of a checkout and one per repository on GitHub,
 * so that neither two config folders nor two clones can drive one repository. Each lock is a socket
 * in Linux's abstract namespace: the kernel frees it when the process ends, however it ends.
 * Returns how to give them up.
 */
export async function lockRouter(
  configDir: string,
  checkout: string,
  target: { api: string; repository: string },
): Promise<() => void> {
  const held: { close(): void }[] = [];
  const release = () => {
    for (const lock of held.splice(0).reverse()) lock.close();
  };
  const lock = async (kind: string, of: string, what: string) => {
    const name = createHash("sha256").update(of).digest("hex");
    const message = `another Router is running ${what}`;
    held.push(await take(`\0maromflow-${kind}-${name}`, message));
  };
  try {
    held.push(
      await take(
        address(configDir),
        `another Router is running with the config folder ${configDir}`,
      ),
    );
    // The git folder, which every worktree of the repository shares.
    const common = await git(["-C", checkout, "rev-parse", "--git-common-dir"]);
    const folder = common.code === 0 ? resolve(checkout, common.stdout.trim()) : checkout;
    const where = `on the checkout ${checkout}, with another config folder`;
    // One that is not there yet is locked by its name.
    await lock("checkout", existsSync(folder) ? realpathSync(folder) : folder, where);
    const repository = `${target.api.replace(/\/+$/, "")}/${target.repository}`.toLowerCase();
    await lock("repository", repository, `for ${target.repository}, with another config folder`);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

async function take(path: string, held: string) {
  // Whoever only asks whether it is held is not kept.
  const server = createServer((asker) => asker.destroy());
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "EADDRINUSE" ? new SecondRouter(held) : error);
    });
    server.listen(path, resolve);
  });
  return server;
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
