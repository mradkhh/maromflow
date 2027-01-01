import { isIP } from "node:net";
import { fields } from "./fields.ts";

export const REPO_CONFIG_FILE = ".maromflow.json";

/** The facts about the target repo, as its base branch holds them. */
export interface RepoConfig {
  baseBranch: string;
  entryLabel: string;
  /** A labelled issue with this label and no sub-issues is a spec to split into tickets. */
  specLabel?: string;
  allowedHosts: string[];
  /** Installs the packages of a fresh clone. */
  install?: string;
  /** Must pass before a pull request is opened. */
  verify?: string;
  /** Ports of this machine that the verify command may reach. */
  localPorts: number[];
  /** Outbound texts that need no Gate. */
  textsWithoutGate: TextKind[];
  /** A change to a file that matches one of `paths` gets `label` on its pull request. */
  risk?: { label: string; paths: string[] };
  /** The repo's own skill of a Stage, in place of the shipped instructions. */
  skills: Partial<Record<WorkerStage, string>>;
}

/** The Stages that have a Worker. */
export const WORKER_STAGES = ["split", "build", "fix", "review"] as const;
export type WorkerStage = (typeof WORKER_STAGES)[number];

/** "job-issue-comment": a comment on the Job's own issue. */
const TEXT_KINDS = ["job-issue-comment"] as const;
export type TextKind = (typeof TEXT_KINDS)[number];

/** The sandbox's own listeners inside. */
const TAKEN_PORTS = [1080, 3128];

/** Whether a pattern of `allowedHosts` names this machine, however it is spelled. */
function isLocalHost(pattern: string): boolean {
  const name = isIP(pattern) === 6 ? `[${pattern}]` : pattern.replace(/:\d+$/, "");
  let host: string;
  try {
    host = new URL(`http://${name.replace(/^\*\./, "")}`).hostname.replace(/\.$/, "");
  } catch {
    return false;
  }
  return /(^|\.)localhost$|^ip6-(localhost|loopback)$|^127\.|^0\.|^\[::1?\]$|^\[::ffff:7f/.test(
    host,
  );
}

/** A path inside the repo, as git names it. Whether it is there is for the Stage to see. */
function isRepoPath(path: string): boolean {
  if (/[\\\p{Cc}]/u.test(path)) return false;
  return path.split("/").every((part) => !["", ".", "..", ".git"].includes(part.toLowerCase()));
}

export function parseRepoConfig(text: string, branch: string): RepoConfig {
  const f = fields(`${REPO_CONFIG_FILE} on ${branch}`, text);
  const root = f.root([
    "baseBranch",
    "entryLabel",
    "specLabel",
    "allowedHosts",
    "install",
    "verify",
    "localPorts",
    "textsWithoutGate",
    "skills",
    "risk",
  ]);
  const named = f.object(root.skills ?? {}, "skills", [...WORKER_STAGES]);
  const skills: RepoConfig["skills"] = {};
  for (const stage of WORKER_STAGES) {
    if (named[stage] === undefined) continue;
    // A folder may be named with a slash at its end.
    const path = f.text(named[stage], `skills.${stage}`).replace(/(?<=[^/])\/+$/, "");
    if (!isRepoPath(path)) f.fail(`skills.${stage}`, "must be a path inside the repository");
    skills[stage] = path;
  }
  const hosts = root.allowedHosts ?? [];
  if (!Array.isArray(hosts)) f.fail("allowedHosts", "must be a list");
  const allowedHosts = (hosts as unknown[]).map((host, index) => {
    const pattern = f.text(host, `allowedHosts[${index}]`);
    if (isLocalHost(pattern)) {
      f.fail(`allowedHosts[${index}]`, "cannot name this machine; see localPorts");
    }
    return pattern;
  });
  const ports = root.localPorts ?? [];
  if (!Array.isArray(ports)) f.fail("localPorts", "must be a list");
  const localPorts = (ports as unknown[]).map((port, index) => {
    const field = `localPorts[${index}]`;
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      f.fail(field, "must be a port number from 1 to 65535");
    }
    if ((port as number) < 1024) f.fail(field, "is below 1024, which cannot be listened on inside");
    if (TAKEN_PORTS.includes(port as number)) f.fail(field, "is used by the sandbox itself");
    if ((ports as unknown[]).indexOf(port) !== index) f.fail(field, "is there twice");
    return port as number;
  });
  const kinds = root.textsWithoutGate ?? [];
  if (!Array.isArray(kinds)) f.fail("textsWithoutGate", "must be a list");
  const textsWithoutGate = (kinds as unknown[]).map((kind, index) => {
    const field = `textsWithoutGate[${index}]`;
    if (!(TEXT_KINDS as readonly unknown[]).includes(kind)) {
      f.fail(field, `must be "${TEXT_KINDS.join('" or "')}"`);
    }
    if ((kinds as unknown[]).indexOf(kind) !== index) f.fail(field, "is there twice");
    return kind as TextKind;
  });
  let risk: RepoConfig["risk"];
  if (root.risk !== undefined) {
    const given = f.object(root.risk, "risk", ["label", "paths"]);
    if (!Array.isArray(given.paths) || given.paths.length === 0 || given.paths.length > 100) {
      f.fail("risk.paths", "must be a list of 1 to 100 patterns");
    }
    const paths = (given.paths as unknown[]).map((one, index) => {
      const field = `risk.paths[${index}]`;
      const pattern = f.text(one, field);
      if (pattern.length > 200) f.fail(field, "is over 200 characters");
      // Each of these would match no file, which would look like a change without risk.
      if (/^\.?\//.test(pattern)) {
        f.fail(
          field,
          'cannot start with "/" or "./": write the path from the root of the repository',
        );
      }
      if (pattern.endsWith("/")) {
        f.fail(field, 'cannot end with "/": write "folder/**" for all in a folder');
      }
      if (/[{}[\]!?]/.test(pattern)) {
        f.fail(field, 'cannot hold {}[]!?: only "*" and "**" stand for other characters');
      }
      return pattern;
    });
    risk = { label: f.text(given.label, "risk.label"), paths };
  }
  const specLabel = root.specLabel === undefined ? undefined : f.text(root.specLabel, "specLabel");
  // Every ticket would be split.
  if (specLabel?.toLowerCase() === String(root.entryLabel).toLowerCase()) {
    f.fail("specLabel", "cannot be the entry label");
  }
  return {
    ...(risk && { risk }),
    ...(specLabel !== undefined && { specLabel }),
    skills,
    textsWithoutGate,
    baseBranch: f.text(root.baseBranch, "baseBranch"),
    entryLabel: f.text(root.entryLabel, "entryLabel"),
    allowedHosts,
    localPorts,
    ...(root.install !== undefined && { install: f.text(root.install, "install") }),
    ...(root.verify !== undefined && { verify: f.text(root.verify, "verify") }),
  };
}
