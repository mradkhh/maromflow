import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { OutboxRefusal } from "./errors.ts";

const API_VERSION = "2026-03-10";

/** Never a Workflows permission, even if the App was given one by mistake. */
const TOKEN_PERMISSIONS = { contents: "write", pull_requests: "write", issues: "write" };

export class GitHubError extends Error {
  readonly status: number;
  /** Seconds GitHub asks to wait, from `retry-after`. */
  readonly retryAfter: number | undefined;
  /** From `x-ratelimit-*`; `remaining` 0 means a rate limit, not a missing permission. */
  readonly rateLimit: { remaining: number; reset: number } | undefined;

  constructor(status: number, message: string, headers?: Headers) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    const number = (name: string) => {
      const value = headers?.get(name);
      return value ? Number(value) : undefined;
    };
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

  async function send(method: string, url: string, bearer: string, body?: object) {
    const response = await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${bearer}`,
        "user-agent": "maromflow",
        "x-github-api-version": API_VERSION,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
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
    return { data: JSON.parse(text) as unknown, headers: response.headers };
  }

  async function token(): Promise<string> {
    if (cached && cached.expires > Date.now() + 5 * 60_000) return cached.token;
    const { data } = await send(
      "POST",
      `${apiUrl}/app/installations/${encodeURIComponent(credentials.installationId)}/access_tokens`,
      appJwt(),
      { repositories: [repository.name], permissions: TOKEN_PERMISSIONS },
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
  async function authed(method: string, url: string, body?: object) {
    const used = await token();
    try {
      return await send(method, url, used, body);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 401)) throw error;
      if (cached?.token === used) cached = undefined;
      return send(method, url, await token(), body);
    }
  }

  async function request<T>(method: string, path: string, body?: object): Promise<T> {
    const { data } = await authed(method, `${apiUrl}${path}`, body);
    return data as T;
  }

  return {
    token,
    request,
    repoPath,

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
        // The token goes to the API only, wherever a `Link` header points.
        if (!url.startsWith(`${apiUrl}/`)) throw new Error("GitHub paged outside its API");
        const page: { data: unknown; headers: Headers } = await authed("GET", url);
        items.push(...(page.data as T[]));
        url = page.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      }
      return items;
    },

    async graphql<T>(query: string, variables: object): Promise<T> {
      const { data, headers } = await authed("POST", `${apiUrl}/graphql`, { query, variables });
      const result = data as { data?: T; errors?: { message: string }[] };
      if (result.errors?.length || result.data === undefined) {
        const reasons = result.errors?.map((error) => error.message).join("; ");
        throw new GitHubError(200, `GitHub GraphQL failed: ${reasons}`, headers);
      }
      return result.data;
    },
  };
}
