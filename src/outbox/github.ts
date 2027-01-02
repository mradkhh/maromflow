import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { OutboxRefusal } from "./errors.ts";

const API_VERSION = "2026-03-10";

/** Never a Workflows permission, even if the App was given one by mistake. */
const TOKEN_PERMISSIONS: Record<string, "read" | "write"> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
};

export class GitHubError extends Error {
  readonly status: number;
  /** Seconds GitHub asks to wait, from `retry-after`. */
  readonly retryAfter: number | undefined;
  /** From `x-ratelimit-*`; `remaining` 0 means a rate limit, not a missing permission. */
  readonly rateLimit: { remaining: number; reset: number } | undefined;
  /** Where a redirect leads. */
  readonly location: string | undefined;

  constructor(status: number, message: string, headers?: Headers) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    const number = (name: string) => {
      const value = headers?.get(name);
      return value ? Number(value) : undefined;
    };
    this.location = headers?.get("location") ?? undefined;
    this.retryAfter = number("retry-after");
    const remaining = number("x-ratelimit-remaining");
    const reset = number("x-ratelimit-reset");
    this.rateLimit =
      remaining === undefined || reset === undefined ? undefined : { remaining, reset };
  }
}

export function readPrivateKey(path: string): KeyObject {
  const file = openSync(path, "r");
  try {
    // Checked on the open file, so the file that passes is the file that is read.
    const stats = fstatSync(file);
    if (!stats.isFile()) {
      throw new OutboxRefusal("unsafe-key", `${path} is not a regular file`);
    }
    if ((stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.()) {
      const mode = (stats.mode & 0o777).toString(8);
      throw new OutboxRefusal(
        "unsafe-key",
        `the App key ${path} must belong to you and be readable by you only ` +
          `(mode is ${mode}); run: chmod 600 ${path}`,
      );
    }
    return createPrivateKey(readFileSync(file));
  } finally {
    closeSync(file);
  }
}

export type AppCredentials = { appId: string; installationId: string; key: KeyObject };

export type GitHubClient = ReturnType<typeof createGitHubClient>;

export function createGitHubClient(
  apiUrl: string,
  credentials: AppCredentials,
  repository: { owner: string; name: string },
  /** What the installation token may do; a client that only reads asks for less. */
  permissions: Record<string, "read" | "write"> = TOKEN_PERMISSIONS,
) {
  let cached: { token: string; expires: number } | undefined;
  let botLogin: string | undefined;

  function appJwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = { iat: now - 60, exp: now + 540, iss: credentials.appId };
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
    const signature = sign("RSA-SHA256", Buffer.from(unsigned), credentials.key);
    return `${unsigned}.${signature.toString("base64url")}`;
  }

  async function send(method: string, url: string, bearer: string, body?: object, etag?: string) {
    const response = await fetch(url, {
      method,
      // Never followed, as the token would go along. A 3xx is an answer like any other refusal: a
      // transferred issue gives one.
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${bearer}`,
        "user-agent": "maromflow",
        "x-github-api-version": API_VERSION,
        ...(etag === undefined ? {} : { "if-none-match": etag }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (response.status === 304 && etag !== undefined) {
      return { data: undefined, headers: response.headers, unchanged: true };
    }
    if (!response.ok) {
      let message = text;
      try {
        const parsed = JSON.parse(text) as { message?: string; errors?: unknown };
        message = `${parsed.message} ${parsed.errors ? JSON.stringify(parsed.errors) : ""}`.trim();
      } catch {}
      const path = new URL(url).pathname;
      throw new GitHubError(
        response.status,
        `GitHub ${method} ${path} answered ${response.status}: ${message.replaceAll(bearer, "***")}`,
        response.headers,
      );
    }
    return { data: JSON.parse(text) as unknown, headers: response.headers, unchanged: false };
  }

  async function token(): Promise<string> {
    if (cached && cached.expires > Date.now() + 5 * 60_000) return cached.token;
    const { data } = await send(
      "POST",
      `${apiUrl}/app/installations/${encodeURIComponent(credentials.installationId)}/access_tokens`,
      appJwt(),
      { repositories: [repository.name], permissions },
    );
    const minted = data as { token: string; expires_at: string };
    cached = { token: minted.token, expires: Date.parse(minted.expires_at) };
    return cached.token;
  }

  const repoPath = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;

  /**
   * A call as the installation. A 401 did nothing on GitHub's side, so it is repeated once with a
   * new token; nothing else is.
   */
  async function authed(method: string, url: string, body?: object, etag?: string) {
    const used = await token();
    try {
      return await send(method, url, used, body, etag);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 401)) throw error;
      if (cached?.token === used) cached = undefined;
      return send(method, url, await token(), body, etag);
    }
  }

  async function request<T>(method: string, path: string, body?: object): Promise<T> {
    const { data } = await authed(method, `${apiUrl}${path}`, body);
    return data as T;
  }

  /** The token goes to the API only, wherever a `Link` header points. */
  function inApi(url: string): string {
    if (!url.startsWith(`${apiUrl}/`)) throw new Error("GitHub paged outside its API");
    return url;
  }
  const nextPage = (headers: Headers) => headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];

  type Page = { etag: string; data: unknown; next: string | undefined };
  const seen = new Map<string, Page>();

  /** A GET with `If-None-Match`: what did not change since the last one is not sent again. */
  async function conditional(url: string): Promise<Omit<Page, "etag">> {
    const before = seen.get(url);
    const answer = await authed("GET", url, undefined, before?.etag);
    if (answer.unchanged && before) return before;
    const page = { data: answer.data, next: nextPage(answer.headers) };
    const etag = answer.headers.get("etag");
    // The ETag is of the body alone, and a 304 has no `Link`: a full last page would stay the last
    // one for ever.
    const size = Number(new URL(url).searchParams.get("per_page") ?? 30);
    const mayGrow = !page.next && Array.isArray(page.data) && page.data.length >= size;
    if (etag && !mayGrow) seen.set(url, { etag, ...page });
    else seen.delete(url);
    return page;
  }

  /**
   * The end of a file that the API answers with a redirect to another host, such as a job's log.
   * That one redirect is followed, without the token, and no further one.
   */
  async function download(path: string, tail: number): Promise<{ text: string; cut: boolean }> {
    const used = await token();
    const headers = {
      authorization: `Bearer ${used}`,
      "user-agent": "maromflow",
      "x-github-api-version": API_VERSION,
    };
    const first = await fetch(`${apiUrl}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers,
    });
    await first.body?.cancel();
    const location = first.headers.get("location");
    if (first.status !== 302 || !location) {
      throw new GitHubError(first.status, `GitHub GET ${path} answered ${first.status}`);
    }
    const url = new URL(location);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
      throw new Error("the log is not offered over https");
    }
    const file = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(60_000) });
    if (!file.ok || !file.body) {
      await file.body?.cancel();
      // Not a `GitHubError`, and without the address, which is a signed one.
      throw new Error(`the download answered ${file.status}`);
    }
    // Of any size, as only the end is kept; the time limit ends one that never does.
    let end = Buffer.alloc(0);
    let cut = false;
    try {
      for await (const chunk of file.body) end = Buffer.concat([end, chunk]).subarray(-tail);
    } catch {
      cut = true;
    }
    return { text: end.toString("utf8"), cut };
  }

  return {
    token,
    request,
    repoPath,
    download,

    /** Drops the answers kept for GETs whose address holds `part`, which is not asked again. */
    forget(part: string): void {
      for (const url of seen.keys()) if (url.includes(part)) seen.delete(url);
    },

    /** `pollList` for an answer that holds its list in the field `key`. */
    async pollItems<T>(path: string, key: string): Promise<T[]> {
      const items: T[] = [];
      let url: string | undefined = `${apiUrl}${path}`;
      while (url !== undefined) {
        const page: Omit<Page, "etag"> = await conditional(inApi(url));
        items.push(...((page.data as Record<string, T[]>)[key] ?? []));
        url = page.next;
      }
      return items;
    },

    /** `request` for a GET that is repeated: an unchanged answer costs no rate limit. */
    async poll<T>(path: string): Promise<T> {
      return (await conditional(`${apiUrl}${path}`)).data as T;
    },

    /** `list`, repeated in the same way. */
    async pollList<T>(path: string): Promise<T[]> {
      const items: T[] = [];
      let url: string | undefined = `${apiUrl}${path}`;
      while (url !== undefined) {
        const page: Omit<Page, "etag"> = await conditional(inApi(url));
        items.push(...(page.data as T[]));
        url = page.next;
      }
      return items;
    },

    /**
     * The name a repository has now, also when `name` (`owner/name`) is an old one of it, which
     * GitHub answers with a redirect within its API.
     */
    async movedTo(name: string): Promise<string | undefined> {
      type Repo = { full_name?: string };
      const bearer = await token();
      try {
        const { data } = await send("GET", `${apiUrl}/repos/${name}`, bearer);
        return (data as Repo).full_name;
      } catch (error) {
        const to = error instanceof GitHubError ? error.location : undefined;
        if (to === undefined) throw error;
        return ((await send("GET", inApi(to), bearer)).data as Repo).full_name;
      }
    },

    /** A GET as the App itself, not as its installation: for what is asked about the App. */
    async asApp<T>(path: string): Promise<T> {
      return (await send("GET", `${apiUrl}${path}`, appJwt())).data as T;
    },

    /** The login under which this App's writes appear, for example `name[bot]`. */
    async botLogin(): Promise<string> {
      if (botLogin === undefined) {
        const { data } = await send("GET", `${apiUrl}/app`, appJwt());
        botLogin = `${(data as { slug: string }).slug}[bot]`;
      }
      return botLogin;
    },

    async list<T>(path: string): Promise<T[]> {
      const items: T[] = [];
      let url: string | undefined = `${apiUrl}${path}`;
      while (url !== undefined) {
        const page: { data: unknown; headers: Headers } = await authed("GET", inApi(url));
        items.push(...(page.data as T[]));
        url = nextPage(page.headers);
      }
      return items;
    },

    async graphql<T>(query: string, variables: object): Promise<T> {
      const { data, headers } = await authed("POST", `${apiUrl}/graphql`, { query, variables });
      const result = data as { data?: T; errors?: { message: string; type?: string }[] };
      if (result.errors?.length || result.data === undefined) {
        const reasons = result.errors?.map((error) => error.message).join("; ") ?? "no data";
        // GraphQL says with a 200 what REST says with a status.
        const limited =
          result.errors?.some((error) => error.type === "RATE_LIMITED") ||
          headers.get("x-ratelimit-remaining") === "0" ||
          /rate limit/i.test(reasons);
        const status = limited ? 429 : /something went wrong/i.test(reasons) ? 502 : 200;
        throw new GitHubError(status, `GitHub GraphQL failed: ${reasons}`, headers);
      }
      return result.data;
    },
  };
}
