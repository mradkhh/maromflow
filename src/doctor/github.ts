/** The checks of the GitHub App and of what the target repository holds. It only reads. */
import type { KeyObject } from "node:crypto";
import { createGitHubClient, type GitHubClient, GitHubError } from "../outbox/github.ts";
import { followBase } from "../router/base.ts";
import type { Policy } from "../settings/policy.ts";
import { parseRepoConfig, REPO_CONFIG_FILE, type RepoConfig } from "../settings/repo-config.ts";
import { hostMatches } from "../worker/sandbox.ts";
import { shellWord } from "./host.ts";
import type { Places } from "./options.ts";
import { needs, ok, problem, type Result, unknown, warning } from "./result.ts";

/** What the App is given, and all that it is given. `metadata` GitHub sets by itself. */
export const PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  actions: "read",
  checks: "read",
  statuses: "read",
} as const;

const LEVELS: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** What this check reads with. */
const READ = { contents: "read", issues: "read" } as const;

export interface App {
  slug: string;
  owner: { login: string; type: string };
  permissions?: Record<string, string>;
}

export interface Installation {
  id: number;
  permissions: Record<string, string>;
  account?: { login: string; type: string };
  suspended_at?: string | null;
}

export function appClient(
  places: Places,
  repository: string,
  app: { appId: string; installationId: string; key: KeyObject },
): GitHubClient {
  const [owner = "", name = ""] = repository.split("/");
  return createGitHubClient(places.apiUrl, app, { owner, name }, READ);
}

/** Whether GitHub gave no verdict: it is away, slow or limiting. */
export function unreachable(error: unknown): boolean {
  if (!(error instanceof GitHubError)) return true;
  const { status, rateLimit, retryAfter } = error;
  return status >= 500 || status === 429 || retryAfter !== undefined || rateLimit?.remaining === 0;
}

const couldNot = (what: string, error: unknown) =>
  unknown(
    `${what}: GitHub could not be asked (${(error as Error).message.split("\n")[0]?.slice(0, 160)}).`,
  );

const status = (error: unknown) => (error instanceof GitHubError ? error.status : undefined);

/** Where the settings of an account are on GitHub. */
export const settingsPage = (web: string, account: { login: string; type: string }) =>
  account.type === "Organization"
    ? `${web}/organizations/${account.login}/settings`
    : `${web}/settings`;

/**
 * Why the App is not on the repository, and what to do. A private App can be installed only on the
 * account that owns it.
 */
export async function notInstalled(
  github: GitHubClient,
  app: App,
  repository: string,
  web: string,
): Promise<Result> {
  const [owner = ""] = repository.split("/");
  const installations =
    await github.asApp<{ id: number; account: { login: string; type: string } }[]>(
      "/app/installations",
    );
  const there = installations.find(
    ({ account }) => account.login.toLowerCase() === owner.toLowerCase(),
  );
  if (there) {
    return problem(
      `The App is installed on ${owner}, but not for ${repository}.`,
      "Select the repository in the installation (and check its name):",
      `${settingsPage(web, there.account)}/installations/${there.id}`,
    );
  }
  const page = `${web}/apps/${app.slug}/installations/new`;
  if (app.owner.login.toLowerCase() === owner.toLowerCase()) {
    return problem(
      `The App is not installed on ${repository}.`,
      "Install it (and check the repository's name):",
      page,
    );
  }
  return problem(
    `The App is not installed on ${repository}. The App belongs to ${app.owner.login}, the ` +
      `repository to ${owner}.`,
    `A private App can be installed only on the account that owns it. Create the App under ` +
      `${owner} (run setup), or make it public and have ${owner} install it:`,
    page,
  );
}

