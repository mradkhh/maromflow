import { stripVTControlCharacters } from "node:util";

/** The end of a script's output, as plain text of at most about `max` characters. */
export function outputTail(output: string, max: number): string {
  const plain = stripVTControlCharacters(output).replaceAll("\r\n", "\n").replaceAll("\0", "");
  return plain.length > max
    ? `[… the start is left out]\n${plain.slice(-max).toWellFormed()}`
    : plain;
}
