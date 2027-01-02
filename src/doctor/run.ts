/** The one list of checks, for `doctor`, the end of `setup` and the Router. It changes nothing. */
import type { Policy } from "../settings/policy.ts";
import { serviceChecks } from "../setup/service.ts";
import { checkoutCheck, keyCheck, policyCheck, tokenCheck } from "./files.ts";
import { githubChecks } from "./github.ts";
import {
  claudeCheck,
  gitCheck,
  localServerCheck,
  nodeAndSystem,
  orcaCheck,
  sandboxCheck,
} from "./host.ts";
import type { Places } from "./options.ts";
import { needs, type Result } from "./result.ts";

/** Where no Stage runs on Claude's subscription, the token is not read, so it stops nothing. */
function token(policy: Policy): Result {
  const { build, split, fix, review, escalation, overrides } = policy;
  const choices = [build, split, fix, review, escalation, ...overrides.values()];
  const result = tokenCheck(policy);
  const used = choices.some((choice) => choice && choice.agent !== "claude-local");
  return used || result.state !== "problem" ? result : { ...result, state: "warning" };
}

export async function runChecks(
  configDir: string,
  places: Places,
  /** The Router asks nothing about the service that is to run it. */
  { service = true } = {},
): Promise<Result[]> {
  const { result, policy } = policyCheck(configDir);
  const key = policy && keyCheck(policy);
  const of = (what: string) => needs(what, "the Policy");
  const all = await Promise.all([
    nodeAndSystem(places),
    gitCheck(),
    sandboxCheck(places),
    claudeCheck(places),
    orcaCheck(places, policy?.checkout),
    result,
    policy ? checkoutCheck(places, policy) : of("Checkout"),
    key ? key.result : of("App key"),
    policy ? token(policy) : of("Claude token"),
    policy ? githubChecks(places, policy, key?.key) : of("GitHub App and Repo config"),
    policy?.claudeLocal ? localServerCheck(policy.claudeLocal.url) : [],
    service ? serviceChecks(configDir) : [],
  ]);
  return all.flat();
}
