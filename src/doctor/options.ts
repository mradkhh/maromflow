/** Where the checks look. The commands pass none of it; tests do. */
export interface Places {
  apiUrl: string;
  /** Where the repository is cloned from, and where the pages of GitHub are. */
  webUrl: string;
  orcaBin: string;
  claudeBin: string;
  /** Where the sandbox looks for the programs it needs. */
  toolDirs: string[];
  nodeVersion: string;
  platform: string;
  /** Stands in for the launcher that holds the sandbox. */
  scriptLauncher?: string | undefined;
}

export const places = (more: Partial<Places> = {}): Places => ({
  apiUrl: "https://api.github.com",
  webUrl: "https://github.com",
  orcaBin: process.env.ORCA_CLI_COMMAND ?? "orca",
  claudeBin: "claude",
  // The `PATH` that the launcher of a sandbox is given.
  toolDirs: ["/usr/local/bin", "/usr/bin", "/bin"],
  nodeVersion: process.versions.node,
  platform: process.platform,
  ...more,
});
