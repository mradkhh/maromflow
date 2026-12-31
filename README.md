# maromflow

Ticket → merge-ready PR pipeline on Orca. Agents do the work; the human only decides.

**Status:** in development. It takes a single ticket to a draft PR; checks, review and the rest are not built. The plan is in the [v1 spec](https://github.com/mradkhh/maromflow/issues/14); the terms are in [GLOSSARY.md](GLOSSARY.md).

## Running the Router

```bash
maromflow run [--config-dir <dir>]   # from source: node src/cli.ts run
```

It watches one repository. An open issue with the entry label becomes a Job: Prepare (a branch and an Orca worktree), Build (one Worker in the sandbox) and Publish (a draft PR with `Closes #N`), with a Stage report on the issue after each. Jobs run one at a time, in the order their issues were labelled. Child tickets start nothing; specs are skipped; an issue with an open `blocked by` waits.

Whoever may set a label can start a Job. The issue's text goes to the Worker as data, and is only as trustworthy as the people who can write it.

It needs the [GitHub App](docs/github-app.md), Orca with the local checkout added to it, and a `claude setup-token` token in a file only you can read.

**Policy**, `~/.config/maromflow/policy.json` (yours; relative paths start at that folder):

```json
{
  "repository": "owner/name",
  "checkout": "~/code/name",
  "owner": "your-github-login",
  "app": { "id": 123, "installationId": 456, "keyFile": "github-app.pem" },
  "tokenFile": "claude-token",
  "stages": { "build": { "model": "<model>", "effort": "<level>" } },
  "limits": {
    "stageMinutes": 60,
    "pollSeconds": 120,
    "attempts": 3,
    "limitRetries": 5,
    "limitWaitMinutes": 30
  }
}
```

`app.keyFile`, `effort` and `limits` may be left out; the values shown for them are the defaults. There is no default model.

**Repo config**, `.maromflow.json` in the target repo. It counts only once it is on the base branch. It is looked for on the default branch first; if it names another base branch, the file on that branch counts.

```json
{ "baseBranch": "main", "entryLabel": "ready-for-agent", "allowedHosts": [] }
```

`allowedHosts` (optional) lists what a Worker may reach besides its model's API.

A Job stops, with a report where one can still be sent, when its Stage keeps failing, when GitHub refuses one of its writes, or when its writes keep failing for some eight hours while the rest of GitHub answers. The next Job then runs.

A stopped or finished Job is not run again. Its state is in `jobs/<issue>/` of the config folder.

## Development

Needs Node 24 or newer and pnpm. Workers, and the tests with the real sandbox, also need `bubblewrap`, `socat` and `ripgrep`.

```bash
pnpm install
pnpm check                  # lint, types, tests, build
node src/cli.ts --help      # run from source
```
