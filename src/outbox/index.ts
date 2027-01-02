/**
 * The Outbox: the only path by which a Job writes outside the machine, and the only holder of the
 * GitHub App key and tokens. It runs on the host, never inside a Worker's sandbox.
 */
import type { SplitTicket } from "../worker/split.ts";
import { OutboxRefusal, UnresolvedThread, UnseenTicket } from "./errors.ts";
import { gitAsk } from "./git.ts";
import { createGitHubClient, GitHubError, readPrivateKey } from "./github.ts";
import { formatMarker, isMarkerWord, type Marker, readMarker } from "./marker.ts";
import { neutralise } from "./neutralise.ts";
import { type Pushed, pushBranch } from "./push.ts";
import { canWrite, isOwner, readThreads } from "./threads.ts";

export { OutboxRefusal, type RefusalReason, UnresolvedThread, UnseenTicket } from "./errors.ts";
export { GitHubError } from "./github.ts";
export type { Pushed } from "./push.ts";

export type OutboxSettings = {
  appId: string;
  installationId: string;
  /** The App's private key file. Refused unless only its owner can read it. */
  keyFile: string;
  /** The target repo as `owner/name`. */
  repository: string;
  /** The owner's GitHub login, from the Policy. */
  owner: string;
  apiUrl?: string;
  gitUrl?: string;
  /** How long one git command may take; ten minutes if not given. */
  gitTimeoutMs?: number;
};

export type JobSettings = {
  id: string;
  /** The Job's issue number. */
  issue: number;
  /** The Job's branch, present in the main repo. */
  branch: string;
  base: string;
  /** The main repo. Never the Job's clone. */
  repoDir: string;
};

/** Which attempt of which Stage is writing; unique per Job for each distinct thing to be sent. */
export type Attempt = { stage: string; attempt: number };

/**
 * What a Gate approved. It names the exact write, so it cannot be spent on another target or text.
 */
export type GateAnswer =
  | { send: "comment"; issue: number; text: string }
  | { send: "resolve-thread"; thread: string }
  | { send: "answer"; key: string; text: string }
  | { send: "tickets"; tickets: SplitTicket[] };

/** What an answer on the Job's pull request is to. */
export type AnsweredItem = {
  key: string;
  kind: "thread" | "comment" | "review";
  /** The id of the newest comment it answers. */
  upTo: number;
  thread?: string;
  url?: string;
};

/** How far the creation of a split's tickets is, for the caller to keep. */
export type Creation = { made: { id: number; number: number }[]; trying: boolean };

export type Sent = { sent: boolean; url: string };
export type PullRequest = Sent & { number: number; state: "open" | "closed" };
export type ReviewThread = {
  id: string;
  path: string;
  resolved: boolean;
  author: string | undefined;
  /** Started by the owner: may be resolved without a Gate. */
  owners: boolean;
};

export type JobOutbox = ReturnType<Outbox["job"]>;
export type Outbox = ReturnType<typeof createOutbox>;

type ApiPull = {
  number: number;
  node_id: string;
  html_url: string;
  state: "open" | "closed";
  draft: boolean;
  body: string | null;
  base: { ref: string };
  user: { login: string } | null;
};
type ApiIssue = {
  id: number;
  number: number;
  body: string | null;
  user: { login: string } | null;
  pull_request?: object;
};
type ApiComment = { html_url: string; body?: string; user: { login: string } | null };

/** GitHub takes a description of 65536 characters at most. */
const MAX_BODY_CHARS = 65_000;
const CUT = "\n\n(Cut here: the description was too long for GitHub.)";

/** The description of a pull request, under `head`, cut so that GitHub takes it. */
function description(head: string, body: string): string {
  const room = MAX_BODY_CHARS - head.length - 2;
  const fits =
    body.length <= room ? body : `${body.slice(0, room - CUT.length).toWellFormed()}${CUT}`;
  return `${head}\n\n${fits}`;
}

