/**
 * The way from the sandbox to the named ports of this machine: one Unix socket per port, which a
 * listener inside connects to. Bytes pass both ways as they are, without delay.
 */
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";

export const portSocket = (folder: string, port: number) => join(folder, `port-${port}.sock`);

/** `localhost` may be either, and a server may listen on one only. */
const LOOPBACK = ["127.0.0.1", "::1"];

export async function bridgePorts(folder: string, ports: number[]): Promise<void> {
  for (const port of ports) {
    const server = createServer({ allowHalfOpen: true }, (inside) => {
      // Without a listener an error would end this process.
      inside.on("error", () => {});
      forward(inside, port, LOOPBACK);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(portSocket(folder, port), resolve);
    });
    server.unref();
  }
}

function forward(inside: Socket, port: number, [host, ...others]: string[]): void {
  const outside = connect({ port, host: host as string, allowHalfOpen: true, noDelay: true });
  const refused = () => {
    if (others.length > 0) forward(inside, port, others);
    else inside.destroy();
  };
  outside.once("error", refused);
  outside.once("connect", () => {
    outside.off("error", refused);
    if (inside.destroyed) return void outside.destroy();
    outside.on("error", () => inside.destroy());
    inside.once("close", (failed) => failed && outside.destroy());
    // `pipe` passes the end of one direction on and leaves the other open.
    inside.pipe(outside);
    outside.pipe(inside);
  });
}
