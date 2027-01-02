/** The base branch as GitHub has it now, fetched into the checkout, and the Repo config on it. */
import { git, gitOk, redact, remoteAccess } from "../outbox/git.ts";
import { type GitHubClient, GitHubError } from "../outbox/github.ts";
import { SettingsError } from "../settings/fields.ts";
import { parseRepoConfig, REPO_CONFIG_FILE, type RepoConfig } from "../settings/repo-config.ts";
import { serial } from "./serial.ts";

/** A ref of maromflow's own, so that no branch and no remote of the human's is moved. */
export const baseRef = (branch: string) => `refs/maromflow/base/${branch}`;

/**
 * The Repo config that counts: the one on the base branch it names. The default branch says where
 * to look.
 */
export async function followBase(
  defaultBranch: string,
  configOn: (branch: string) => Promise<RepoConfig>,
): Promise<RepoConfig> {
  const first = await configOn(defaultBranch);
  if (first.baseBranch === defaultBranch) return first;
  const config = await configOn(first.baseBranch);
  if (config.baseBranch !== first.baseBranch) {
    throw new SettingsError(
      `${REPO_CONFIG_FILE} on ${first.baseBranch}: "baseBranch" must be "${first.baseBranch}"`,
    );
  }
  return config;
}

export function baseBranches(github: GitHubClient, checkout: string, url: string) {
  /** Two fetches into one ref at once fail on git's lock, so they take turns. */
  const turns = new Map<string, ReturnType<typeof serial>>();

  /** Brings `branch` of GitHub to its ref in the checkout, and returns its commit. */
  function fetchBranch(branch: string): Promise<string> {
    const turn = turns.get(branch) ?? serial();
    turns.set(branch, turn);
    return turn(() => fetchNow(branch));
  }

  async function fetchNow(branch: string): Promise<string> {
    const valid = await git(["check-ref-format", `refs/heads/${branch}`]);
    if (valid.code !== 0 || branch.startsWith("-")) {
      throw new Error(`"${branch}" is not a branch name`);
    }
    const path = branch.split("/").map(encodeURIComponent).join("/");
    let head: string;
    try {
      const found = await github.poll<{ object: { sha: string } }>(
        `${github.repoPath}/git/ref/heads/${path}`,
      );
      head = found.object.sha;
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
      throw new Error(`GitHub has no branch "${branch}"`);
    }
    const ref = baseRef(branch);
    const have = await git(["-C", checkout, "rev-parse", "--verify", "--quiet", ref]);
    if (have.stdout.trim() === head) return head;
    await fetchInto(`refs/heads/${branch}`, ref, branch);
    return (await gitOk(["-C", checkout, "rev-parse", ref])).trim();
  }

  /**
   * Brings the commits of a pull request's head into the checkout, also when its branch is gone.
   */
  async function fetchPull(number: number): Promise<void> {
    const ref = `refs/maromflow/pull/${number}`;
    await fetchInto(`refs/pull/${number}/head`, ref, `pull request ${number}`);
  }

  async function fetchInto(from: string, ref: string, what: string): Promise<void> {
    const access = remoteAccess(url, await github.token());
    const fetched = await git(
      [
        "-C",
        checkout,
        ...access.args,
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        url,
        `+${from}:${ref}`,
      ],
      access.env,
    );
    if (fetched.code !== 0) {
      throw new Error(`fetching ${what} failed: ${redact(fetched.stderr, access.secrets).trim()}`);
    }
  }

  /** Read from the fetched commit, never from a working tree. */
  async function configOn(branch: string): Promise<RepoConfig> {
    await fetchBranch(branch);
    const file = `${baseRef(branch)}:${REPO_CONFIG_FILE}`;
    const read = await git(["-C", checkout, "cat-file", "blob", file]);
    if (read.code !== 0) throw new SettingsError(`there is no ${REPO_CONFIG_FILE} on ${branch}`);
    return parseRepoConfig(read.stdout, branch);
  }

  async function repoConfig(): Promise<RepoConfig> {
    const repo = await github.poll<{ default_branch: string }>(github.repoPath);
    return followBase(repo.default_branch, configOn);
  }

  return { fetchBranch, fetchPull, repoConfig };
}
