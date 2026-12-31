// Run inside the sandbox with a JSON file: which of its Unix sockets can be connected to, and what
// each socket that is there to be seen answers, beside what the proxy's own TCP ports answer.
import { readFileSync } from "node:fs";
import { connect, type NetConnectOpts } from "node:net";

const { paths, seen, refused } = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
  paths: string[];
  seen: string[];
  /** A port of the host that nothing may reach. */
  refused: number;
};

/** Sends each message once the one before is answered; resolves to the answers. */
function talk(to: NetConnectOpts, messages: (string | Buffer)[]): Promise<Buffer[]> {
  return new Promise((resolve) => {
    const answers: Buffer[] = [];
    const socket = connect(to);
    const end = () => {
      socket.destroy();
      resolve(answers);
    };
    const next = () => {
      const message = messages[answers.length];
      if (message === undefined) end();
      else socket.write(message);
    };
    socket.setTimeout(3000, end).once("error", end).once("close", end).once("connect", next);
    socket.on("data", (data) => {
      answers.push(data);
      next();
    });
  });
}

const connects = (path: string) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(path.replace(/^@/, "\0"), () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const login = new URL(process.env.HTTP_PROXY as string);
const basic = Buffer.from(
  `${decodeURIComponent(login.username)}:${decodeURIComponent(login.password)}`,
).toString("base64");
const ask = (target: string, header = "") =>
  `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${header}\r\n`;

/** What one way to the proxy lets through: status of each CONNECT, and whether SOCKS connects. */
async function asProxy(to: NetConnectOpts) {
  const status = async (request: string) =>
    (await talk(to, [request]))[0]?.toString().split(" ")[1] ?? "none";
  const authorized = `Proxy-Authorization: Basic ${basic}\r\n`;
  const port = Buffer.from([refused >> 8, refused & 255]);
  const socks = await talk(to, [
    Buffer.from([5, 1, 0]),
    Buffer.concat([Buffer.from([5, 1, 0, 1, 127, 0, 0, 1]), port]),
  ]);
  return {
    anonymous: await status(ask("elsewhere.example:443")),
    outside: await status(ask("elsewhere.example:443", authorized)),
    local: await status(ask(`127.0.0.1:${refused}`, authorized)),
    socks: socks[1]?.[0] === 5 && socks[1][1] === 0,
  };
}

const connected: string[] = [];
for (const path of paths) if (await connects(path)) connected.push(path);
const sockets: Record<string, unknown> = {};
for (const path of seen) sockets[path] = await asProxy({ path });
const proxy = await asProxy({ host: "127.0.0.1", port: Number(login.port) });
process.stdout.write(`probe=${JSON.stringify({ connected, sockets, proxy })}\n`);