function permissionChecks(app: App, installation: Installation, web: string): Result {
  const have = installation.permissions;
  const level = (given: Record<string, string>, name: string) => LEVELS[given[name] ?? ""] ?? 0;
  const needed = Object.entries(PERMISSIONS);
  const missing = needed.filter(([name, need]) => level(have, name) < (LEVELS[need] ?? 0));
  const account = installation.account ?? app.owner;
  if (missing.length > 0) {
    const list = missing.map(([name, need]) => `${name} (${need})`).join(", ");
    const granted = missing.every(
      ([name, need]) => level(app.permissions ?? {}, name) >= (LEVELS[need] ?? 0),
    );
    return granted
      ? problem(
          `The installation lacks permissions: ${list}.`,
          "Accept the App's new permissions:",
          `${settingsPage(web, account)}/installations/${installation.id}`,
        )
      : problem(
          `The App lacks permissions: ${list}.`,
          "Add them, then accept them at the installation:",
          `${settingsPage(web, app.owner)}/apps/${app.slug}/permissions`,
        );
  }
  const more = Object.keys(have).filter(
    (name) =>
      name !== "metadata" &&
      level(have, name) > (LEVELS[PERMISSIONS[name as keyof typeof PERMISSIONS]] ?? 0),
  );
  return more.length > 0
    ? warning(
        `The App has more permissions than needed: ${more.join(", ")}.`,
        "Take them away:",
        `${settingsPage(web, app.owner)}/apps/${app.slug}/permissions`,
      )
    : ok("App permissions are right.");
}

/** The Repo config as the base branch on GitHub holds it. */
export async function configOnGitHub(github: GitHubClient): Promise<RepoConfig> {
  const repo = await github.request<{ default_branch: string }>("GET", github.repoPath);
  return followBase(repo.default_branch, async (branch) => {
    const path = `${github.repoPath}/contents/${REPO_CONFIG_FILE}?ref=${encodeURIComponent(branch)}`;
    const file = await github.request<{ content: string }>("GET", path).catch((error) => {
      if (status(error) !== 404) throw error;
      throw new Error(`there is no ${REPO_CONFIG_FILE} on ${branch}`);
    });
    return parseRepoConfig(Buffer.from(file.content, "base64").toString("utf8"), branch);
  });
}

const needsConfig = (other: string) => [
  needs("Repo config", other),
  needs("Labels", "the Repo config"),
];

/** The command that makes a label. */
export const labelCommand = (label: string, repository: string) =>
  // One that starts with a dash would be taken for an option.
  label.startsWith("-")
    ? `gh label create -R ${repository} -- ${shellWord(label)}`
    : `gh label create ${shellWord(label)} -R ${repository}`;

async function labelCheck(
  github: GitHubClient,
  web: string,
  repository: string,
  what: string,
  label: string,
  make: (line: string, fix: string, run: string) => Result,
): Promise<Result> {
  try {
    await github.request("GET", `${github.repoPath}/labels/${encodeURIComponent(label)}`);
    return ok(`The ${what} label "${label}" is there.`);
  } catch (error) {
    if (status(error) !== 404) return couldNot(`The ${what} label`, error);
    return make(
      `The repository has no ${what} label "${label}".`,
      "Create it:",
      `${labelCommand(label, repository)}\n${web}/${repository}/labels`,
    );
  }
}

/** Draft pull requests are for public repositories and paid plans; GitHub tells it only so. */
async function planCheck(github: GitHubClient, branch: string): Promise<Result[]> {
  const path = branch.split("/").map(encodeURIComponent).join("/");
  try {
    await github.request("GET", `${github.repoPath}/rules/branches/${path}`);
  } catch (error) {
    if (status(error) === 403 && /Upgrade to GitHub|repository public/.test(String(error))) {
      return [
        warning(
          "The repository is private on a free plan, where GitHub may refuse draft pull requests.",
          "Make it public, or take a paid plan.",
        ),
      ];
    }
  }
  return [];
}

/** `owner` of the Policy is a person: their comments are instructions. */
async function ownerCheck(github: GitHubClient, login: string): Promise<Result> {
  const fix = "Set owner of the Policy to your own GitHub login (or run setup).";
  try {
    const path = `/users/${encodeURIComponent(login)}`;
    const { type } = await github.request<{ type: string }>("GET", path);
    return type === "User"
      ? ok(`${login} is the owner.`)
      : problem(`owner of the Policy is ${login}, which is not a person's account.`, fix);
  } catch (error) {
    if (status(error) !== 404) return couldNot("Owner", error);
    return problem(`GitHub has no account ${login}.`, fix);
  }
}

