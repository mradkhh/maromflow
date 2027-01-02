/** A Repo config that fits what the checkout holds, to start from. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface Manager {
  name: string;
  lock: string[];
  install: string;
  host: string;
}

const NPM = "registry.npmjs.org";

function managers(checkout: string): Manager[] {
  const berry = existsSync(join(checkout, ".yarnrc.yml"));
  return [
    {
      name: "pnpm",
      lock: ["pnpm-lock.yaml"],
      // Its store is otherwise inside the clone, where no cache keeps it.
      install: 'pnpm install --frozen-lockfile --store-dir "$HOME/pnpm-store"',
      host: NPM,
    },
    {
      name: "yarn",
      lock: ["yarn.lock"],
      install: `yarn install ${berry ? "--immutable" : "--frozen-lockfile"}`,
      host: "registry.yarnpkg.com",
    },
    {
      name: "bun",
      lock: ["bun.lock", "bun.lockb"],
      install: "bun install --frozen-lockfile",
      host: NPM,
    },
    { name: "npm", lock: ["package-lock.json"], install: "npm ci", host: NPM },
  ];
}

function scripts(checkout: string): Record<string, string> {
  try {
    const manifest = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
    return manifest.scripts ?? {};
  } catch {
    return {};
  }
}

export function sampleConfig(
  checkout: string,
  baseBranch: string,
  entryLabel: string,
): Record<string, unknown> {
  const found = managers(checkout).find(({ lock }) =>
    lock.some((file) => existsSync(join(checkout, file))),
  );
  const have = scripts(checkout);
  // The script that `npm init` writes always fails.
  const real = (name: string) =>
    have[name] !== undefined && !have[name].includes("no test specified");
  const checks = real("check") ? ["check"] : ["lint", "typecheck", "test"].filter(real);
  const run = `${found?.name ?? "npm"} run`;
  return {
    baseBranch,
    entryLabel,
    ...(found && { allowedHosts: [found.host], install: found.install }),
    ...(checks.length > 0 && { verify: checks.map((name) => `${run} ${name}`).join(" && ") }),
  };
}
