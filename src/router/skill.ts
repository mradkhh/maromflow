/** A skill of the target repo, read from a commit of the base branch and from nowhere else. */
import { git, gitOk } from "../outbox/git.ts";

const MAX_SKILL_BYTES = 64 * 1024;
/** More links than any repo needs, so that a ring of them ends. */
const MAX_LINKS = 10;

/** What the folder of a skill holds. */
const SKILL_FILE = "SKILL.md";

export type Skill = { content: string } | { problem: string };

/**
 * The text of the skill at `path` of the commit `ref`. `path` is a file, or a folder that holds
 * `SKILL.md`. A link is followed only as far as it stays in the repository. Everything is read from
 * git's objects, so no link of this machine is ever followed.
 */
export async function readSkill(checkout: string, ref: string, path: string): Promise<Skill> {
  const at: string[] = [];
  const left = path.split("/");
  let links = 0;
  let found: { mode: string; sha: string } | undefined;
  for (;;) {
    const part = left.shift();
    if (part === undefined) {
      if (found?.mode !== "040000") break;
      left.push(SKILL_FILE);
      continue;
    }
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (at.pop() === undefined) return { problem: "is a link that leads out of the repository" };
      found = at.length > 0 ? { mode: "040000", sha: "" } : undefined;
      continue;
    }
    const name = [...at, part].join("/");
    const tree = ["ls-tree", "--full-tree", "-z", ref, "--", name];
    const listed = await gitOk(["-C", checkout, "--literal-pathspecs", ...tree]);
    const [, mode, sha] = listed.match(/^(\d+) \w+ ([0-9a-f]+)\t/) ?? [];
    if (!mode || !sha) return { problem: "does not exist" };
    if (mode !== "120000") {
      at.push(part);
      found = { mode, sha };
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) return { problem: "is behind too many links" };
    const target = (await gitOk(["-C", checkout, "cat-file", "blob", sha])).split("/");
    if (target[0] === "") return { problem: "is a link that leads out of the repository" };
    left.unshift(...target);
  }
  if (!found?.mode.startsWith("100")) return { problem: "is not a file" };
  const size = await gitOk(["-C", checkout, "cat-file", "-s", found.sha]);
  if (Number(size) > MAX_SKILL_BYTES) return { problem: `is over ${MAX_SKILL_BYTES} bytes` };
  const read = await git(["-C", checkout, "cat-file", "blob", found.sha]);
  if (read.code !== 0) throw new Error(`cannot read the skill: ${read.stderr.trim()}`);
  return read.stdout.trim() === "" ? { problem: "is empty" } : { content: read.stdout };
}
