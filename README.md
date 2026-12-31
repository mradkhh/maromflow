# maromflow

Ticket → merge-ready PR pipeline on Orca. Agents do the work; the human only decides.

**Status:** in development. It takes a single ticket to a verified draft PR, and asks you at a Gate when it cannot go on, needs a business decision or wants to write a comment; review and the rest are not built. The plan is in the [v1 spec](https://github.com/mradkhh/maromflow/issues/14); the terms are in [GLOSSARY.md](GLOSSARY.md).

## Running the Router

```bash
maromflow run [--config-dir <dir>]   # from source: node src/cli.ts run
```

It watches one repository. An open issue with the entry label becomes a Job: Prepare (a branch and an Orca worktree), Build (one Worker in the sandbox), Verify (the repository's own command) and Publish (a draft PR with `Closes #N`), with a Stage report on the issue after each. Jobs run one at a time, in the order their issues were labelled. Child tickets start nothing; specs are skipped; an issue with an open `blocked by` waits.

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
  "stages": {
    "build": { "model": "<model>", "effort": "<level>" },
    "fix": { "model": "<model>", "effort": "<level>" }
  },
  "limits": {
    "stageMinutes": 60,
    "scriptSeconds": 3600,
    "pollSeconds": 120,
    "attempts": 3,
    "limitRetries": 5,
    "limitWaitMinutes": 30
  }
}
```

`app.keyFile`, `effort`, `stages.fix` and `limits` may be left out; the values shown for `app.keyFile` and `limits` are the defaults. There is no default model: without `stages.fix`, the fix Worker is run as `stages.build`. `scriptSeconds` is the time limit of one run of the install or verify command; left out, it is `stageMinutes`.

**Repo config**, `.maromflow.json` in the target repo. It counts only once it is on the base branch. It is looked for on the default branch first; if it names another base branch, the file on that branch counts.

```json
{
  "baseBranch": "main",
  "entryLabel": "ready-for-agent",
  "allowedHosts": ["registry.npmjs.org"],
  "install": "pnpm install --frozen-lockfile --store-dir \"$HOME/pnpm-store\"",
  "verify": "pnpm test",
  "localPorts": [5432]
}
```

Only `baseBranch` and `entryLabel` are required. A change on the base branch counts from the next Stage on, also for a Job that is under way. The Job's branch never counts.

- `allowedHosts` lists the hosts, such as package registries, that a Worker may reach besides its model's API, and that `install` and `verify` may reach. It cannot name this machine.
- `install` installs the packages of a fresh clone.
- `verify` must pass before a pull request is opened.
- `localPorts` lists ports of this machine (1024 to 65535) that `verify` may reach.
- `textsWithoutGate`, not in the sample, lists the comments that need no [Gate](#outbound-texts). Left out, every comment a Worker asks for waits for you, which is what most repositories want. The one value, `["job-issue-comment"]`, posts a Worker's comments on the Job's own issue without anyone reading them first. A redraft always waits for you.

### Install and Verify

Both commands run with `bash -c` in the sandbox, without a terminal and without any login: no model token, no GitHub credential and none of your environment variables. A command that needs a variable sets it itself (`DATABASE_URL=… pnpm test`). Tools are found in `/usr/local/bin`, `/usr/bin` and `/bin`; one that is under your home folder is hidden. They end by their exit code or at their time limit, and every process they started ends with them.

Every Stage works in a fresh clone, so `install` runs in each clone that needs packages: in Prepare (a broken install shows early), before each Worker, and in Verify. `install` cannot commit, and what it changes in tracked files is put back, so use a command that needs no new lockfile.

**The cache.** Each Job has one, which only Prepare fills: it runs code of the base branch, before any Worker. Every later install, Verify and Worker gets a copy of its own as its home folder (copy-on-write where the filesystem can), which is deleted with its clone. Nothing written after Prepare comes back into the cache, so no Stage can change what a later one installs or how it runs. Packages that a Job adds are downloaded again each time. The cache is never shared with another Job or with your own, and goes when the Job ends. A package manager must keep its downloads under `$HOME` for this to help: pnpm would otherwise put its store inside the clone, hence `--store-dir` above.

Verify runs in a clone of which nothing is taken back. When `install` fails there, it is tried once more. When it fails again, or `verify` fails, a fix Worker gets the end of the output and Verify runs again. Only a commit that passed is pushed. After `limits.attempts` failures, of Verify and of fix Workers together, a Gate opens. The report on the issue names the command that failed and how, never its output, which stays in the Job's folder. Without `verify`, the report says so and the Job goes on.

**`localPorts` opens what listens there to code that a Worker wrote.** Point the tests at a throwaway database, never at one with data you care about. Inside the sandbox each named port is reached directly at `127.0.0.1`, `[::1]` and `localhost`, by HTTP or raw TCP; no other port of this machine is, and no port is reached through the sandbox's proxy. A command cannot listen on a named port itself.

**Unix sockets.** `verify` may make and use Unix sockets of its own, which tools such as `tsx` need. Those of your machine are out of its reach: they are in folders the sandbox hides, or are hidden when the command starts. The exception is one that is made, or made again, outside `/home`, `/root`, `/run`, `/tmp`, `/var`, `/mnt`, `/media` and `/srv` while the command runs. **Workers and `install` cannot open any Unix socket**, so such tools fail there. To allow them for `verify`, the sandbox has to drop its system call filter for that command, which also leaves it `io_uring` and `AF_VSOCK` sockets: on a virtual machine, or with the `vsock_loopback` kernel module, a vsock service of this machine or its host would be reachable. `verify` needs bubblewrap 0.8 or later.

## Gates

A Gate is where a Job waits for you: it keeps failing, a Worker wants to write a comment, or a decision is yours. All of them look and behave alike; only their answers differ.

A Job never gives up by itself. It waits at a Gate when a Stage keeps failing, a Worker says it is blocked, a usage limit is hit too often, GitHub refuses one of its writes or keeps failing for some eight hours, or its worktree cannot be used. A change to CI workflow files opens a Gate at once. A waiting Job takes no Stage: the other Jobs go on.

The Gate is a small program without an LLM in a terminal of the Job's Orca worktree. For a Job that cannot go on it shows the Job, the Stage, why it stopped, what was tried and the end of the last error, and waits for one line, typed on the computer or in Orca mobile:

| Answer         | What happens                                                                                                                          |
| :------------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| `retry` (`r`)  | Failures are counted anew and the Stage runs again. After Verify or Fix, Verify runs again, as you may have repaired what it runs on. |
| `retry <note>` | A Worker gets your note: Build again after Build, otherwise a fix Worker. The note is kept until a Worker that had it ends "done".    |
| `hold` (`h`)   | The entry label is removed. Put it back and the Job goes on, as after `retry`.                                                        |
| `stop` (`s`)   | After a `yes`: the label is removed and the Job is over.                                                                              |

The issue gets a report that the Job waits and why, and then which of the three you answered. Your note is not posted. A typed line holds at most 4094 bytes, which is what a terminal takes; a longer one is refused. Lines pasted together are joined into one note. A Gate stays open while Orca or the Router is down, and its terminal opens again if it is gone, also when you close the tab.

**After a change to CI workflow files** the App cannot push. Either read the files, push the branch yourself from your checkout with `git push --no-verify origin <branch>` and answer `retry`, or answer `retry <note>`. The `--no-verify` matters: the branch holds files that a Worker wrote, and a git hook that runs the repository's checks would run them on your machine, with your login. With `retry <note>`, maromflow then takes the changes to those files off the branch, as one commit, and keeps the commits it had under `refs/maromflow/<issue>/`.

**Phone push.** Pair your phone with Orca, and turn on the "terminal bell" notification in Orca's settings: it is off by default, and an Orca window sends no push for a Gate without it. The Gate rings the bell and also marks its pane as waiting (OSC 7501). No push arrives while you are in Orca mobile. Each Gate alerts once: a terminal that is opened again is silent.

A stopped or finished Job is not run again. Its state is in `jobs/<issue>/` of the config folder.

### Outbound texts

A Worker cannot write to GitHub. It asks, and the Gate shows each text on its own: the issue or pull request it goes to, why, the comment it answers (fetched from GitHub), and the exact text. Characters that a terminal would hide or act on are taken out of a text before you see it, so what you read is what is sent, as written: its mentions and references work.

| Answer          | What happens                                                                                      |
| :-------------- | :------------------------------------------------------------------------------------------------ |
| `approve` (`a`) | The text is sent once all texts have their answer. If the draft changed, it is shown again first. |
| `edit` (`e`)    | The path of the draft file is shown. Edit it in Orca's Files, save, and answer `approve`.         |
| `redo <why>`    | A fresh Worker writes it anew, and a new Gate follows. It does not count as a failure.            |
| `drop` (`d`)    | Nothing is sent, and the Job goes on.                                                             |
| `hold`, `stop`  | As above, for the whole Job. What you have answered is kept over a Hold.                          |

Drafts are in `.maromflow-drafts/` of the Job's worktree. The folder ignores itself, so git does not show it, and it is deleted when the Gate is answered. After each text one line gives its length and target, and says when that is closed or locked. After a new text appears, typing is ignored for two seconds. A redraft Worker that writes no text has failed.

When GitHub refuses a comment for good, such as on a locked or moved issue, a Gate asks about that text again, with the reason: `approve` tries again, and `drop`, `edit` and `redo` work as above. The other texts are sent and not asked again. Review comments on lines of a diff cannot be answered yet.

A comment that the Repo config allows without a Gate says that a Worker wrote it, and is posted like a Stage report: it notifies nobody and closes nothing.

### Business questions

A Worker that needs a decision ends its Stage with a question, 2 to 6 options and the one it recommends. Type an option's number (`2` or `option 2`), or your own words, which are shown back and sent after a `yes`; `hold` and `stop` work as above. **The question and your answer are posted on the Job's issue**, where anyone who can read it sees them. A fresh Worker goes on with your decision, and every later Worker of the Job gets it too.

## Development

Needs Node 24 or newer and pnpm. Workers, and the tests with the real sandbox, also need `bubblewrap`, `socat` and `ripgrep`.

```bash
pnpm install
pnpm check                  # lint, types, tests, build
node src/cli.ts --help      # run from source
```
