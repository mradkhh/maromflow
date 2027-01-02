/**
 * `maromflow setup`: a guide through the GitHub App, the Claude token, the checkout, the Policy, a
 * sample Repo config and the service. Each present value is the default. It writes nothing to
 * GitHub, and touches no Job.
 */

import { execFile } from "node:child_process";
import { createPrivateKey, type KeyObject } from "node:crypto";
import { accessSync, constants, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { report } from "../doctor/command.ts";
import { remotes, remoteTarget, TOKEN_FORM } from "../doctor/files.ts";
import {
  type App,
  appClient,
  type Installation,
  notInstalled,
  unreachable,
} from "../doctor/github.ts";
import { shellWord } from "../doctor/host.ts";
import { type Places, places } from "../doctor/options.ts";
import { show } from "../doctor/result.ts";
import { runChecks } from "../doctor/run.ts";
import { makeFolder, replaceFile } from "../durable.ts";
import { GitHubError, readPrivateKey } from "../outbox/github.ts";
import { routerRunning } from "../router/lock.ts";
import { defaultConfigDir, POLICY_FILE, readPolicy } from "../settings/policy.ts";
import { REPO_CONFIG_FILE } from "../settings/repo-config.ts";
import { orcaAddRepo, orcaHasRepo, orcaRunning } from "../worker/orca.ts";
import { sampleConfig } from "./sample.ts";
import { hasSystemd, ownProgram, SERVICE, systemctl, unitFile, unitPath } from "./service.ts";
import { Interrupted, type Terminal, terminal } from "./terminal.ts";
import { ownerOnly, readIfThere, writeAsked } from "./write.ts";

const USAGE = `Usage: maromflow setup [--config-dir <dir>]

Sets maromflow up, one question at a time. Run
it again at any time: Enter keeps each value.
`;

/** The answers of a run that did not end, for the next one. No secret is in it. */
const DRAFT_FILE = "setup.json";

const STAGES = [
  ["build", "Build, which writes the code"],
  ["review", "Review, which judges it"],
  ["fix", "Fix, which repairs failures"],
  ["split", "Split, which proposes tickets"],
] as const;

type Raw = Record<string, unknown>;

const object = (value: unknown): Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...(value as Raw) } : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" || typeof value === "number" ? String(value) : undefined;

/** As the Policy resolves its paths. */
const inConfig = (configDir: string, path: string) =>
  resolve(configDir, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

const parsed = (content: string): Raw | undefined => {
  try {
    const value: unknown = JSON.parse(content);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Raw)
      : undefined;
  } catch {
    return undefined;
  }
};

/** Why setup cannot go on now; what was answered is kept. */
class Stop extends Error {}

interface Setup {
  term: Terminal;
  configDir: string;
  where: Places;
  /** The Policy as it is to be; fields that setup does not ask about stay. */
  policy: Raw;
  /** Saves the answers so far. */
  keep(): void;
}

