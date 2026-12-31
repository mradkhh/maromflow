/** The findings of a Review as text: for the issue, the Gate and the fix Worker. */
import { neutralise } from "../outbox/neutralise.ts";
import type { Finding } from "../worker/stage-result.ts";
import { quoted } from "./decision.ts";

/** Below GitHub's limit for a comment, with room for what stands around the findings. */
const MAX_PUBLIC_CHARS = 55_000;

/** Each finding under a number, its words marked as a Worker's. */
export function findingsText(findings: Finding[]): string {
  return findings
    .map(({ problem, file, line }, index) => {
      const place = file && `\`${file.replaceAll("`", "'")}${line ? `:${line}` : ""}\``;
      return `${index + 1}.${place ? ` ${place}` : ""}\n${quoted(problem)}`;
    })
    .join("\n\n");
}

/**
 * The findings for a report: as many of the first as still fit once the Outbox has made them
 * inert, which adds characters.
 */
export function publicFindings(findings: Finding[], repository: string): string {
  for (let shown = findings.length; ; shown--) {
    const left = findings.length - shown;
    const note = left
      ? `\n\n${left} more findings are left out here. The fix Worker gets all.`
      : "";
    const text = `${findingsText(findings.slice(0, shown))}${note}`;
    if (shown === 0 || neutralise(text, repository).length <= MAX_PUBLIC_CHARS) return text;
  }
}
