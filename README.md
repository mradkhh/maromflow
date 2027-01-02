# maromflow

Ticket → merge-ready PR pipeline on Orca. Agents do the work; the human only decides.

**Status:** v1 is built: from a labelled ticket, or a spec with its tickets, to a verified and reviewed PR that is watched until it is merge-ready, with a Gate whenever a decision is yours. One [real Job from label to merge-ready PR](https://github.com/mradkhh/maromflow/issues/29) is still to be run, so expect rough edges. The plan is in the [v1 spec](https://github.com/mradkhh/maromflow/issues/14); the terms are in [GLOSSARY.md](GLOSSARY.md).

You put a label on a GitHub issue. maromflow has Claude build it on a branch, runs your tests, has a second Claude review it, opens a pull request, and fixes what CI or you say about it. You merge.

## What you need

- A Linux computer that stays on while Jobs run.
- [Node](https://nodejs.org) 24 or newer, [pnpm](https://pnpm.io), git 2.41 or newer.
- `bubblewrap` 0.8 or later, `socat` and `ripgrep`, from your package manager.
- [Claude Code](https://claude.com/claude-code) 2.1.78 or newer and a Claude subscription.
- [Orca](https://github.com/stablyai/orca), a desktop app that runs coding agents, each in its own git worktree and terminal, with a phone app. maromflow drives it through its command line: in Orca, **Settings → General → Command line** registers it ([its docs](https://orca.dev/docs/cli/overview)). Run maromflow from a terminal inside Orca, where the command is `orca`. Elsewhere on Linux it is named `orca-ide`: then `export ORCA_CLI_COMMAND=orca-ide` before `maromflow setup`.
- A GitHub repository you may create a GitHub App for, and a local clone of it. It must be **public, or on a paid plan**: maromflow opens a draft pull request, which a private repository of a free plan may refuse. To label and comment from your phone, the GitHub website is enough.

## Install

maromflow runs from its source:

```bash
git clone https://github.com/mradkhh/maromflow.git ~/maromflow
cd ~/maromflow && pnpm install
alias maromflow="node $HOME/maromflow/src/cli.ts"   # also put this in your shell's startup file
```

To update: `git pull && pnpm install` there, then restart the Router.

## Set up

```bash
maromflow setup
```

It asks one question at a time and works over a phone, by paste. It takes you through:

1. The repository, and the [GitHub App](docs/github-app.md) that maromflow writes with: a page with the permissions filled in, the App ID, the private key, the installation. A private App works only on the account that owns it, so for someone else's repository that account creates it.
2. The Claude token: run `claude setup-token` in another terminal and paste the result. It is not shown.
3. Your checkout, your GitHub login, and which model does each Stage.
4. A sample `.maromflow.json`, the facts about your repository: how to install and test it. **Commit it to the base branch**; it counts only from there.
5. A service that runs maromflow from login on, if you want one.

Run setup again at any time; Enter keeps each value.

## Check

```bash
maromflow doctor            # each problem with its fix
maromflow doctor --worker   # also one tiny real Claude run, which proves the token
```

The Router makes the same checks when it starts, and begins no work while one fails. Repair what it names: it takes up the change by itself. Only a Policy that cannot be read or is not valid stops it: repair that, then start it again.

## Your first Job

Do these in this order, after setup. The commands are for your checkout; replace `main` if your base branch has another name.

1. **Put the Repo config on the base branch.** Setup wrote `.maromflow.json` into your checkout. Look at it, then:

   ```bash
   cd ~/path/to/your/checkout
   git switch main && git pull
   git add .maromflow.json
   git commit -m "Add the maromflow Repo config"
   git push
   ```

   If your repository accepts changes only through pull requests, put the file on a branch and merge a pull request with it.

2. **Create the entry label**, the `entryLabel` of that file (`maromflow` unless you chose another): with the `gh label create` command that setup and doctor show, or on the page `https://github.com/OWNER/NAME/labels` → **New label**.
3. **Run `maromflow doctor`.** It should find no problem.
4. **Start the Router**, if the service does not run it: `maromflow run`.
5. Write a small, clear issue in your repository, and put the entry label on it.
6. Follow it in `maromflow status`, in Orca and in the comments on the issue. In turn: Prepare (a branch and an Orca worktree), Build, Verify (your test command), Review, Publish (a draft PR), Watch (CI and comments).
7. When the PR is merge-ready, a notice appears in Orca. Read the change and merge it.

`maromflow stop <issue>` ends the Job's Worker and holds the Job; taking the label off does so after the running Stage.

## The service

If setup installed it:

```bash
systemctl --user restart maromflow     # after you changed the Policy or the key
systemctl --user stop maromflow        # until the next login, or until you start it
systemctl --user disable maromflow     # no longer at login
journalctl --user -u maromflow -e      # its log; -f follows it
```

A Router that waits on a failed check takes a change up by itself. One that is running reads its Policy and key only at start, so restart it. The Repo config counts from the next Stage on, without a restart.

## Gates on your phone

A Gate is where a Job waits for you: it keeps failing, a Worker wants to write a comment, or a decision is yours. It is a terminal in the Job's Orca worktree that shows the case and waits for one line, such as `retry`, `hold`, `stop` or `approve`.

To hear of it: install the Orca app on your phone ([iPhone](https://apps.apple.com/us/app/orca-ide/id6766130217), [Android](https://play.google.com/store/apps/details?id=dev.orca.app)) and [pair it](https://orca.dev/docs/mobile): on the computer, open the pairing flow from Orca's account or status menu, and enter the code in the app with **Pair**. The code gives access to your computer, so share it with no one. Then turn on the **"terminal bell" notification** in Orca's settings. It is off by default, and without it no push arrives. No push arrives while you are in Orca mobile, and each Gate alerts once. [All Gates and answers](docs/reference.md#gates).

## What the sandbox protects

A Worker, and your install and test commands, run in a sandbox on your computer.

**It is meant to keep them from:** reading your home folder and with it your keys and logins; reaching hosts other than Claude's API and those your `.maromflow.json` lists; writing to GitHub. The App key stays outside, and the Claude token is added to requests outside, so the Worker never holds it. What goes to GitHub goes through one path, and a Worker's comments wait for your yes.

**It is not a wall against everything:**

- It is not a virtual machine. It shares your computer's kernel, and system folders can be read.
- A host you allow can be sent whatever the Worker can read, such as your code.
- A port of your machine that you open to tests is open to code a Worker wrote. Use throwaway data.
- What a Worker wrote runs again where you or CI run it, with no sandbox. **Read the change before you merge or run it.**
- Whoever may set a label can start a Job, and the issue's text goes to the Worker.

Do not point it at a repository or a computer where a leak would be grave.

## CI secrets

maromflow pushes its branches into your repository. CI runs for them with whatever your repository gives its branches, and the code on them was written by a Worker that nobody has read yet. So:

- Give deploy keys and other secrets only to protected branches or to [environments](https://docs.github.com/actions/deployment/targeting-different-environments) that need your approval.
- Protect the base branch, so that nothing merges without you.
- Keep the jobs that run on pull requests and branches free of secrets they do not need.

## Commands

| Command                       | What it does                          |
| :---------------------------- | :------------------------------------ |
| `maromflow setup`             | Sets up, or changes what was set      |
| `maromflow doctor [--worker]` | Checks everything, changes nothing    |
| `maromflow run`               | The Router, which runs the Jobs       |
| `maromflow status`            | What each Job is at                   |
| `maromflow stop <issue>`      | Ends a Job's Worker and holds the Job |

Each takes `--config-dir <dir>` in place of `~/.config/maromflow`.

## More

The [reference](docs/reference.md) has the [Policy and the Repo config](docs/reference.md#running-the-router), [limits and claude-local](docs/reference.md#limits-the-ledger-and-claude-local), [specs with tickets](docs/reference.md#specs), [Review](docs/reference.md#review), [Watch](docs/reference.md#watch), [Gates](docs/reference.md#gates), [Hold, stop and status](docs/reference.md#hold-stop-and-status) and [restarts](docs/reference.md#restarts).

## Development

Needs Node 24 or newer and pnpm. Workers, and the tests with the real sandbox, also need `bubblewrap`, `socat` and `ripgrep`.

```bash
pnpm install
pnpm check                  # lint, types, tests, build
node src/cli.ts --help      # run from source
```
