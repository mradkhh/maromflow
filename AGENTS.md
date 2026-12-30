# AGENTS.md — maromflow

Ticket → merge-ready PR pipeline on Orca. The v1 spec is issue #14; its tickets are the sub-issues.

- Use the terms of `GLOSSARY.md` in code, tests, issues and commits.
- TypeScript on Node 24+. Node runs `src/` directly, so use erasable syntax only and `.ts` in relative imports.
- `pnpm check` is the full gate: Biome, types, tests, build. CI runs the same.
- Test what is visible from outside (writes to GitHub, terminals, files, commits), not internal calls. The two test seams are in the spec.
- A test that needs the real sandbox and cannot run must say that it was skipped.
- This repo is public. Never write tokens, keys, personal paths or details of a private target repo in code, tests, issues or commits.
- No name, path or label of one user's setup in the code: repo facts go in the Repo config, personal choices in the Policy.
- One branch and one PR per ticket into `master`, with `Closes #N`. A human merges.
