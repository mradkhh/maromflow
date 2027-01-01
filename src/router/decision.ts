/** A decision of the owner, as the issue and the later Workers read it. */
import type { JobState } from "./state.ts";

export type Decided = NonNullable<JobState["decisions"]>[number];

/** Each line marked, so that no words of a Worker can pass for the owner's or for maromflow's. */
export const quoted = (text: string) =>
  text
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");

export function decisionText({ question, options, answer }: Decided): string {
  const listed = options.map((option, index) => `Option ${index + 1}:\n${quoted(option)}`);
  return [
    `The question:\n${quoted(question)}`,
    ...listed,
    `The answer of the owner:\n${quoted(answer)}`,
  ].join("\n\n");
}
