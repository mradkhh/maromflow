/**
 * Quotes one word of a command for the shell. A quote or backslash is refused: shells disagree on
 * how to escape them, and an Orca terminal runs the user's login shell.
 */
export function quote(word: string): string {
  if (/['\\\n]/.test(word)) {
    throw new Error(`a path with a quote, backslash or line break is not supported: ${word}`);
  }
  return `'${word}'`;
}
