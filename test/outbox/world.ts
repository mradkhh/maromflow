import { join } from "node:path";
import { createOutbox, type OutboxSettings } from "../../src/outbox/index.ts";
import { commitFile, hostGit, startFakeGitHub } from "../fake-github/server.ts";

export const OWNER = { login: "octo-owner", type: "User" } as const;
export const STRANGER = { login: "someone-else", type: "User" } as const;
export const BRANCH = "job/7-widgets";
export const PUBLISH = { stage: "publish", attempt: 1 };
export const PULL = { ...PUBLISH, title: "Widgets", body: "Widgets for all.", closes: [7] };

/** A fake GitHub, a main repo cloned from it with the Job's branch fetched in, and an Outbox. */
export async function world(options: Parameters<typeof startFakeGitHub>[0] = {}) {
  const github = await startFakeGitHub(options);
  const repo = join(github.root, "main-repo");
  hostGit(github.root, "clone", "--quiet", github.bare, repo);
  hostGit(repo, "remote", "remove", "origin");
  hostGit(repo, "checkout", "--quiet", "-b", BRANCH);
  const head = commitFile(repo, "widget.txt", "widget\n");

  const settings: OutboxSettings = {
    appId: github.app.appId,
    installationId: github.app.installationId,
    keyFile: github.app.keyFile,
    repository: github.repository,
    owner: OWNER.login,
    apiUrl: github.apiUrl,
    gitUrl: github.url,
  };
  const jobSettings = {
    id: "7",
    issue: 7,
    branch: BRANCH,
    base: github.defaultBranch,
    repoDir: repo,
  };
  /** A new Outbox each time, as after a restart. */
  const job = Object.assign(
    (overrides: Partial<typeof jobSettings> = {}) =>
      createOutbox(settings).job({ ...jobSettings, ...overrides }),
    { settings: jobSettings },
  );

  /** Commits on a GitHub branch that did not come through the main repo. */
  const onGitHub = (branch: string, from: string, path: string, content: string) => {
    const other = join(github.root, `other-${github.writes.length}-${path.replaceAll("/", "-")}`);
    hostGit(github.root, "clone", "--quiet", github.bare, other);
    hostGit(other, "checkout", "--quiet", "-B", branch, `origin/${from}`);
    const sha = commitFile(other, path, content);
    hostGit(other, "push", "--quiet", "origin", branch);
    return sha;
  };

  return { github, repo, head, settings, job, onGitHub };
}

export type World = Awaited<ReturnType<typeof world>>;
