// A database driver, as far as timing goes: each query is two small writes, then a wait for the
// reply. Run inside the sandbox with `<port> <count>`; prints how long the queries took.
import { connect } from "node:net";

const [port, count] = process.argv.slice(2).map(Number) as [number, number];
const socket = connect({ port, host: "127.0.0.1", noDelay: true });
let received = "";
let reply: (() => void) | undefined;
socket.setEncoding("utf8").on("data", (chunk) => {
  received += chunk;
  if (received.endsWith("ready\n")) reply?.();
});

await new Promise<void>((done) => socket.once("connect", done));
const started = performance.now();
for (let query = 0; query < count; query++) {
  await new Promise<void>((done) => {
    reply = done;
    socket.write("parse\n");
    socket.write("sync\n");
  });
  received = "";
}
process.stdout.write(`milliseconds=${Math.round(performance.now() - started)}\n`);
socket.end();