export async function setupCommand(args: string[], more: Partial<Places> = {}): Promise<number> {
  let term: Terminal | undefined;
  try {
    const { values } = parseArgs({
      args,
      options: { "config-dir": { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const configDir = resolve(values["config-dir"] ?? defaultConfigDir());
    term = terminal();
    return await setup(term, configDir, places(more));
  } catch (error) {
    if (error instanceof Interrupted) {
      process.stdout.write("\nStopped. Run setup again: it goes on.\n");
      return 130;
    }
    if (error instanceof Stop) {
      term?.say();
      term?.say(`${error.message} Then run setup again: it goes on.`);
      return 1;
    }
    process.stderr.write(`maromflow setup: ${(error as Error).message}\n`);
    return 2;
  } finally {
    term?.close();
  }
}

async function setup(term: Terminal, configDir: string, where: Places): Promise<number> {
  makeFolder(configDir);
  const policyFile = join(configDir, POLICY_FILE);
  const draftFile = join(configDir, DRAFT_FILE);
  const old = readIfThere(policyFile);
  const present = old === undefined ? undefined : parsed(old);
  if (old !== undefined && !present) {
    term.say("The Policy cannot be read as JSON:");
    term.whole(policyFile);
    const anew = await term.yes("Make a new one? The old one is kept as policy.json.old.");
    if (!anew) throw new Stop("Repair the file.");
  }
  const draft = parsed(readIfThere(draftFile) ?? "");
  if (draft) term.say("Going on where the last run stopped.");
  const state: Setup = {
    term,
    configDir,
    where,
    policy: structuredClone(draft ?? present ?? {}),
    keep: () => replaceFile(draftFile, `${JSON.stringify(state.policy, null, 2)}\n`),
  };

  const repository = await askRepository(state);
  await askApp(state, repository);
  await askToken(state);
  await askCheckout(state, repository);
  await askOwner(state, repository);
  await askModels(state);

  term.say();
  const next = state.policy;
  const written = await writeAsked(
    term,
    policyFile,
    `${JSON.stringify(next, null, 2)}\n`,
    (before) => isDeepStrictEqual(parsed(before), next),
  );
  // With an old one kept, there is nothing of the new one to go on from.
  rmSync(draftFile, { force: true });
  if (!written) term.say("What follows uses the old Policy.");

  await repoConfigStep(state);
  await serviceStep(state);

  term.say();
  term.say("Checks:");
  term.whole(report(await runChecks(configDir, where)));
  if (await term.yes("Try one tiny real Claude run now? It uses a little of your subscription.")) {
    const { workerCheck } = await import("../doctor/worker.ts");
    term.whole(show(await workerCheck(configDir, where)));
  }
  term.say();
  term.say("Setup is over. Check again with: maromflow doctor");
  return 0;
}

async function askRepository({ term, policy, keep }: Setup): Promise<string> {
  for (;;) {
    const given = await term.ask("Target repository (owner/name):", text(policy.repository));
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(given)) {
      policy.repository = given;
      keep();
      return given;
    }
    term.say("Write it as owner/name.");
  }
}

/** "User" or "Organization", as GitHub says without a login. */
async function accountType({ term, where }: Setup, login: string): Promise<string> {
  try {
    const response = await fetch(`${where.apiUrl}/users/${encodeURIComponent(login)}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "maromflow" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      const { type } = (await response.json()) as { type?: string };
      if (type === "User" || type === "Organization") return type;
    }
  } catch {}
  const organization = await term.yes(`Is ${login} an organization?`);
  return organization ? "Organization" : "User";
}

function project(): string {
  const manifest = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { repository: { url: string } };
  return manifest.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
}

/** The page that makes the App, with its name, no webhook and its permissions filled in. */
export function creationPage(web: string, owner: string, type: string): string {
  const query = new URLSearchParams({
    name: `maromflow-${owner}`.slice(0, 34),
    url: project(),
    public: "false",
    webhook_active: "false",
    contents: "write",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    actions: "read",
    statuses: "read",
  });
  const account = type === "Organization" ? `organizations/${owner}/` : "";
  return `${web}/${account}settings/apps/new?${query}`;
}

const isKey = (content: string): boolean => {
  try {
    createPrivateKey(content);
    return true;
  } catch {
    return false;
  }
};

/** Asks for the App ID and key, then finds the installation through GitHub. */
async function askApp(state: Setup, repository: string): Promise<void> {
  const { term, configDir, where, policy, keep } = state;
  const [owner = ""] = repository.split("/");
  const app = object(policy.app);
  policy.app = app;
  const keyFile = inConfig(configDir, text(app.keyFile) ?? "github-app.pem");

  if (app.id === undefined || readIfThere(keyFile) === undefined) {
    const type = await accountType(state, owner);
    let own = true;
    if (type === "User") own = await term.yes(`Is ${owner} your own GitHub account?`, true);
    term.say();
    if (type === "Organization") {
      term.say(`Create the App under ${owner}. You need to be an owner of it, or ask one:`);
    } else if (own) {
      term.say("Create your GitHub App here:");
    } else {
      term.say(
        `${owner} must create the App: a private App works only on the account that owns it. ` +
          "Send them this link:",
      );
    }
    term.whole(creationPage(where.webUrl, owner, type));
    term.say("Press Create GitHub App. Then note the App ID, and generate a private key.");
    if (!own) {
      term.say(
        `${owner} sends you the App ID and the key file by a private way, never where others ` +
          "read. Then put it here.",
      );
    }
  }

  for (;;) {
    for (;;) {
      const id = await term.ask("App ID:", text(app.id));
      if (/^\d+$/.test(id)) {
        if (id !== text(app.id)) app.id = Number(id);
        break;
      }
      term.say("The App ID is a number.");
    }
    keep();
    await askKey(state, keyFile);
    if (await findInstallation(state, repository, keyFile)) return;
  }
}

async function askKey({ term }: Setup, keyFile: string): Promise<void> {
  for (;;) {
    const present = isKey(readIfThere(keyFile) ?? "");
    const given = await term.secret(
      `Private key: the path of the .pem file, or paste the key.${present ? " Enter keeps the present one." : ""}`,
      (so) => so.includes("-----BEGIN") && !so.includes("-----END"),
    );
    if (given === "" && present) break;
    const pasted = given.includes("-----BEGIN");
    const source = pasted ? undefined : given && resolve(given.replace(/^~(?=\/)/, homedir()));
    const content = pasted ? `${given}\n` : source ? readOrNothing(source) : "";
    if (!isKey(content)) {
      // Never what was typed: it may be the key itself, badly pasted.
      term.say("That is no private key, and no file that holds one.");
      continue;
    }
    term.say(pasted ? "Got the key." : "Read the key from the file.");
    if (!(await writeAsked(term, keyFile, content))) break;
    if (source && source !== keyFile) term.say("You can delete the file you downloaded.");
    break;
  }
  await ownerOnly(term, keyFile);
}

const readOrNothing = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

/** False when the App ID and key are to be asked again. */
async function findInstallation(
  { term, where, policy, keep }: Setup,
  repository: string,
  keyFile: string,
): Promise<boolean> {
  const app = object(policy.app);
  policy.app = app;
  let key: KeyObject;
  try {
    key = readPrivateKey(keyFile);
  } catch (error) {
    throw new Stop(`${(error as Error).message}.`);
  }
  const github = appClient(where, repository, {
    appId: String(app.id),
    installationId: "0",
    key,
  });
  const away = () => {
    if (app.installationId !== undefined) {
      term.say("GitHub cannot be reached: the installation is taken as it was.");
      return true;
    }
    throw new Stop("GitHub cannot be reached. Wait for the network.");
  };
  for (;;) {
    let found: App;
    try {
      found = await github.asApp<App>("/app");
    } catch (error) {
      if (unreachable(error)) return away();
      term.say("GitHub does not take this App ID with this key. Try both again.");
      return false;
    }
    try {
      const installation = await github.asApp<Installation>(`${github.repoPath}/installation`);
      if (text(app.installationId) !== String(installation.id)) {
        app.installationId = installation.id;
      }
      keep();
      term.say("The App is installed on the repository.");
      return true;
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) return away();
    }
    term.say();
    term.whole(show(await notInstalled(github, found, repository, where.webUrl)));
    const answer = await term.ask("Press Enter when it is installed (q: leave for now).");
    if (answer.toLowerCase() === "q") throw new Stop("Install the App.");
  }
}

async function askToken({ term, configDir, policy, keep }: Setup): Promise<void> {
  const tokenFile = text(policy.tokenFile) ?? "claude-token";
  const path = inConfig(configDir, tokenFile);
  for (;;) {
    const present = TOKEN_FORM.test((readIfThere(path) ?? "").trim());
    const given = await term.secret(
      "Claude token: run `claude setup-token` in another terminal, and paste the token here." +
        (present ? " Enter keeps the present one." : ""),
    );
    if (given === "" && present) break;
    // A narrow screen may have cut it into lines.
    const token = given.replace(/\s+/g, "");
    if (!TOKEN_FORM.test(token)) {
      term.say("That is not a token of `claude setup-token`: it starts with sk-ant-oat.");
      continue;
    }
    term.say("Got the token.");
    await writeAsked(term, path, `${token}\n`);
    break;
  }
  await ownerOnly(term, path);
  policy.tokenFile = tokenFile;
  keep();
}

async function askCheckout(
  { term, configDir, where, policy, keep }: Setup,
  repository: string,
): Promise<void> {
  const isClone = async (folder: string) =>
    (await remotes(folder))?.some((url) => remoteTarget(url).path === repository.toLowerCase()) ??
    false;
  const here = (await isClone(process.cwd())) ? process.cwd() : undefined;
  let folder: string;
  for (;;) {
    const given = await term.ask(
      `Folder of your local checkout of ${repository}:`,
      text(policy.checkout) ?? here,
    );
    // The Policy's own path starts at the config folder, a typed one where setup runs.
    const asIs = given.startsWith("~/") || given === text(policy.checkout);
    folder = inConfig(configDir, asIs ? given : resolve(given));
    if (given !== "" && (await isClone(folder))) {
      policy.checkout = asIs ? given : folder;
      break;
    }
    term.say("That is no clone of the repository. Clone it, for example with:");
    term.whole(`git clone ${where.webUrl}/${repository}.git`);
  }
  keep();

  const command = `orca repo add --path ${shellWord(folder)}`;
  const known = (await orcaRunning(where.orcaBin))
    ? await orcaHasRepo(where.orcaBin, folder)
    : undefined;
  if (known === true) return;
  term.say();
  if (known === undefined) {
    term.say("Orca does not answer. Once it runs, add the checkout:");
    term.whole(command);
    return;
  }
  term.say("Orca does not have the checkout yet:");
  term.whole(command);
  if (await term.yes("Run it now?")) {
    const added = await orcaAddRepo(where.orcaBin, folder);
    term.say(added ? "Added." : "Orca did not add it. Run the command by hand.");
  }
}

async function askOwner({ term, policy, keep }: Setup, repository: string): Promise<void> {
  const [owner] = repository.split("/");
  for (;;) {
    const given = await term.ask(
      "Your GitHub login (your comments are instructions):",
      text(policy.owner) ?? owner,
    );
    if (/^[A-Za-z0-9-]+$/.test(given)) {
      policy.owner = given;
      keep();
      return;
    }
    term.say("A login has letters, digits and dashes.");
  }
}

async function askModels({ term, policy, keep }: Setup): Promise<void> {
  const stages = object(policy.stages);
  policy.stages = stages;
  term.say();
  term.say("Models: a name or alias that `claude --model` takes. Effort may be left out.");
  let build: Raw = {};
  for (const [stage, title] of STAGES) {
    const had = stages[stage] === undefined ? undefined : object(stages[stage]);
    const from = had ?? build;
    let model = "";
    while (model === "") model = await term.ask(`Model for ${title}:`, text(from.model));
    const effort = await term.ask(
      "Its effort (- for none):",
      text(from.effort) ?? (from.model === undefined ? undefined : "-"),
    );
    const choice: Raw = { ...(had ?? (build.agent ? { agent: build.agent } : {})), model };
    if (effort === "" || effort === "-") delete choice.effort;
    else choice.effort = effort;
    // One that is as Build is left out: it then follows Build.
    const asBuild = had === undefined && stage !== "build" && isDeepStrictEqual(choice, build);
    if (!asBuild) stages[stage] = choice;
    if (stage === "build") build = choice;
    keep();
  }
}

async function repoConfigStep({ term, configDir, where }: Setup): Promise<void> {
  let policy: ReturnType<typeof readPolicy>;
  try {
    policy = readPolicy(configDir);
  } catch (error) {
    term.say(`The Policy is not right yet: ${(error as Error).message}`);
    return;
  }
  const { checkout, repository } = policy;
  let branch: string | undefined;
  let entry: string | undefined;
  let github: ReturnType<typeof appClient> | undefined;
  try {
    const key = readPrivateKey(policy.app.keyFile);
    github = appClient(where, repository, { ...policy.app, key });
    const repo = await github.request<{ default_branch: string }>("GET", github.repoPath);
    branch = repo.default_branch;
    const path = `${github.repoPath}/contents/${REPO_CONFIG_FILE}`;
    const there = await github.request<{ content: string }>("GET", path);
    entry = text(parsed(Buffer.from(there.content, "base64").toString("utf8"))?.entryLabel);
    term.say();
    term.say(`The repository has a ${REPO_CONFIG_FILE} already.`);
  } catch (error) {
    const none = error instanceof GitHubError && error.status === 404;
    const file = join(checkout, REPO_CONFIG_FILE);
    const local = readIfThere(file);
    if (local !== undefined) {
      term.say();
      term.say(
        `The checkout has a ${REPO_CONFIG_FILE}. It counts only once it is on the base branch.`,
      );
      entry = text(parsed(local)?.entryLabel);
    } else {
      if (!none) term.say("GitHub did not say whether the repository has a Repo config.");
      branch ??= await defaultBranch(checkout);
      const label = await term.ask("Label of an issue that starts a Job:", "maromflow");
      const sample = `${JSON.stringify(sampleConfig(checkout, branch, label), null, 2)}\n`;
      term.say();
      term.say(`A sample ${REPO_CONFIG_FILE}:`);
      term.whole(sample);
      if (await term.yes(`Write it into the checkout?`)) {
        writeFileSync(file, sample, { flag: "wx", flush: true });
        entry = label;
        term.say(
          "Written, not committed. Look at it, then commit and push it: it counts only once it " +
            `is on the base branch (${branch}).`,
        );
      }
    }
  }
  if (entry === undefined || !github) return;
  try {
    await github.request("GET", `${github.repoPath}/labels/${encodeURIComponent(entry)}`);
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 404)) return;
    term.say();
    term.say(`The repository has no label "${entry}". Create it:`);
    term.whole(`gh label create ${shellWord(entry)} -R ${repository}`);
    term.whole(`${where.webUrl}/${repository}/labels`);
  }
}

async function defaultBranch(checkout: string): Promise<string> {
  try {
    const args = ["-C", checkout, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"];
    const { stdout } = await promisify(execFile)("git", args);
    return stdout.trim().replace(/^origin\//, "");
  } catch {
    return "main";
  }
}

/** The folders of the programs that the Router and its sandbox run, as PATH has them now. */
function servicePath(where: Places): { path: string[]; missing: string[] } {
  const found: string[] = [dirname(process.execPath)];
  const missing: string[] = [];
  const on = (process.env.PATH ?? "").split(":").filter((dir) => dir.startsWith("/"));
  for (const program of [where.orcaBin, where.claudeBin, "git", "rg", "bwrap", "socat"]) {
    if (program.includes("/")) continue;
    // The folder on PATH, not where a link leads: an update moves what it leads to.
    const dir = on.find((one) => {
      try {
        accessSync(join(one, program), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    if (dir) found.push(dir);
    else missing.push(program);
  }
  return { path: [...new Set([...found, "/usr/local/bin", "/usr/bin", "/bin"])], missing };
}

async function serviceStep({ term, configDir, where }: Setup): Promise<void> {
  term.say();
  const byHand = () => {
    term.say("Run the Router by hand with:");
    const dir = configDir === defaultConfigDir() ? "" : ` --config-dir ${shellWord(configDir)}`;
    const { node, cli } = ownProgram();
    term.whole(`${shellWord(node)} ${shellWord(cli)} run${dir}`);
  };
  if (!(await hasSystemd())) {
    term.say("There is no systemd here, so no service.");
    byHand();
    return;
  }
  const { path, missing } = servicePath(where);
  if (missing.length > 0) term.say(`Not on PATH, so not in the service's: ${missing.join(", ")}.`);
  let unit: string;
  try {
    unit = unitFile({
      ...ownProgram(),
      ...(configDir !== defaultConfigDir() && { configDir }),
      path,
      orcaBin: process.env.ORCA_CLI_COMMAND,
    });
  } catch (error) {
    term.say(`No service: ${(error as Error).message}.`);
    byHand();
    return;
  }
  const file = unitPath();
  const old = readIfThere(file);
  if (old === undefined && !(await term.yes("Install the Router as a service of your user?"))) {
    byHand();
    return;
  }
  if (old !== unit) {
    if (!(await writeAsked(term, file, unit))) return;
    await systemctl("daemon-reload");
  }
  const run = async (question: string, ...args: string[]) => {
    if (!(await term.yes(question))) return;
    const done = await systemctl(...args);
    term.say(done.ok ? "Done." : "That failed. Run it by hand:");
    if (!done.ok) term.whole(`systemctl --user ${args.join(" ")}`);
  };
  if ((await systemctl("is-enabled", SERVICE)).out !== "enabled") {
    await run("Start it at each login?", "enable", SERVICE);
  }
  if ((await systemctl("is-active", SERVICE)).out === "active") {
    if (old !== unit) await run("The service runs. Restart it now?", "restart", SERVICE);
  } else if (await routerRunning(configDir)) {
    term.say("A Router runs by hand. Stop it (Ctrl-C), then start the service with:");
    term.whole(`systemctl --user start ${SERVICE}`);
  } else {
    await run("Start it now?", "start", SERVICE);
  }
}
