export type Marker = {
  kind: "pr" | "report" | "comment" | "ticket";
  job: string;
  stage: string;
  attempt: number;
};

/** Safe inside an HTML comment: no spaces, no `>`, no `--`. */
export function isMarkerWord(word: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(word) && !word.includes("--");
}

export function formatMarker({ kind, job, stage, attempt }: Marker): string {
  if (!isMarkerWord(job) || !isMarkerWord(stage)) {
    throw new Error(`job and stage may hold letters, digits, ".", "_" and single "-" only`);
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error("attempt must be a whole number from 1");
  }
  return `<!-- maromflow:${kind} job=${job} stage=${stage} attempt=${attempt} -->`;
}

/**
 * The marker a body was sent with: the first one in it. The Outbox puts its own before the text,
 * so a marker inside the text never counts, and no open code fence in the text can expose it.
 */
export function readMarker(body: string | null | undefined): Marker | undefined {
  const first = body?.match(
    /<!-- maromflow:(pr|report|comment|ticket) job=(\S+) stage=(\S+) attempt=(\d+) -->/,
  );
  if (!first) return undefined;
  const [, kind, job, stage, attempt] = first as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  return { kind: kind as Marker["kind"], job, stage, attempt: Number(attempt) };
}
