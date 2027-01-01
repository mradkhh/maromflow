/**
 * A GitHub on localhost: the REST and GraphQL calls maromflow makes, with App auth, and real git
 * over HTTP through `git http-backend`. One instance holds one repository.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

type User = { login: string; type: "User" | "Bot" };
export type FakeComment = { id: number; html_url: string; body: string; user: User };
export type FakePull = {
  number: number;
  node_id: string;
  html_url: string;
  state: "open" | "closed";
  draft: boolean;
  title: string;
  body: string;
  head: string;
  base: string;
  user: User;
};
export type FakeThread = { id: string; pull: number; path: string; resolved: boolean; user: User };
export type FakeRequest = {
  method: string;
  path: string;
  authorization: string;
  /** What the API answered. */
  status?: number;
};
export type FakeIssue = {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  parent: number | undefined;
  blockedBy: number[];
  locked?: boolean;
  /** Set for an issue of another repository, which this fake only knows as a link's other end. */
  repository?: string;
  /** Who made it; the owner of the tests when none is given. */
  user?: User;
  /** How many more listings of the repository's issues leave it out. */
  unlisted?: number;
  /** Its place among the sub-issues of its parent: the order in which they were linked. */
  position?: number;
  created_at: string;
  events: { event: string; created_at: string; label: { name: string } }[];
};

/** Git for test setup: isolated from the machine's config, with a fixed identity. */
export function hostGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

export function commitFile(repo: string, path: string, content: string): string {
  execFileSync("mkdir", ["-p", join(repo, path, "..")]);
  writeFileSync(join(repo, path), content);
  hostGit(repo, "add", "--all");
  hostGit(repo, "commit", "--quiet", "-m", `change ${path}`);
  return hostGit(repo, "rev-parse", "HEAD");
}