const MARK_READY = `mutation MarkReady($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;
const RESOLVE = `mutation Resolve($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { isResolved } }
}`;

/** The token travels to these hosts, so plain HTTP is for this machine only (tests). */
function checkedUrl(url: string): string {
  const parsed = new URL(url);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new Error(`${url} must use https`);
  }
  if (parsed.username || parsed.password) throw new Error("a GitHub URL must hold no login");
  return url.replace(/\/+$/, "");
}

export function createOutbox(settings: OutboxSettings) {
  const [repoOwner, name, ...rest] = settings.repository.split("/");
  const part = /^[A-Za-z0-9_.-]+$/;
  if (!repoOwner || !name || rest.length || !part.test(repoOwner) || !part.test(name)) {
    throw new Error(`repository must be owner/name, not "${settings.repository}"`);
  }
  const gitUrl = checkedUrl(settings.gitUrl ?? "https://github.com");
  const url = `${gitUrl}/${repoOwner}/${name}.git`;
  const github = createGitHubClient(
    checkedUrl(settings.apiUrl ?? "https://api.github.com"),
    {
      appId: settings.appId,
      installationId: settings.installationId,
      key: readPrivateKey(settings.keyFile),
    },
    { owner: repoOwner, name },
  );
  const { repoPath } = github;
  const owner = settings.owner.toLowerCase();

  // Writes run one at a time: each looks at GitHub before it sends, so two at once could both send.
  let last: Promise<unknown> = Promise.resolve();
  function inTurn<T>(write: () => Promise<T>): Promise<T> {
    const done = last.then(write);
    last = done.catch(() => {});
    return done;
  }

  async function remoteHead(branch: string): Promise<string | undefined> {
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    try {
      const found = await github.request<{ object: { sha: string } }>(
        "GET",
        `${repoPath}/git/ref/heads/${ref}`,
      );
      return found.object.sha;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** A comment counts as sent only if this App wrote it: anyone can paste a marker. */
  async function postOnce(issue: number, marker: Marker, text: string): Promise<Sent> {
    const mark = formatMarker(marker);
    const bot = await github.botLogin();
    const path = `${repoPath}/issues/${issue}/comments`;
    const comments = await github.list<ApiComment>(`${path}?per_page=100`);
    const sent = comments.find((comment) => {
      const found = comment.user?.login === bot ? readMarker(comment.body) : undefined;
      return found !== undefined && formatMarker(found) === mark;
    });
    const body = `${mark}\n\n${text}`;
    if (sent) {
      // An edit on the web may rewrite line endings.
      const same = (value: string) => value.replaceAll("\r\n", "\n").trimEnd();
      if (same(sent.body ?? "") !== same(body)) {
        throw new OutboxRefusal(
          "different-text",
          `${sent.html_url} already holds another text for ${marker.stage} attempt ` +
            `${marker.attempt}; a new text needs a new attempt`,
        );
      }
      return { sent: false, url: sent.html_url };
    }
    const made = await github.request<ApiComment>("POST", path, { body });
    return { sent: true, url: made.html_url };
  }

  function job(settingsOfJob: JobSettings) {
    const { id, issue, branch, base, repoDir } = settingsOfJob;
    if (!isMarkerWord(id)) throw new Error(`"${id}" cannot be a Job id`);

    async function checkBranches(): Promise<void> {
      for (const ref of [branch, base]) {
        const valid = await gitAsk(["check-ref-format", `refs/heads/${ref}`]);
        if (!valid || ref.startsWith("-") || ref.startsWith("refs/")) {
          throw new Error(`"${ref}" is not a branch name`);
        }
      }
      const repo = await github.request<{ default_branch: string }>("GET", repoPath);
      if (branch === base || branch === repo.default_branch) {
        throw new OutboxRefusal("base-branch", `the Outbox never writes to ${branch}`);
      }
    }

    /** The pull requests from the Job's branch, into any base: the human may have changed it. */
    function pulls(): Promise<ApiPull[]> {
      const query = new URLSearchParams({
        state: "all",
        head: `${repoOwner}:${branch}`,
        per_page: "100",
      });
      return github.list<ApiPull>(`${repoPath}/pulls?${query}`);
    }

    async function jobPull(all: ApiPull[]): Promise<ApiPull | undefined> {
      const bot = await github.botLogin();
      const mine = all.filter((pull) => {
        const marker = pull.user?.login === bot ? readMarker(pull.body) : undefined;
        return marker?.kind === "pr" && marker.job === id;
      });
      const found = mine.find((pull) => pull.state === "open") ?? mine[0];
      if (found && found.base.ref !== base) {
        throw new OutboxRefusal(
          "wrong-base",
          `${found.html_url} is this Job's pull request, but it goes into ${found.base.ref}, ` +
            `not ${base}`,
        );
      }
      if (found) return found;
      const unmarked = all.find(
        (pull) => pull.state === "open" && pull.user?.login === bot && !readMarker(pull.body),
      );
      if (unmarked) {
        throw new OutboxRefusal(
          "missing-marker",
          `${unmarked.html_url} was opened by the App, but the maromflow marker is missing ` +
            "from its body; put it back to go on",
        );
      }
      return undefined;
    }

    async function openPull(): Promise<ApiPull> {
      const pull = await jobPull(await pulls());
      if (pull?.state !== "open") {
        throw new OutboxRefusal("no-pull-request", `Job ${id} has no open pull request`);
      }
      return pull;
    }

    const threads = (pull: ApiPull) =>
      readThreads(github, repoOwner as string, name as string, pull.number);

    async function threadsOf(pull: ApiPull): Promise<ReviewThread[]> {
      return (await threads(pull)).map((thread) => ({
        id: thread.id,
        path: thread.path,
        resolved: thread.resolved,
        author: thread.root.author?.login,
        owners: isOwner(thread.root.author, owner),
      }));
    }

    const needsGate = (what: string) =>
      new OutboxRefusal("needs-gate", `${what} needs a Gate that approved this answer for it`);

    /** Whether the comment or review that is answered is the owner's, on this pull request. */
    async function ownersComment(pull: ApiPull, item: AnsweredItem): Promise<boolean> {
      const path =
        item.kind === "review"
          ? `${repoPath}/pulls/${pull.number}/reviews/${item.upTo}`
          : `${repoPath}/issues/comments/${item.upTo}`;
      const found = await github.request<{
        user: { login: string; type: string } | null;
        issue_url?: string;
      }>("GET", path);
      const here = item.kind === "review" || found.issue_url?.endsWith(`/issues/${pull.number}`);
      return here === true && isOwner(found.user ?? undefined, owner);
    }

    /** Replies in the thread once, and resolves it unless someone has added to it meanwhile. */
    async function answerThread(
      pull: ApiPull,
      item: AnsweredItem,
      marker: Marker,
      body: string,
      approved: boolean,
    ): Promise<Sent> {
      const thread = (await threads(pull)).find((candidate) => candidate.id === item.thread);
      if (!thread) {
        throw new OutboxRefusal("unknown-thread", `${pull.html_url} has no thread ${item.thread}`);
      }
      if (!approved && !isOwner(thread.root.author, owner)) {
        throw needsGate(`a reply in thread ${thread.id}`);
      }
      const mark = formatMarker(marker);
      const bot = await github.botLogin();
      const path = `${repoPath}/pulls/${pull.number}/comments`;
      const comments = await github.list<ApiComment>(`${path}?per_page=100`);
      const sent = comments.find((comment) => {
        const found = comment.user?.login === bot ? readMarker(comment.body) : undefined;
        return found !== undefined && formatMarker(found) === mark;
      });
      if (!sent) {
        await github.request("POST", `${path}/${thread.root.id}/replies`, {
          body: `${mark}\n\n${body}`,
        });
      }
      let newer = false;
      for (const comment of thread.comments) {
        if (comment.id <= item.upTo || newer) continue;
        newer = isOwner(comment.author, owner) || (await canWrite(github, comment.author));
      }
      if (!thread.resolved && !newer) {
        try {
          await github.graphql(RESOLVE, { id: thread.id });
        } catch (error) {
          throw new UnresolvedThread(pull.html_url, error);
        }
      }
      return { sent: !sent, url: pull.html_url };
    }

    return {
      /** Pushes the Job's branch, or `commit` of it. Not once `signal` has aborted. */
      push(commit?: string, signal?: AbortSignal): Promise<Pushed> {
        return inTurn(async () => {
          await checkBranches();
          return pushBranch({
            repoDir,
            url,
            branch,
            base,
            commit,
            signal,
            token: github.token,
            remoteHead,
            timeoutMs: settings.gitTimeoutMs,
          });
        });
      },

      /**
       * One Job has one pull request: an existing one of this Job is returned as it is. `title` and
       * `body` are neutralised; `closes` names the issues the pull request really closes.
       */
      openDraftPullRequest(
        request: Attempt & { title: string; body: string; closes?: number[] },
        signal?: AbortSignal,
      ): Promise<PullRequest> {
        return inTurn(async () => {
          const { stage, attempt, title, body, closes = [] } = request;
          if (!closes.every((number) => Number.isInteger(number) && number > 0)) {
            throw new Error("closes must hold issue numbers");
          }
          const mark = formatMarker({ kind: "pr", job: id, stage, attempt });
          const head = [mark, ...closes.map((number) => `Closes #${number}`)].join("\n");
          await checkBranches();
          const all = await pulls();
          const existing = await jobPull(all);
          const answer = (pull: ApiPull, sent: boolean): PullRequest => ({
            sent,
            number: pull.number,
            url: pull.html_url,
            state: pull.state,
          });
          if (existing) return answer(existing, false);
          const foreign = all.find((pull) => pull.state === "open" && pull.base.ref === base);
          if (foreign) {
            throw new OutboxRefusal(
              "foreign-pull-request",
              `${foreign.html_url} is already open from ${branch} and is not this Job's`,
            );
          }
          signal?.throwIfAborted();
          const made = await github.request<ApiPull>("POST", `${repoPath}/pulls`, {
            title: neutralise(title, settings.repository),
            head: branch,
            base,
            body: description(head, neutralise(body, settings.repository)),
            draft: true,
          });
          return answer(made, true);
        });
      },

      stageReport(report: Attempt & { text: string }): Promise<Sent> {
        const { stage, attempt, text } = report;
        const safe = neutralise(text, settings.repository);
        return inTurn(() => postOnce(issue, { kind: "report", job: id, stage, attempt }, safe));
      },

      /**
       * Creates the tickets of an approved split as sub-issues of the Job's issue, with their
       * blockers, and returns their numbers. What is on GitHub already is not made again, so it
       * can be run again after it stopped anywhere. Titles and bodies are sent as approved.
       */
      createTickets(
        request: Attempt & { tickets: SplitTicket[] } & Creation,
        answer: GateAnswer,
        /** Keeps the progress: before each issue is sent, and as soon as GitHub has answered. */
        keep: (progress: Creation) => void,
      ): Promise<number[]> {
        const { stage, attempt, tickets } = request;
        if (
          answer.send !== "tickets" ||
          JSON.stringify(answer.tickets) !== JSON.stringify(tickets)
        ) {
          throw new OutboxRefusal("needs-gate", "tickets need a Gate that approved them");
        }
        return inTurn(async () => {
          const bot = await github.botLogin();
          const query = new URLSearchParams({ state: "all", creator: bot, per_page: "100" });
          const own = await github.list<ApiIssue>(`${repoPath}/issues?${query}`);
          const subPath = `${repoPath}/issues/${issue}/sub_issues`;
          const linked = await github.list<ApiIssue>(`${subPath}?per_page=100`);
          /** Only what this App made counts: anyone can paste a marker. */
          const existing = (mark: string) =>
            [...own, ...linked].find((found) => {
              const marker =
                !found.pull_request && found.user?.login === bot
                  ? readMarker(found.body)
                  : undefined;
              return marker !== undefined && formatMarker(marker) === mark;
            });
          const made = [...request.made];
          let { trying } = request;
          for (const [index, { title, body }] of tickets.entries()) {
            let one = made[index];
            if (!one) {
              const mark = formatMarker({
                kind: "ticket",
                job: id,
                stage: `${stage}.${index + 1}`,
                attempt,
              });
              let found = existing(mark);
              // The listing can be behind: what was sent is not sent again on its word.
              if (!found && trying) throw new UnseenTicket(index);
              if (!found) {
                keep({ made, trying: true });
                try {
                  found = await github.request<ApiIssue>("POST", `${repoPath}/issues`, {
                    title,
                    body: `${mark}\n\n${body}`,
                  });
                } catch (error) {
                  // A refusal made nothing. After anything else, it is not known.
                  const refused =
                    error instanceof GitHubError && error.status < 500 && error.status !== 408;
                  if (refused) keep({ made, trying: false });
                  throw error;
                }
              }
              one = { id: found.id, number: found.number };
              made.push(one);
              trying = false;
              keep({ made, trying });
            }
            // By its database id, which is not its number.
            const { id: issueId } = one;
            if (!linked.some((child) => child.id === issueId)) {
              await github.request("POST", subPath, { sub_issue_id: issueId });
            }
          }
          for (const [index, { blockedBy }] of tickets.entries()) {
            if (blockedBy.length === 0) continue;
            const path = `${repoPath}/issues/${made[index]?.number}/dependencies/blocked_by`;
            const have = await github.list<ApiIssue>(`${path}?per_page=100`);
            for (const other of blockedBy) {
              const blocker = made[other - 1] as Creation["made"][number];
              if (have.some((found) => found.id === blocker.id)) continue;
              await github.request("POST", path, { issue_id: blocker.id });
            }
          }
          return made.map((one) => one.number);
        });
      },

      /** Takes a label off the Job's issue. One that is not there counts as taken off. */
      removeLabel(label: string): Promise<{ sent: boolean }> {
        return inTurn(async () => {
          const path = `${repoPath}/issues/${issue}/labels/${encodeURIComponent(label)}`;
          try {
            await github.request("DELETE", path);
            return { sent: true };
          } catch (error) {
            if (error instanceof GitHubError && error.status === 404) return { sent: false };
            throw error;
          }
        });
      },

      /** Any comment that is not a Stage report on the Job's issue needs a Gate's answer. */
      async comment(
        request: Attempt & { issue: number; text: string },
        answer?: GateAnswer,
      ): Promise<Sent> {
        const { stage, attempt, text } = request;
        if (answer?.send !== "comment" || answer.issue !== request.issue || answer.text !== text) {
          throw new OutboxRefusal(
            "needs-gate",
            `a comment on #${request.issue} needs a Gate that approved this text for it`,
          );
        }
        const marker = { kind: "comment", job: id, stage, attempt } as const;
        return inTurn(() => postOnce(request.issue, marker, text));
      },

      /**
       * Answers an item of the Job's pull request: a reply in its review thread, which is then
       * resolved, or a comment on the pull request. Without a Gate only the owner is answered, and
       * the text is neutralised; with one it is sent as approved.
       */
      answer(
        request: Attempt & { item: AnsweredItem; text: string },
        approval?: GateAnswer,
      ): Promise<Sent> {
        return inTurn(async () => {
          const { stage, attempt, item, text } = request;
          const approved =
            approval?.send === "answer" && approval.key === item.key && approval.text === text;
          if (approval && !approved) throw needsGate(`an answer to ${item.key}`);
          const pull = await openPull();
          const marker = { kind: "comment", job: id, stage, attempt } as const;
          const unread = neutralise(
            `*A Worker of maromflow wrote this.*\n\n${text}`,
            settings.repository,
          );
          if (item.kind === "thread") {
            return answerThread(pull, item, marker, approved ? text : unread, approved);
          }
          // A comment on the pull request does not say by itself what it answers.
          const to = item.url
            ? `In answer to ${neutralise(item.url, settings.repository)}\n\n`
            : "";
          if (approved) return postOnce(pull.number, marker, `${to}${text}`);
          if (!(await ownersComment(pull, item))) throw needsGate(`an answer to ${item.key}`);
          return postOnce(pull.number, marker, `${to}${unread}`);
        });
      },

      /**
       * Puts a label on the Job's pull request. One that the repository does not have is not
       * made: GitHub would create it in passing.
       */
      labelPullRequest(
        label: string,
        signal?: AbortSignal,
      ): Promise<{ sent: boolean; missing?: true }> {
        return inTurn(async () => {
          const pull = await openPull();
          try {
            await github.request("GET", `${repoPath}/labels/${encodeURIComponent(label)}`);
          } catch (error) {
            if (error instanceof GitHubError && error.status === 404) {
              return { sent: false, missing: true as const };
            }
            throw error;
          }
          const path = `${repoPath}/issues/${pull.number}/labels`;
          const have = await github.list<{ name: string }>(`${path}?per_page=100`);
          if (have.some((one) => one.name.toLowerCase() === label.toLowerCase())) {
            return { sent: false };
          }
          signal?.throwIfAborted();
          await github.request("POST", path, { labels: [label] });
          return { sent: true };
        });
      },

      markReady(): Promise<Sent> {
        return inTurn(async () => {
          const pull = await openPull();
          if (!pull.draft) return { sent: false, url: pull.html_url };
          await github.graphql(MARK_READY, { id: pull.node_id });
          return { sent: true, url: pull.html_url };
        });
      },

      async reviewThreads(): Promise<ReviewThread[]> {
        return threadsOf(await openPull());
      },

      /** The owner's threads need no Gate. Only threads of the Job's pull request are in reach. */
      resolveThread(thread: string, answer?: GateAnswer): Promise<Sent> {
        return inTurn(async () => {
          const pull = await openPull();
          const found = (await threadsOf(pull)).find((candidate) => candidate.id === thread);
          if (!found) {
            throw new OutboxRefusal("unknown-thread", `${pull.html_url} has no thread ${thread}`);
          }
          if (found.resolved) return { sent: false, url: pull.html_url };
          const approved = answer?.send === "resolve-thread" && answer.thread === thread;
          if (!found.owners && !approved) {
            throw new OutboxRefusal(
              "needs-gate",
              `thread ${thread} was started by ${found.author ?? "a deleted user"}, not the owner`,
            );
          }
          await github.graphql(RESOLVE, { id: thread });
          return { sent: true, url: pull.html_url };
        });
      },
    };
  }

  return { job };
}
