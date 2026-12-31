/** Strict reading of a settings file: every error names the file and the field. */
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

export function fields(source: string, text: string) {
  const fail = (field: string, problem: string): never => {
    throw new SettingsError(`${source}: "${field}" ${problem}`);
  };
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (error) {
    throw new SettingsError(`${source} is not JSON: ${(error as Error).message}`);
  }

  /** An object that holds `names` only: a misspelt field is an error, not a silent default. */
  const object = (value: unknown, path: string, names: string[]) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return fail(path || "(the whole file)", "must be an object");
    }
    for (const name of Object.keys(value)) {
      if (!names.includes(name)) fail(path ? `${path}.${name}` : name, "is not a known field");
    }
    return value as Record<string, unknown>;
  };

  return {
    fail,
    object,
    root: (names: string[]) => object(root, "", names),
    text(value: unknown, path: string): string {
      return typeof value === "string" && value.trim() !== ""
        ? value
        : fail(path, "must be a non-empty string");
    },
    /** A whole number from `min` up, or `fallback` when the field is not there. */
    count(value: unknown, path: string, fallback: number, min = 1): number {
      if (value === undefined) return fallback;
      return Number.isInteger(value) && (value as number) >= min
        ? (value as number)
        : fail(path, `must be a whole number from ${min}`);
    },
  };
}
