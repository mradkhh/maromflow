/** The one list of checks, for `doctor`, the end of `setup` and the Router. It changes nothing. */
import type { Policy } from "../settings/policy.ts";
import { serviceChecks } from "../setup/service.ts";
import { checkoutCheck, keyCheck, policyCheck, tokenCheck } from "./files.ts";
import { appClient, githubChecks } from "./github.ts";
import {
  claudeCheck,
  gitCheck,
  localServerCheck,
  nodeAndSystem,
  orcaCheck,
  sandboxCheck,
} from "./host.ts";
import type { Places } from "./options.ts";
import { needs, type Result, unknown } from "./result.ts";

/** Where no Stage runs on Claude's subscription, the token is not read, so it stops nothing. */
function token(policy: Policy): Result {
  const { build, split, fix, review, escalation, overrides } = policy;
  const choices = [build, split, fix, review, escalation, ...overrides.values()];
  const result = tokenCheck(policy);
  const used = choices.some((choice) => choice && choice.agent !== "claude-local");
  return used || result.state !== "problem" ? result : { ...result, state: "warning" };
}

/** A check that throws is one that could not be made: it stops none of the others. */
async function guarded(
  name: string,
  check: () => Result | Result[] | Promise<Result | Result[]>,
): Promise<Result[]> {
  try {
    return [await check()].flat();
  } catch (error) {
    const why = (error as Error).message.split("\n")[0]?.slice(0, 200);
    return [unknown(`${name}: could not be checked (${why}).`)];
  }
}

export async function runChecks(
  configDir: string,
  places: Places,
  /** The Router asks nothing about the service that is to run it. */
  { service = true } = {},
): Promise<Result[]> {
  const { result, policy } = policyCheck(configDir);
  let key: ReturnType<typeof keyCheck> | undefined;
  const keyResults = await guarded("App key", () => {
    if (!policy) return needs("App key", "the Policy");
    key = keyCheck(policy);
    return key.result;
  });
  const of = (what: string) => needs(what, "the Policy");
  const read = key?.key;
  const renamed =
    policy && read
      ? (name: string) =>
          appClient(places, policy.repository, { ...policy.app, key: read }).movedTo(name)
      : undefined;
  const all = await Promise.all([
    guarded("Node and system", () => nodeAndSystem(places)),
    guarded("git", gitCheck),
    guarded("Sandbox", () => sandboxCheck(places)),
    guarded("Claude Code", () => claudeCheck(places)),
    guarded("Orca", () => orcaCheck(places, policy?.checkout)),
    result,
    guarded("Checkout", () => (policy ? checkoutCheck(places, policy, renamed) : of("Checkout"))),
    keyResults,
    guarded("Claude token", () => (policy ? token(policy) : of("Claude token"))),
    guarded("GitHub App", () =>
      policy ? githubChecks(places, policy, read) : of("GitHub App and Repo config"),
    ),
    guarded("claude-local", () =>
      policy?.claudeLocal ? localServerCheck(policy.claudeLocal.url) : [],
    ),
    guarded("Service", () => (service ? serviceChecks(configDir) : [])),
  ]);
  return all.flat();
}