async function repoChecks(github: GitHubClient, policy: Policy, web: string): Promise<Result[]> {
  let config: RepoConfig;
  try {
    config = await configOnGitHub(github);
    if (config.allowedHosts.some((pattern) => hostMatches(pattern, "api.anthropic.com", 443))) {
      throw new Error('"allowedHosts" of the Repo config cannot hold api.anthropic.com');
    }
  } catch (error) {
    if (error instanceof GitHubError && unreachable(error)) {
      return [couldNot("Repo config", error), needs("Labels", "the Repo config")];
    }
    if (error instanceof TypeError || (error as Error).name === "TimeoutError") {
      return [couldNot("Repo config", error), needs("Labels", "the Repo config")];
    }
    return [
      problem(
        `Repo config: ${(error as Error).message}.`,
        `Commit a right ${REPO_CONFIG_FILE} to the base branch (setup writes a sample).`,
      ),
      needs("Labels", "the Repo config"),
    ];
  }
  const label = (what: string, name: string, make: typeof problem | typeof warning) =>
    labelCheck(github, web, policy.repository, what, name, make);
  const labels = [
    label("entry", config.entryLabel, problem),
    // Without these two, work goes on: a risky change is only not marked, and nothing split.
    ...(config.risk ? [label("risk", config.risk.label, warning)] : []),
    ...(config.specLabel ? [label("spec", config.specLabel, warning)] : []),
  ];
  return [
    ok(`Repo config on ${config.baseBranch} is right.`),
    ...(await Promise.all(labels)),
    ...(await planCheck(github, config.baseBranch)),
  ];
}

/** App ID and key, installation, permissions, Repo config and labels. */
export async function githubChecks(
  places: Places,
  policy: Policy,
  key: KeyObject | undefined,
): Promise<Result[]> {
  const rest = (other: string) => [
    needs("Installation", other),
    needs("App permissions", other),
    ...needsConfig(other),
  ];
  if (!key) return [needs("App ID and key", "the key file"), ...rest("the key file")];
  const github = appClient(places, policy.repository, { ...policy.app, key });
  let app: App;
  try {
    app = await github.asApp<App>("/app");
  } catch (error) {
    if (unreachable(error)) return [couldNot("App ID and key", error), ...rest("GitHub")];
    return [
      problem(
        "GitHub does not take the App ID with this key.",
        "Set app.id of the Policy to the ID on the App's page, or make a new private key there " +
          "(run setup). A wrong clock of this machine does the same.",
      ),
      ...rest("the right App ID and key"),
    ];
  }
  const fits = ok(`App ID and key fit: ${app.slug}.`);
  let installation: Installation;
  try {
    installation = await github.asApp<Installation>(`${github.repoPath}/installation`);
  } catch (error) {
    const why =
      unreachable(error) || status(error) !== 404
        ? couldNot("Installation", error)
        : await notInstalled(github, app, policy.repository, places.webUrl);
    return [fits, why, ...rest("the installation").slice(1)];
  }
  if (installation.suspended_at) {
    const page = `${settingsPage(places.webUrl, installation.account ?? app.owner)}/installations`;
    return [
      fits,
      problem("The installation of the App is suspended.", "Unsuspend it:", page),
      ...rest("the installation").slice(1),
    ];
  }
  const installed =
    String(installation.id) === policy.app.installationId
      ? ok("The App is installed.")
      : problem(
          "app.installationId of the Policy is wrong.",
          `Set it to ${installation.id} (or run setup).`,
        );
  const permissions = permissionChecks(app, installation, places.webUrl);
  const head = [fits, installed, permissions];
  if (installed.state !== "ok") return [...head, ...needsConfig("the installation ID")];
  const lacking = Object.keys(READ).some((name) => !installation.permissions[name]);
  if (lacking) return [...head, ...needsConfig("the App permissions")];
  head.push(await ownerCheck(github, policy.owner));
  return [...head, ...(await repoChecks(github, policy, places.webUrl))];
}
