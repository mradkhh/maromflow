import { fields } from "./fields.ts";

export const REPO_CONFIG_FILE = ".maromflow.json";

/** The facts about the target repo, as its base branch holds them. */
export interface RepoConfig {
  baseBranch: string;
  entryLabel: string;
  allowedHosts: string[];
}

export function parseRepoConfig(text: string, branch: string): RepoConfig {
  const f = fields(`${REPO_CONFIG_FILE} on ${branch}`, text);
  const root = f.root(["baseBranch", "entryLabel", "allowedHosts"]);
  const hosts = root.allowedHosts ?? [];
  if (!Array.isArray(hosts)) f.fail("allowedHosts", "must be a list");
  return {
    baseBranch: f.text(root.baseBranch, "baseBranch"),
    entryLabel: f.text(root.entryLabel, "entryLabel"),
    allowedHosts: (hosts as unknown[]).map((host, index) => f.text(host, `allowedHosts[${index}]`)),
  };
}