export async function startFakeGitHub(
  options: { repository?: string; publicRepo?: boolean; defaultBranch?: string } = {},
) {
  const repository = options.repository ?? "acme/widgets";
  const defaultBranch = options.defaultBranch ?? "main";
  const root = mkdtempSync(join(tmpdir(), "fake-github-"));
  const bare = join(root, `${repository}.git`);
  hostGit(root, "init", "--quiet", "--bare", `--initial-branch=${defaultBranch}`, bare);
  const seed = join(root, "seed");
  hostGit(root, "init", "--quiet", `--initial-branch=${defaultBranch}`, seed);
  commitFile(seed, "README.md", "hello\n");
  hostGit(seed, "push", "--quiet", bare, defaultBranch);

  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const app = {
    appId: "12345",
    installationId: "67890",
    slug: "test-maromflow",
    keyFile: join(root, "app.pem"),
  };
  writeFileSync(app.keyFile, privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  const bot: User = { login: `${app.slug}[bot]`, type: "Bot" };

  const tokens = new Set<string>();
  const comments = new Map<number, FakeComment[]>();
  const pulls: FakePull[] = [];
  const threads: FakeThread[] = [];
  const issues = new Map<number, FakeIssue>();
  /** A later time for each label, as GitHub's clock would give. */
  let labelled = 0;
  /** Counts the links, for the order of sub-issues. */
  let positions = 0;
  /** What actually changed, in order. */
  const writes: string[] = [];
  const requests: FakeRequest[] = [];
  const tokenRequests: unknown[] = [];
  const lose: ((request: FakeRequest) => boolean)[] = [];
  let ids = 0;
  let url = "";
  const settings = {
    /** A cap below GitHub's own, to make paging happen with few items. */
    pageSize: 100,
    rejectPush: false,
    /** For how many listings a new issue is not yet in the list of issues, as GitHub may lag. */
    listingLag: 0,
    /** Git requests are accepted and never answered. */
    stallGit: false,
    /** Every git or API request is answered with a redirect to this origin. */
    redirectTo: undefined as string | undefined,
    /** `Link` headers point at this origin in place of the API's. */
    linkOrigin: undefined as string | undefined,
    graphqlError: undefined as string | undefined,
    /** Only git requests are answered with a redirect to this origin. */
    redirectGitTo: undefined as string | undefined,
    /** Every POST to the repo is refused like this. */
    failWith: undefined as { status: number; headers: Record<string, string> } | undefined,
    /** API requests that match are answered like this and do nothing. */
    outage: undefined as
      | {
          status: number;
          headers?: Record<string, string>;
          matches?: (r: string, body: Record<string, unknown>) => boolean;
        }
      | undefined,
  };
  /** Stalled connections the client has not yet closed. */
  const stalled = new Set<IncomingMessage>();

  const branchHead = (branch: string): string | undefined => {
    try {
      return hostGit(bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`);
    } catch {
      return undefined;
    }
  };
  const refs = () => hostGit(bare, "for-each-ref", "--format=%(refname) %(objectname)");

  function validJwt(jwt: string): boolean {
    const [header, claims, signature] = jwt.split(".");
    if (!header || !claims || !signature) return false;
    const signed = Buffer.from(`${header}.${claims}`);
    if (!verify("RSA-SHA256", signed, publicKey, Buffer.from(signature, "base64url"))) return false;
    const { iat, exp, iss } = JSON.parse(Buffer.from(claims, "base64url").toString()) as {
      iat: number;
      exp: number;
      iss: string;
    };
    const now = Date.now() / 1000;
    return iss === app.appId && iat <= now && exp > now && exp - now <= 600;
  }

  type Answer = { status: number; body: unknown; headers?: Record<string, string> };

  function page<T>(items: T[], at: URL): Answer {
    const number = Number(at.searchParams.get("page") ?? 1);
    // GitHub's default is 30 a page, and it gives no more than 100.
    const asked = Math.min(Number(at.searchParams.get("per_page") ?? 30), 100);
    const size = Math.min(asked, settings.pageSize);
    const start = (number - 1) * size;
    const headers: Record<string, string> = {};
    if (start + size < items.length) {
      const next = new URL(at);
      next.searchParams.set("page", String(number + 1));
      const origin = settings.linkOrigin ?? url;
      headers.link = `<${origin}${next.pathname}${next.search}>; rel="next"`;
    }
    return { status: 200, body: items.slice(start, start + size), headers };
  }

  /** GitHub's limit for a comment and for the description of a pull request. */
  const tooLong = (body: unknown) => [...String(body)].length > 65_536;
  const tooLongAnswer: Answer = { status: 422, body: { message: "Body is too long" } };

  function graphql(query: string, variables: Record<string, unknown>): Answer {
    const ok = (data: object): Answer => ({ status: 200, body: { data } });
    // As GitHub does it: the refused field is null, next to the errors.
    const failed = (message: string): Answer => ({
      status: 200,
      body: { data: { refused: null }, errors: [{ message }] },
    });
    if (settings.graphqlError) return failed(settings.graphqlError);
    if (query.includes("markPullRequestReadyForReview")) {
      const pull = pulls.find((candidate) => candidate.node_id === variables.id);
      if (!pull) return failed("no such pull request");
      pull.draft = false;
      writes.push(`ready #${pull.number}`);
      return ok({ markPullRequestReadyForReview: { pullRequest: { isDraft: false } } });
    }
    if (query.includes("resolveReviewThread")) {
      const thread = threads.find((candidate) => candidate.id === variables.id);
      if (!thread) return failed("no such thread");
      thread.resolved = true;
      writes.push(`resolve ${thread.id}`);
      return ok({ resolveReviewThread: { thread: { isResolved: true } } });
    }
    const all = threads.filter((thread) => thread.pull === variables.number);
    const start = Number(variables.after ?? 0);
    const end = start + settings.pageSize;
    const nodes = all.slice(start, end).map((thread) => ({
      id: thread.id,
      isResolved: thread.resolved,
      path: thread.path,
      comments: {
        nodes: [
          {
            author: {
              __typename: thread.user.type,
              // GraphQL names a bot without the suffix.
              login: thread.user.login.replace("[bot]", ""),
            },
          },
        ],
      },
    }));
    const pageInfo = { hasNextPage: end < all.length, endCursor: String(end) };
    return ok({ repository: { pullRequest: { reviewThreads: { pageInfo, nodes } } } });
  }

  function rest(method: string, at: URL, body: Record<string, unknown>, bearer: string): Answer {
    const path = at.pathname.replace(/^\/api/, "");
    const missing: Answer = { status: 404, body: { message: "Not Found" } };
    const denied: Answer = { status: 401, body: { message: "Bad credentials" } };

    if (path === "/app") {
      return validJwt(bearer) ? { status: 200, body: { id: 12345, slug: app.slug } } : denied;
    }
    if (path === `/app/installations/${app.installationId}/access_tokens`) {
      if (!validJwt(bearer)) return denied;
      tokenRequests.push(body);
      const token = `ghs_${randomBytes(18).toString("hex")}`;
      tokens.add(token);
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      return { status: 201, body: { token, expires_at } };
    }
    if (!tokens.has(bearer)) return denied;
    if (path === "/graphql") {
      return graphql(body.query as string, body.variables as Record<string, unknown>);
    }

    if (settings.failWith && method === "POST") {
      const { status, headers } = settings.failWith;
      return { status, body: { message: "refused" }, headers };
    }

    if (settings.outage && (settings.outage.matches?.(`${method} ${path}`, body) ?? true)) {
      const { status, headers = {} } = settings.outage;
      return { status, body: { message: "unavailable" }, headers };
    }

    const prefix = `/repos/${repository}`;
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return missing;
    const rest = path.slice(prefix.length);

    if (rest === "") return { status: 200, body: { default_branch: defaultBranch } };

    const ref = rest.match(/^\/git\/ref\/heads\/(.+)$/);
    if (ref) {
      const sha = branchHead(decodeURIComponent(ref[1] as string));
      return sha ? { status: 200, body: { object: { sha } } } : missing;
    }

    if (rest === "/issues" && method === "GET") {
      const wanted = at.searchParams.get("labels")?.toLowerCase();
      const state = at.searchParams.get("state") ?? "open";
      const found = [...issues.values()]
        .filter(
          (entry) =>
            !entry.repository &&
            !(at.searchParams.has("creator") && entry.unlisted && entry.unlisted-- > 0) &&
            (!at.searchParams.has("creator") ||
              entry.user?.login === at.searchParams.get("creator")) &&
            (state === "all" || entry.state === state) &&
            (!wanted || entry.labels.some((label) => label.toLowerCase() === wanted)),
        )
        // GitHub's order: the newest first.
        .sort((a, b) => b.number - a.number);
      return page(found.map(shapeIssue), at);
    }
    if (rest === "/issues" && method === "POST") {
      if (tooLong(body.body)) return tooLongAnswer;
      const number = Math.max(0, ...issues.keys(), 100 + pulls.length) + 1;
      const made = addIssue({
        number,
        title: body.title as string,
        body: body.body as string,
        user: bot,
        unlisted: settings.listingLag,
      });
      writes.push(`issue #${number}`);
      return { status: 201, body: shapeIssue(made) };
    }
    const byId = (id: unknown) => [...issues.values()].find((entry) => idOf(entry.number) === id);
    const refused = (message: string): Answer => ({ status: 422, body: { message } });
    const subs = rest.match(/^\/issues\/(\d+)\/sub_issues$/);
    if (subs) {
      const parent = Number(subs[1]);
      if (!issues.has(parent)) return missing;
      if (method === "GET") return page(childrenOf(parent).map(shapeIssue), at);
      const child = byId(body.sub_issue_id);
      if (!child) return missing;
      if (child.parent !== undefined) return refused("Sub-issue may only have one parent");
      child.parent = parent;
      child.position = ++positions;
      writes.push(`sub #${parent} #${child.number}`);
      return { status: 201, body: shapeIssue(issues.get(parent) as FakeIssue) };
    }
    const blocked = rest.match(/^\/issues\/(\d+)\/dependencies\/blocked_by$/);
    if (blocked) {
      const issue = issues.get(Number(blocked[1]));
      if (!issue) return missing;
      if (method === "GET") {
        const found = issue.blockedBy.flatMap((number) => issues.get(number) ?? []);
        return page(found.map(shapeIssue), at);
      }
      const blocker = byId(body.issue_id);
      if (!blocker) return missing;
      if (issue.blockedBy.includes(blocker.number)) return refused("Dependency already exists");
      issue.blockedBy.push(blocker.number);
      writes.push(`blocks #${issue.number} by #${blocker.number}`);
      return { status: 201, body: shapeIssue(issue) };
    }
    const unlabel = rest.match(/^\/issues\/(\d+)\/labels\/([^/]+)$/);
    if (unlabel && method === "DELETE") {
      const issue = issues.get(Number(unlabel[1]));
      const name = decodeURIComponent(unlabel[2] as string);
      const at = issue?.labels.indexOf(name) ?? -1;
      if (!issue || at < 0) return { status: 404, body: { message: "Label does not exist" } };
      issue.labels.splice(at, 1);
      const created_at = new Date(Date.UTC(2026, 0, 1, 0, 0, ++labelled)).toISOString();
      issue.events.push({ event: "unlabeled", created_at, label: { name } });
      writes.push(`unlabel #${issue.number} ${name}`);
      return { status: 200, body: issue.labels.map((label) => ({ name: label })) };
    }
    const events = rest.match(/^\/issues\/(\d+)\/events$/);
    if (events) return page(issues.get(Number(events[1]))?.events ?? [], at);

    const one = rest.match(/^\/issues\/(\d+)$/);
    if (one && method === "GET") {
      const number = Number(one[1]);
      const found = issues.get(number);
      if (found) return { status: 200, body: shapeIssue(found) };
      const pull = pulls.find((candidate) => candidate.number === number);
      if (!pull) return missing;
      return { status: 200, body: { number, title: pull.title, pull_request: {} } };
    }
    const single = rest.match(/^\/issues\/comments\/(\d+)$/);
    if (single && method === "GET") {
      for (const [number, list] of comments) {
        const found = list.find((comment) => comment.id === Number(single[1]));
        const issue_url = `${url}/api/repos/${repository}/issues/${number}`;
        if (found) return { status: 200, body: { ...found, issue_url } };
      }
      return missing;
    }

    const issue = rest.match(/^\/issues\/(\d+)\/comments$/);
    if (issue) {
      const number = Number(issue[1]);
      const list = comments.get(number) ?? [];
      comments.set(number, list);
      if (method === "GET") return page(list, at);
      if (tooLong(body.body)) return tooLongAnswer;
      const comment = addComment(number, bot, body.body as string);
      writes.push(`comment #${number}`);
      return { status: 201, body: comment };
    }

    if (rest === "/pulls") {
      const owner = repository.split("/")[0];
      const shape = (pull: FakePull) => ({
        ...pull,
        head: { ref: pull.head },
        base: { ref: pull.base },
      });
      if (method === "GET") {
        const state = at.searchParams.get("state") ?? "open";
        const wanted = at.searchParams.get("base");
        const found = pulls.filter(
          (pull) =>
            `${owner}:${pull.head}` === at.searchParams.get("head") &&
            (wanted === null || pull.base === wanted) &&
            (state === "all" || pull.state === state),
        );
        return page(found.map(shape), at);
      }
      if (tooLong(body.body)) return tooLongAnswer;
      const { head, base } = body as { head: string; base: string };
      if (!branchHead(head) || !branchHead(base)) {
        return { status: 422, body: { message: "Validation Failed" } };
      }
      if (pulls.some((pull) => pull.head === head && pull.base === base && pull.state === "open")) {
        return { status: 422, body: { message: "A pull request already exists" } };
      }
      const pull = addPull({
        head,
        base,
        title: body.title as string,
        body: body.body as string,
        draft: body.draft === true,
        user: bot,
      });
      writes.push(`pull #${pull.number}`);
      return { status: 201, body: shape(pull) };
    }
    return missing;
  }

  /** The database id, which is never the number. */
  const idOf = (number: number) => 7_000_000 + number * 13;

  const childrenOf = (parent: number) =>
    [...issues.values()]
      .filter((other) => other.parent === parent)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  function addIssue(issue: Partial<FakeIssue> & { number: number; title: string }): FakeIssue {
    const made: FakeIssue = {
      body: "",
      state: "open",
      labels: [],
      parent: undefined,
      blockedBy: [],
      user: { login: "octo-owner", type: "User" },
      created_at: "2026-01-01T00:00:00Z",
      events: [],
      ...(issue.parent !== undefined && { position: ++positions }),
      ...issue,
    };
    issues.set(made.number, made);
    return made;
  }

  function shapeIssue(issue: FakeIssue) {
    const {
      parent,
      blockedBy,
      events,
      labels,
      repository: other,
      position,
      unlisted,
      ...rest
    } = issue;
    const children = childrenOf(issue.number);
    const open = blockedBy.filter((number) => issues.get(number)?.state !== "closed");
    return {
      ...rest,
      id: idOf(issue.number),
      repository_url: `${url}/api/repos/${other ?? repository}`,
      labels: labels.map((name) => ({ name })),
      ...(parent && {
        parent_issue_url: `${url}/api/repos/${repository}/issues/${parent}`,
      }),
      sub_issues_summary: { total: children.length },
      issue_dependencies_summary: {
        blocked_by: open.length,
        total_blocked_by: blockedBy.length,
      },
    };
  }

  function label(number: number, name: string): void {
    const issue = issues.get(number) as FakeIssue;
    const created_at = new Date(Date.UTC(2026, 0, 1, 0, 0, ++labelled)).toISOString();
    issue.labels.push(name);
    issue.events.push({ event: "labeled", created_at, label: { name } });
  }

  function addComment(issue: number, user: User, body: string): FakeComment {
    const id = ++ids;
    const comment = { id, html_url: `${url}/${repository}/issues/${issue}#${id}`, body, user };
    const list = comments.get(issue) ?? [];
    comments.set(issue, [...list, comment]);
    return comment;
  }

  function addPull(
    pull: Pick<FakePull, "head" | "base" | "title" | "body" | "draft" | "user">,
  ): FakePull {
    const number = 100 + pulls.length;
    const made: FakePull = {
      ...pull,
      number,
      node_id: `PR_${number}`,
      html_url: `${url}/${repository}/pull/${number}`,
      state: "open",
    };
    pulls.push(made);
    return made;
  }

  async function read(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  /** True when this request's answer is to be lost: whatever it did stays done. */
  function lost(request: FakeRequest): boolean {
    const index = lose.findIndex((matches) => matches(request));
    if (index >= 0) lose.splice(index, 1);
    return index >= 0;
  }

  async function serveGit(
    request: IncomingMessage,
    response: ServerResponse,
    at: URL,
    seen: FakeRequest,
  ): Promise<void> {
    const input = await read(request);
    const receiving = `${at.pathname}${at.search}`.includes("git-receive-pack");
    const [scheme, encoded] = seen.authorization.split(" ");
    const [user, token] = Buffer.from(encoded ?? "", "base64")
      .toString()
      .split(":");
    const authorized = scheme === "Basic" && user === "x-access-token" && tokens.has(token ?? "");
    if (receiving && settings.rejectPush) {
      // A rude server that repeats the request's secrets in its error text.
      response.writeHead(403, { "content-type": "text/plain" });
      response.end(`rejected: ${seen.authorization} ${token}\n`);
      return;
    }
    if (!authorized && (receiving || !options.publicRepo)) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="fake"' });
      response.end();
      return;
    }

    const before = refs();
    const header = (name: string) => String(request.headers[name] ?? "");
    const backend = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: at.pathname,
        QUERY_STRING: at.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: header("content-type"),
        CONTENT_LENGTH: String(input.length),
        HTTP_CONTENT_ENCODING: header("content-encoding"),
        GIT_PROTOCOL: header("git-protocol"),
        REMOTE_USER: authorized ? "app" : "",
      },
    });
    const output: Buffer[] = [];
    backend.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    // `http-backend` may end without reading it all; its answer says why.
    backend.stdin.on("error", () => {});
    backend.stdin.end(input);
    await new Promise((resolve) => backend.on("close", resolve));

    for (const line of refs().split("\n")) {
      if (!before.split("\n").includes(line)) writes.push(`push ${line.split(" ")[0]}`);
    }
    if (request.method === "POST" && lost(seen)) {
      response.destroy();
      return;
    }
    const all = Buffer.concat(output);
    const split = all.indexOf("\r\n\r\n");
    let status = 200;
    for (const line of all.subarray(0, split).toString().split("\r\n")) {
      const [name = "", value = ""] = line.split(/:\s*/, 2);
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else response.setHeader(name, value);
    }
    response.writeHead(status);
    response.end(all.subarray(split + 4));
  }

  const server = createServer((request, response) => {
    const at = new URL(request.url ?? "/", url);
    const seen: FakeRequest = {
      method: request.method ?? "GET",
      path: `${at.pathname}${at.search}`,
      authorization: request.headers.authorization ?? "",
    };
    requests.push(seen);
    const to = at.pathname.startsWith("/api/")
      ? settings.redirectTo
      : (settings.redirectGitTo ?? settings.redirectTo);
    if (to) {
      response.writeHead(301, { location: `${to}${seen.path}` });
      response.end();
      return;
    }
    if (settings.stallGit && !at.pathname.startsWith("/api/")) {
      stalled.add(request);
      request.socket.once("close", () => stalled.delete(request));
      return;
    }
    const handle = async () => {
      if (!at.pathname.startsWith("/api/")) return serveGit(request, response, at, seen);
      const text = (await read(request)).toString();
      const answer = rest(
        seen.method,
        at,
        text ? (JSON.parse(text) as Record<string, unknown>) : {},
        seen.authorization.replace(/^Bearer /, ""),
      );
      if (lost(seen)) {
        response.destroy();
        return;
      }
      const body = JSON.stringify(answer.body);
      let status = answer.status;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...answer.headers,
      };
      if (seen.method === "GET" && status === 200) {
        // As GitHub does it: the ETag is of the body alone, and a 304 has no `Link`.
        headers.etag = `W/"${createHash("sha1").update(body).digest("hex")}"`;
        if (request.headers["if-none-match"] === headers.etag) {
          status = 304;
          delete headers.link;
        }
      }
      Object.assign(seen, { status });
      response.writeHead(status, headers);
      response.end(status === 304 ? undefined : body);
    };
    handle().catch((error: unknown) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });
  // Never close an idle connection: a busy machine may do so just as the client uses it again,
  // and the Router then waits as for any outage, which no test has asked for.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    apiUrl: `${url}/api`,
    repository,
    defaultBranch,
    /** A temp folder that lives as long as the fake; `close` deletes it. */
    root,
    /** The server's repository on disk, for arranging and reading what is "on GitHub". */
    bare,
    app,
    bot,
    settings,
    writes,
    requests,
    tokens,
    tokenRequests,
    stalled,
    pulls,
    threads,
    branchHead,
    addComment,
    addPull,
    comments: (issue: number) => comments.get(issue) ?? [],
    addIssue,
    idOf,
    label,
    issue: (number: number) => issues.get(number) as FakeIssue,
    addThread(pull: number, user: User, resolved = false): FakeThread {
      const thread = { id: `T_${++ids}`, pull, path: "file.txt", resolved, user };
      threads.push(thread);
      return thread;
    },
    /** The next request that matches is carried out, and its answer never arrives. */
    loseAnswer(matches: (request: FakeRequest) => boolean): void {
      lose.push(matches);
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export type FakeGitHub = Awaited<ReturnType<typeof startFakeGitHub>>;
