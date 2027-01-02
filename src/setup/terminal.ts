/**
 * One question at a time, in short lines. An answer may be typed or pasted; a hidden one is not
 * shown. With input that is no terminal the lines are read in the same way.
 */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { inert, wrap } from "../gate/text.ts";

/** Ctrl-C or the end of the input. */
export class Interrupted extends Error {}

/** Lines that one paste brings arrive together. */
const PASTE_MS = 150;

export type Terminal = ReturnType<typeof terminal>;

export function terminal(
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
) {
  const tty = input.isTTY === true;
  let hidden = false;
  // What `readline` would echo.
  const echo = new Writable({
    write(chunk, _, done) {
      if (!hidden) output.write(chunk);
      done();
    },
  });
  const lines: string[] = [];
  let over = false;
  let arrived = () => {};
  // With a terminal, `readline` takes it into raw mode at once: nothing is echoed past `echo`.
  const reader = createInterface({ input, output: echo, terminal: tty, historySize: 0 });
  reader.setPrompt("> ");
  reader.on("line", (line) => {
    lines.push(line);
    arrived();
  });
  const end = () => {
    over = true;
    arrived();
  };
  reader.on("close", end);
  reader.on("SIGINT", () => {
    lines.length = 0;
    // The terminal is given back: a second Ctrl-C ends what still runs.
    reader.close();
  });

  async function next(): Promise<string> {
    while (lines.length === 0) {
      if (over) throw new Interrupted();
      await new Promise<void>((resolve) => {
        arrived = resolve;
      });
    }
    return lines.shift() as string;
  }

  /** What is written is in lines of the width of a phone. */
  const say = (text = "") => void output.write(`${wrap(inert(text))}\n`);
  /** Written whole: a link or a command that is copied. */
  const whole = (text: string) => void output.write(`${inert(text)}\n`);

  async function ask(question: string, fallback?: string): Promise<string> {
    say();
    say(question);
    if (fallback !== undefined) whole(`[${fallback}]`);
    output.write("> ");
    const given = (await next()).trim();
    return given === "" ? (fallback ?? "") : given;
  }

  return {
    say,
    whole,
    ask,

    /** Yes or no; Enter gives `fallback`. */
    async yes(question: string, fallback = false): Promise<boolean> {
      for (;;) {
        say();
        say(`${question} ${fallback ? "[Y/n]" : "[y/N]"}`);
        output.write("> ");
        const given = (await next()).trim().toLowerCase();
        if (given === "") return fallback;
        if (["y", "yes"].includes(given)) return true;
        if (["n", "no"].includes(given)) return false;
      }
    },

    /**
     * A secret: nothing of it is shown. `more` says whether the lines so far still lack a part; of
     * a terminal, what the same paste brought is taken with it.
     */
    async secret(question: string, more?: (text: string) => boolean): Promise<string> {
      say();
      say(question);
      say("(Nothing shows as you type or paste.)");
      output.write("> ");
      hidden = true;
      try {
        const taken = [await next()];
        while (more?.(taken.join("\n"))) taken.push(await next());
        if (tty) {
          await new Promise((resolve) => setTimeout(resolve, PASTE_MS));
          // Also a last line whose Enter is still to come: it must not be echoed later.
          while (lines.length > 0 || reader.line) taken.push(await next());
        }
        return taken.join("\n").trim();
      } finally {
        hidden = false;
        output.write("\n");
      }
    },

    close: () => reader.close(),
  };
}
