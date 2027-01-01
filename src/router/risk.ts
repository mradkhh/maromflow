/** Which changed files make a change risky, as the Repo config says. */

/**
 * `*` is any part of one name, `**` followed by `/` any number of folders, `**` anything, and
 * every other character itself. A pattern is matched against the whole path from the root of the
 * repository, in time that grows with the length of the two and no faster.
 */
export function matchesPath(pattern: string, path: string): boolean {
  // `reach[at]`: what of the pattern has been read matches the first `at` characters of the path.
  let reach = Array.from({ length: path.length + 1 }, (_, at) => at === 0);
  for (const [token] of pattern.matchAll(/\*\*\/|\*\*|\*|[^*]/gs)) {
    const next = reach.map(() => false);
    let seen = false;
    for (let at = 0; at <= path.length; at++) {
      const last = path[at - 1];
      if (token === "**") next[at] = reach[at] || next[at - 1] === true;
      else if (token === "*") next[at] = reach[at] || (next[at - 1] === true && last !== "/");
      else if (token === "**/") next[at] = reach[at] || (seen && last === "/");
      else next[at] = reach[at - 1] === true && last === token;
      seen ||= reach[at] === true;
    }
    reach = next;
  }
  return reach[path.length] === true;
}
