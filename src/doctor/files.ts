/** The checks of the Policy and of the files it names. No file's content is ever printed. */

import { execFile } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { OutboxRefusal } from "../outbox/errors.ts";
import { readPrivateKey } from "../outbox/github.ts";
import { POLICY_FILE, type Policy, readPolicy } from "../settings/policy.ts";
import { unreachable } from "./github.ts";
import { shellWord } from "./host.ts";
import type { Places } from "./options.ts";
import { ok, problem, type Result, unknown, warning } from "./result.ts";

const run = promisify(execFile);

/** What `claude setup-token` prints starts like this, and is longer than `TOKEN_MIN`. */
export const TOKEN_START = /^sk-ant-oat\d\d-/;
export const TOKEN_MIN = 100;

/** `unknown`: another form, which a newer Claude Code may well print. */
export function tokenForm(content: string): "right" | "cut" | "unknown" | "empty" {
  const token = content.trim();
  if (token === "") return "empty";
  if (!TOKEN_START.test(token)) return "unknown";
  if (token.length < TOKEN_MIN) return "cut";
  return /^[A-Za-z0-9_-]+$/.test(token) ? "right" : "unknown";
}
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

/** For a secret file that others can read, or that this user cannot. */
function notMine(what: string, path: string): Result {
  const own = statSync(path, { throwIfNoEntry: false })?.uid === process.getuid?.();
  return own
    ? problem(
        `Others can read ${what}, or you cannot.`,
        "Make it yours alone:",
        `chmod 600 ${shellWord(path)}`,
      )
    : problem(
        `${path} belongs to another user.`,
        "Make it yours:",
        `sudo chown "$USER" ${shellWord(path)}`,
      );
}

export function keyCheck({ app }: Policy): { result: Result; key?: KeyObject } {
  const path = app.keyFile;
  try {
    return { result: ok("The App key is right."), key: readPrivateKey(path) };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") {
      return {
        result: problem(
          `There is no App key at ${path}.`,
          "Put the App's private key there (or run setup).",
        ),
      };
    }
    if (code === "EACCES" || error instanceof OutboxRefusal) {
      return { result: notMine("the App key", path) };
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
    return notMine("the Claude token", tokenFile);
  }
  const form = tokenForm(readFileSync(tokenFile, "utf8"));
  if (form === "empty") return problem(`${tokenFile} holds no token.`, make, "maromflow setup");
  if (form === "cut") {
    return problem(
      `The Claude token in ${tokenFile} is cut off.`,
      "Paste it again, whole:",
      "maromflow setup",
    );
  }
  if (form === "unknown") {
    return warning(
      "The Claude token has a form that maromflow does not know. `maromflow doctor --worker` tries it.",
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
    try {
      const parsed = new URL(url);
      host = parsed.host || undefined;
      path = parsed.pathname;
    } catch {
      // No URL at all: it names no repository.
      return { path: "" };
    }
  }
  path = path.replace(/\/+$/, "").replace(/\.git$/, "");
  return {
    ...(host !== undefined && { host: host.toLowerCase() }),
    path: path.split("/").slice(-2).join("/").toLowerCase(),
  };
}

/** The remotes of a checkout, or none when it is no git repository. */
export async function remotes(
  checkout: string,
): Promise<{ name: string; url: string }[] | undefined> {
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
      .map((line) => {
        const at = line.indexOf(" ");
        return { name: line.slice("remote.".length, at - ".url".length), url: line.slice(at + 1) };
      });
  } catch {
    return [];
  }
}

/** The name that GitHub now gives a repository, followed from an old one. */
export type Renamed = (repository: string) => Promise<string | undefined>;

export async function checkoutCheck(
  { webUrl }: Places,
  { checkout, repository }: Pick<Policy, "checkout" | "repository">,
  renamed?: Renamed,
): Promise<Result> {
  const clone = `git clone ${webUrl}/${repository}.git ${shellWord(resolve(checkout))}`;
  if (!statSync(checkout, { throwIfNoEntry: false })?.isDirectory()) {
    return problem(`There is no checkout at ${checkout}.`, "Clone it:", clone);
  }
  const found = await remotes(checkout);
  if (!found) {
    return problem(`${checkout} is not a git checkout.`, "Set checkout of the Policy to a clone.");
  }
  const wanted = repository.toLowerCase();
  const targets = found.map(({ url }) => remoteTarget(url)).filter(({ path }) => path === wanted);
  if (targets.length === 0) {
    const web = new URL(webUrl).host.toLowerCase();
    for (const { name, url } of found) {
      const { host, path } = remoteTarget(url);
      if (!renamed || host !== web) continue;
      let now: string | undefined;
      try {
        now = await renamed(path);
      } catch (error) {
        if (!unreachable(error)) continue;
        return unknown("Checkout: GitHub could not be asked whether its repository was renamed.");
      }
      if (now?.toLowerCase() !== wanted) continue;
      const to = url.replace(/[^/:]+\/[^/]+?(\.git)?\/?$/, `${repository}.git`);
      return warning(
        "The checkout's remote has the repository's old name.",
        "Point it at the new one:",
        `git -C ${shellWord(checkout)} remote set-url ${shellWord(name)} ${shellWord(to)}`,
      );
    }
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
