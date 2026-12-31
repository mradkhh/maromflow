/**
 * Commit messages go to GitHub with the branch, where they can notify, refer and close. So the
 * messages of new commits are changed before the Job's branch takes them.
 */
import { git, gitBytes } from "./git.ts";

/** A signature, or a signed tag, of the commit as it was. */
const SIGNED = /^(gpgsig|gpgsig-sha256|mergetag) /;

/**
 * Applies `change` to the message of each commit under `tip` that no branch, tag or `base` of the
 * repository has. Trees, authors, dates and parents stay. Returns the tip to take, which is `tip`
 * when no message changed.
 */
export async function rewriteMessages(
  repo: string,
  tip: string,
  base: string,
  change: (message: string) => string,
): Promise<string> {
  const listed = await git(repo, [
    "rev-list",
    "--reverse",
    "--topo-order",
    tip,
    "--not",
    base,
    "--branches",
    "--remotes",
    "--tags",
  ]);
  const replaced = new Map<string, string>();
  for (const sha of listed.split("\n").filter(Boolean)) {
    const commit = await gitBytes(repo, ["cat-file", "commit", sha]);
    const end = commit.indexOf("\n\n");
    // `latin1` keeps every byte of the headers as it is.
    const headers = commit.toString("latin1", 0, end === -1 ? commit.length : end).split("\n");
    const body = end === -1 ? Buffer.alloc(0) : commit.subarray(end + 2);
    const message = body.toString("utf8");
    const changed = change(message);
    // A message in another encoding could read differently on GitHub than it does here.
    const recode = changed !== message || headers.some((line) => line.startsWith("encoding "));
    const moved = headers.some((line) => replaced.has(line.replace(/^parent /, "")));
    if (!recode && !moved) continue;

    let signed = false;
    const kept = headers
      .filter((line) => {
        if (!line.startsWith(" ")) signed = SIGNED.test(line);
        return !signed && !(recode && line.startsWith("encoding "));
      })
      .map((line) =>
        line.startsWith("parent ")
          ? `parent ${replaced.get(line.slice(7)) ?? line.slice(7)}`
          : line,
      );
    const object = Buffer.concat([
      Buffer.from(`${kept.join("\n")}\n\n`, "latin1"),
      recode ? Buffer.from(changed) : body,
    ]);
    const made = await gitBytes(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], object);
    replaced.set(sha, made.toString().trim());
  }
  return replaced.get(tip) ?? tip;
}
