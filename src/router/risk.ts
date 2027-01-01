/** Which changed files make a change risky, as the Repo config says. */

/**
 * `*` is any part of one name, `**` any number of folders, and every other character itself. A
 * pattern is matched against the whole path from the root of the repository.
 */
export function matchesPath(pattern: string, path: string): boolean {
  const source = pattern
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === "**/") return "(?:[^/]*/)*";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`, "s").test(path);
}
