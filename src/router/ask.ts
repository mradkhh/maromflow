/** Opens the Gate for what a Worker asked: texts to send, or a business question. */
import { randomUUID } from "node:crypto";
import { writeDrafts } from "../gate/drafts.ts";
import { GitHubError } from "../outbox/github.ts";
import { splitText } from "../worker/split.ts";
import type { OutboundText } from "../worker/stage-result.ts";
import { explain, isTransient } from "./errors.ts";
import { ticketOf } from "./gate.ts";
import { type StageContext, worktreeOf } from "./stages.ts";
import type { GateText, JobState, Pending } from "./state.ts";
import type { Item } from "./watch-state.ts";

/**
 * Has the Job wait for what the Worker asked, unless the Repo config allows it without that. What
 * needs no Gate is queued, and the rest is kept until its Gate opens.
 */
export function ask(context: StageContext, job: JobState, pending: Pending): void {
  const { texts, question, split, stage, attempt, blocked, redrafted } = pending;
  if (question || split) {
    job.pending = pending;
    return;
  }
  // What a redraft writes was asked for by the owner, who reads all of it.
  const ownIssue = !redrafted && context.config.textsWithoutGate.includes("job-issue-comment");
  const allowed = (text: OutboundText) => ownIssue && text.target === job.issue;
  const gated = (texts ?? []).filter((text) => !allowed(text));
  job.outgoing = [
    ...(job.outgoing ?? []),
    ...(texts ?? []).filter(allowed).map((text, index) => ({
      ...text,
      from: stage,
      stage: `${stage}.note-${index + 1}`,
      attempt,
      allowed: true as const,
    })),
  ];
  if (gated.length > 0) job.pending = { ...pending, texts: gated };
  else if (blocked !== undefined) {
    job.blocked = { summary: blocked, ...(redrafted && { redrafted }) };
  }
}

type Found = {
  title: string;
  state: string;
  locked?: boolean;
  pull_request?: object;
};
type Comment = { body?: string; user: { login: string } | null; issue_url: string };

/** What GitHub has, or why not. Only an outage, which waiting may end, is thrown. */
async function look<T>(context: StageContext, path: string): Promise<T | { missing: string }> {
  try {
    return await context.github.request<T>("GET", `${context.github.repoPath}${path}`);
  } catch (error) {
    if (!(error instanceof GitHubError) || isTransient(error)) throw error;
    if (error.status === 404 || error.status === 410) return { missing: "GitHub has none." };
    if (error.status >= 300 && error.status < 400) return { missing: "It has moved." };
    context.log(explain(error));
    return { missing: "GitHub does not give it." };
  }
}

/** A text of the Gate as the owner is to see it: its target and message as GitHub has them. */
async function describe(
  context: StageContext,
  { refused, ...asked }: OutboundText & { refused?: string },
): Promise<Omit<GateText, "file">> {
  const found = await lookUp(context, asked);
  if (refused === undefined) return found;
  const problem = [`It was not sent: ${refused}`, found.problem].filter(Boolean).join(" ");
  return { ...found, problem };
}

async function lookUp(context: StageContext, asked: OutboundText): Promise<Omit<GateText, "file">> {
  const { target, replyTo, item } = asked as OutboundText & { item?: Item };
  const issue = await look<Found>(context, `/issues/${target}`);
  if ("missing" in issue) {
    const problem = `#${target} is not there to write on. ${issue.missing}`;
    return { ...asked, problem };
  }
  const to = {
    kind: issue.pull_request ? ("pull request" as const) : ("issue" as const),
    title: issue.title,
    ...(issue.state === "closed" && { closed: true as const }),
    ...(issue.locked && { locked: true as const }),
  };
  if (item) {
    // What it answers is what the fix Worker was given, which the item holds.
    const last = item.messages.findLast((message) => message.role !== "self");
    return { ...asked, to, ...(last && { answers: { author: last.author, body: last.body } }) };
  }
  if (replyTo === undefined) return { ...asked, to };
  const comment = await look<Comment>(context, `/issues/comments/${replyTo}`);
  if ("missing" in comment || !comment.issue_url.endsWith(`/issues/${target}`)) {
    const problem =
      `The Worker says it answers comment ${replyTo}, which is not a comment on #${target}. ` +
      "No message is shown.";
    return { ...asked, to, problem };
  }
  const answers = { author: comment.user?.login ?? "a deleted user", body: comment.body ?? "" };
  return { ...asked, to, answers };
}

/** Opens the Gate of what is pending. Nothing of the Job changes when it throws. */
export async function openPendingGate(context: StageContext, job: JobState): Promise<void> {
  const { pending } = job;
  const { issue, policy } = context;
  if (!pending) return;
  const { stage, attempt, question, split, texts = [], blocked, redrafted } = pending;
  const id = randomUUID();
  const worktree = await worktreeOf(policy.checkout, job.branch);
  const base = {
    id,
    stage,
    attempt,
    title: issue.title,
    ...(worktree && { worktree }),
    ...ticketOf(job, stage),
  };
  if (question) {
    job.gate = { ...base, kind: "business-question", question };
  } else if (split) {
    if (!worktree) throw new Error(`the worktree of ${job.branch} is gone`);
    const [file] = await writeDrafts(worktree, id, [splitText(split)]);
    job.gate = { ...base, kind: "ticket-split", tickets: split, file: file as string };
  } else {
    if (!worktree) throw new Error(`the worktree of ${job.branch} is gone`);
    const described = [];
    for (const text of texts) described.push(await describe(context, text));
    const files = await writeDrafts(
      worktree,
      id,
      texts.map((text) => text.text),
    );
    job.gate = {
      ...base,
      kind: "outbound-text",
      texts: described.map((text, index) => ({ ...text, file: files[index] as string })),
      ...(blocked !== undefined && { blocked }),
      ...(redrafted && { redrafted }),
    };
  }
  delete job.pending;
}
