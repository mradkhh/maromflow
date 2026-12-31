/** The findings of a Review as text: for the issue, the Gate and the fix Worker. */
import type { Finding } from "../worker/stage-result.ts";
import { quoted } from "./decision.ts";

/** Room for what neutralising adds, below GitHub's limit for a comment. */
const MAX_PUBLIC_CHARS = 40_000;

/** Each finding under a number, its words marked as a Worker's. */
export function findingsText(findings: Finding[]): string {
  return findings
    .map(({ problem, file, line }, index) => {
      const place = file && `\`${file.replaceAll("`", "'")}${line ? `:${line}` : ""}\``;
      return `${index + 1}.${place ? ` ${place}` : ""}\n${quoted(problem)}`;
    })
    .join("\n\n");
}

export function publicFindings(findings: Finding[]): string {
  const text = findingsText(findings);
  if (text.length <= MAX_PUBLIC_CHARS) return text;
  return `${text.slice(0, MAX_PUBLIC_CHARS)}\n\n(Cut here. The fix Worker gets all of them.)`;
}
