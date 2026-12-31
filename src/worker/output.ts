import { stripVTControlCharacters } from "node:util";

/** The end of a script's output, as plain text of at most about `max` characters. */
export function outputTail(output: string, max: number): string {
  // Cut first: stripping takes time that grows with the square of some hostile input.
  const end = output.slice(-max);
  const plain = stripVTControlCharacters(end).replaceAll("\r\n", "\n").replaceAll("\0", "");
  return output.length > max ? `[… the start is left out]\n${plain.toWellFormed()}` : plain;
}
