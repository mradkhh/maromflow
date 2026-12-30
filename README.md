# maromflow

Ticket → merge-ready PR pipeline on Orca. Agents do the work; the human only decides.

**Status:** in development, not usable yet. The plan is in the [v1 spec](https://github.com/mradkhh/maromflow/issues/14); the terms are in [GLOSSARY.md](GLOSSARY.md).

## Development

Needs Node 24 or newer and pnpm. Workers, and the tests with the real sandbox, also need `bubblewrap`, `socat` and `ripgrep`.

```bash
pnpm install
pnpm check                  # lint, types, tests, build
node src/cli.ts --help      # run from source
```
