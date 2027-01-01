/** The open comments of a pull request, as the items of the next round. */

import { clean } from "../gate/clean.ts";
import type { GitHubClient } from "../outbox/github.ts";
import { GitHubError } from "../outbox/github.ts";
import { isOwner, mayWrite, readThreads } from "../outbox/threads.ts";
import type { Policy } from "../settings/policy.ts";
import type { Item, Message, WatchState } from "./watch-state.ts";

/** What one round takes at most; the rest waits for the next. */
const MAX_ITEMS = 30;
const MAX_MESSAGES = 20;
const MAX_BODY_CHARS = 6000;

type Rest = {
  id: number;
  body: string | null;
  html_url: string;
  user: { login: string; type: string } | null;
  author_association: string;
  state?: string;
};

const body = (text: string | null) => {
  const cut = clean((text ?? "").slice(0, MAX_BODY_CHARS));
  return (text ?? "").length > MAX_BODY_CHARS ? `${cut} […]` : cut;
};

export interface Comments {
  items: Item[];
  /** Comments of people who may not write, and of bots: nothing is done about them. */
  ignored: number;
}

export async function readComments(
  { github, policy }: { github: GitHubClient; policy: Policy },
  watch: WatchState,
): Promise<Comments> {
  const { repoPath } = github;
  const { pull, handled } = watch;
  const bot = await github.botLogin();
  const self = bot.replace("[bot]", "");
  let ignored = 0;

  const permissions = new Map<string, boolean>();
  async function canWrite(login: string): Promise<boolean> {
    let found = permissions.get(login);
    if (found === undefined) {
      const path = `${repoPath}/collaborators/${encodeURIComponent(login)}/permission`;
      try {
        const { permission } = await github.poll<{ permission: string }>(path);
        found = permission === "admin" || permission === "write";
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
        found = false;
      }
      permissions.set(login, found);
    }
    return found;
  }

  /** Whose words these are; undefined when they are nobody's to act on. */
  async function role(
    author: { login: string; type: string } | undefined,
    association: string,
    text: string,
  ): Promise<Message["role"] | undefined> {
    // GraphQL names a bot without the suffix that REST has.
    if (author?.type === "Bot" && (author.login === bot || author.login === self)) return "self";
    if (isOwner(author, policy.owner)) return "owner";
    if (author && mayWrite(author, association) && (await canWrite(author.login))) return "writer";
    if (text.trim()) ignored += 1;
    return undefined;
  }

  const items: Item[] = [];
  const conversation = await github.pollList<Rest>(
    `${repoPath}/issues/${pull}/comments?per_page=100`,
  );
  const reviews = await github.pollList<Rest>(`${repoPath}/pulls/${pull}/reviews?per_page=100`);
  for (const [kind, list] of [
    ["comment", conversation],
    ["review", reviews],
  ] as const) {
    for (const found of list) {
      if (found.state === "PENDING" || found.state === "DISMISSED") continue;
      const text = body(found.body);
      const who = await role(found.user ?? undefined, found.author_association, text);
      const key = `${kind}:${found.id}`;
      if (!who || who === "self" || !text || handled[key] !== undefined) continue;
      items.push({
        id: "",
        key,
        kind,
        upTo: found.id,
        url: found.html_url,
        owners: who === "owner",
        fromOwner: who === "owner",
        messages: [{ author: found.user?.login ?? "", role: who, body: text }],
      });
    }
  }

  // Only a pull request with review comments has threads; so one without costs no GraphQL call.
  const lines = await github.pollList<Rest>(`${repoPath}/pulls/${pull}/comments?per_page=100`);
  if (lines.length > 0) {
    const [owner = "", repo = ""] = policy.repository.split("/");
    for (const thread of await readThreads(github, owner, repo, pull)) {
      const key = `thread:${thread.id}`;
      const done = handled[key] ?? 0;
      const messages: (Message & { id: number })[] = [];
      for (const comment of thread.comments) {
        const who = await role(comment.author, comment.association, comment.body);
        const text = body(comment.body);
        if (who) {
          const author = comment.author?.login ?? "";
          messages.push({ id: comment.id, author, role: who, body: text });
        } else {
          const left = "(a comment of someone without write access is left out)";
          messages.push({ id: 0, author: "", role: "self", body: left });
        }
      }
      const fresh = messages.filter((one) => one.role !== "self" && one.id > done && one.body);
      // A thread that someone else resolved is closed. One that maromflow answered is not.
      if (fresh.length === 0 || (thread.resolved && !done)) continue;
      items.push({
        id: "",
        key,
        kind: "thread",
        upTo: Math.max(...fresh.map((one) => one.id)),
        thread: thread.id,
        // A file name can hold a line break, which would start a line of its own in the brief.
        path: clean(thread.path).replace(/[\n`]/g, " ").slice(0, 500),
        ...(thread.line !== undefined && { line: thread.line }),
        owners:
          isOwner(thread.root.author, policy.owner) && fresh.every((one) => one.role === "owner"),
        fromOwner: fresh.some((one) => one.role === "owner"),
        messages: messages.slice(-MAX_MESSAGES).map(({ id: _, ...message }) => message),
      });
    }
  }

  // The owner's first, then the oldest.
  items.sort((a, b) => Number(b.owners) - Number(a.owners) || a.upTo - b.upTo);
  const names = { thread: "T", comment: "C", review: "R" };
  const taken = items.slice(0, MAX_ITEMS).map((item, index) => ({
    ...item,
    id: `${names[item.kind]}${index + 1}`,
  }));
  return { items: taken, ignored };
}
