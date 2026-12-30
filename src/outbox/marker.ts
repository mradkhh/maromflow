export type Marker = {
  kind: "pr" | "report" | "comment";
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
 * The marker a body was sent with: the last one in it. The Outbox appends its own after the text,
 * so a marker that a Worker wrote into the text never counts.
 */
export function readMarker(body: string | null | undefined): Marker | undefined {
  const all = body?.matchAll(
    /<!-- maromflow:(pr|report|comment) job=(\S+) stage=(\S+) attempt=(\d+) -->/g,
  );
  const last = [...(all ?? [])].at(-1);
  if (!last) return undefined;
  const [, kind, job, stage, attempt] = last as unknown as [string, string, string, string, string];
  return { kind: kind as Marker["kind"], job, stage, attempt: Number(attempt) };
}
