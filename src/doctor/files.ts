/** The checks of the Policy and of the files it names. No file's content is ever printed. */

import { execFile } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { OutboxRefusal } from "../outbox/errors.ts";
import { readPrivateKey } from "../outbox/github.ts";
import { POLICY_FILE, type Policy, readPolicy } from "../settings/policy.ts";
import { shellWord } from "./host.ts";
import type { Places } from "./options.ts";
import { ok, problem, type Result, warning } from "./result.ts";

const run = promisify(execFile);

/** What `claude setup-token` prints. */
export const TOKEN_FORM = /^sk-ant-oat\d\d-[A-Za-z0-9_-]{40,}$/;
/** A token lasts a year: from 11 months on it is said. */
const TOKEN_OLD_MS = 335 * 24 * 60 * 60_000;

export function policyCheck(configDir: string): { result: Result; policy?: Policy } {
  try {
    const policy = readPolicy(configDir, { files: false });
    return { result: ok("The Policy is right."), policy };
  } catch (error) {
    const path = join(configDir, POLICY_FILE);
    const missing = !statSync(path, { throwIfNoEntry: false });
    return {
      result: missing
        ? problem(`There is no Policy ${path}.`, "Make one:", "maromflow setup")
        : problem((error as Error).message, "Put that field of the Policy right (or run setup)."),
    };
  }
}

export function keyCheck({ app }: Policy): { result: Result; key?: KeyObject } {
  const path = app.keyFile;
  try {
    return { result: ok("The App key is right."), key: readPrivateKey(path) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        result: problem(
          `There is no App key at ${path}.`,
          "Put the App's private key there (or run setup).",
        ),
      };
    }
    if (error instanceof OutboxRefusal) {
      return {
        result: problem(
          `Others can read the App key, or it is not yours.`,
          "Make it yours alone:",
          `chmod 600 ${shellWord(path)}`,
        ),
      };
    }
    return {
      result: problem(
        `${path} is not a private key.`,
        "Make a new private key on the App's page and put it there (or run setup).",
      ),
    };
  }
}

export function tokenCheck({ tokenFile }: Policy, now = Date.now()): Result {
  const make = "Run `claude setup-token`, and give its token to:";
  const stats = statSync(tokenFile, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    return problem(`There is no Claude token at ${tokenFile}.`, make, "maromflow setup");
  }
  if ((stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.()) {
    return problem(
      "Others can read the Claude token, or it is not yours.",
      "Make it yours alone:",
      `chmod 600 ${shellWord(tokenFile)}`,
    );
  }
  if (!TOKEN_FORM.test(readFileSync(tokenFile, "utf8").trim())) {
    return problem(
      `${tokenFile} does not hold a token of the form of \`claude setup-token\`.`,
      make,
      "maromflow setup",
    );
  }
  if (now - stats.mtimeMs > TOKEN_OLD_MS) {
    return warning(
      "The Claude token file is over 11 months old, and a token lasts a year.",
      make,
      "maromflow setup",
    );
  }
  return ok("The Claude token is there.");
}

/** `owner/name` and host of a remote's URL; the host is none for a path on this machine. */
export function remoteTarget(url: string): { host?: string; path: string } {
  const scp = url.match(/^(?:[\w.-]+@)?([\w.-]+):(?!\/)(.+)$/);
  let host: string | undefined = scp?.[1];
  let path = scp?.[2] ?? url;
  if (!scp && url.includes("://")) {
    const parsed = new URL(url);
    host = parsed.host || undefined;
    path = parsed.pathname;
  }
  path = path.replace(/\/+$/, "").replace(/\.git$/, "");
  return {
    ...(host !== undefined && { host: host.toLowerCase() }),
    path: path.split("/").slice(-2).join("/").toLowerCase(),
  };
}

/** The remotes of a checkout, or none when it is no git repository. */
export async function remotes(checkout: string): Promise<string[] | undefined> {
  try {
    await run("git", ["-C", checkout, "rev-parse", "--git-dir"]);
  } catch {
    return undefined;
  }
  try {
    const args = ["-C", checkout, "config", "--get-regexp", "^remote\\..*\\.url$"];
    const { stdout } = await run("git", args);
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(line.indexOf(" ") + 1));
  } catch {
    return [];
  }
}

export async function checkoutCheck(
  { webUrl }: Places,
  { checkout, repository }: Pick<Policy, "checkout" | "repository">,
): Promise<Result> {
  const clone = `git clone ${webUrl}/${repository}.git ${shellWord(resolve(checkout))}`;
  if (!statSync(checkout, { throwIfNoEntry: false })?.isDirectory()) {
    return problem(`There is no checkout at ${checkout}.`, "Clone it:", clone);
  }
  const urls = await remotes(checkout);
  if (!urls) {
    return problem(`${checkout} is not a git checkout.`, "Set checkout of the Policy to a clone.");
  }
  const targets = urls.map(remoteTarget).filter(({ path }) => path === repository.toLowerCase());
  if (targets.length === 0) {
    return problem(
      `${checkout} is not a clone of ${repository}.`,
      "Set checkout of the Policy to a clone of it (or run setup).",
    );
  }
  const web = new URL(webUrl).host.toLowerCase();
  return targets.some(({ host }) => host === web)
    ? ok("The checkout is a clone of the repository.")
    : warning(`No remote of the checkout names ${web}; an SSH alias may be why.`);
}
