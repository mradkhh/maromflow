# Reference

How maromflow behaves, in full. Start with the [README](../README.md); the terms are in [GLOSSARY.md](../GLOSSARY.md).

## Setup, doctor and the service

**`maromflow setup`** asks one question at a time: the repository, the GitHub App (a creation page with its permissions filled in, then the App ID and private key), the `claude setup-token` token, the checkout, your login and the models. It writes the Policy, offers a sample Repo config (never committed) and installs the service. It writes nothing to GitHub. Run it again at any time: Enter keeps each value, and what it does not ask about stays. A file is replaced only after a yes, and each old one is kept beside it (`.old`, `.old.2`, …); an old copy of a key or a token still holds the secret, so delete it when you need it no more. A new key is tried with the App ID before anything is written. Your login is offered by itself only when you said that the repository's account is your own. The answers of a run that was stopped are kept in `setup.json` of the config folder, without any secret, and are dropped when the Policy was changed meanwhile. After a change to the Policy or the key it offers to restart a service that runs.

**`maromflow doctor`** checks, and changes nothing: Node, Linux, git 2.41 or newer, that a small sandbox really starts (bubblewrap 0.8 or later, socat, ripgrep, user namespaces), Claude Code 2.1.78 or newer, Orca and that it has the checkout, the Policy, that its `owner` is a person's account, the checkout's remote, the App key, App ID, installation and permissions, the token file, the Repo config on the base branch and its labels, the `claude-local` server and the service. Each problem comes with its fix. A `warn` stops nothing: among them are a missing risk or spec label, a token of a form maromflow does not know, the old remote of a renamed repository, and a private repository of a free plan, which GitHub may give no draft pull requests. A `?` could not be checked, which says nothing is wrong. Exit code 0 means no problem and nothing unchecked.

**`maromflow doctor --worker`** also makes one tiny Claude run in the sandbox, with the Build model. Only this proves the token. It uses a little of your subscription, so it never runs by itself.

**The Router runs the same checks** at start, but for the service, and starts no Job and no Stage while one fails or could not be made. It does not end: it says so once, in its log and in `maromflow status`, checks again at each poll and goes on by itself, with the Policy, key and token as they are then. The same holds for a checkout, key or token file that cannot be used at start. Workers that an earlier Router left are watched meanwhile, as far as GitHub and the Repo config can be read, and `maromflow stop` works. Once all have passed, they are not run again until the next start. A closed Orca is waited for as always.

`maromflow run` ends with 2 for a Policy that cannot be read or is invalid, and when another Router runs; any other failure ends it with another code.

**The service** is `~/.config/systemd/user/maromflow.service`. It starts at login, and again 30 seconds after a crash, without a limit; after exit code 2 it stays down. It holds the absolute paths of node and maromflow and a `PATH` with the programs found at setup: run setup again when one of them moves. Its log is `journalctl --user -u maromflow`. Without systemd, run `maromflow run` in a terminal that stays open.

## Running the Router

```bash
maromflow run [--config-dir <dir>]             # from source: node src/cli.ts run
maromflow status [--config-dir <dir>]          # what each Job is at
maromflow stop <issue> [--config-dir <dir>]    # end a Job's Worker, and hold the Job
```

It watches one repository. An open issue with the entry label becomes a Job: Prepare (a branch and an Orca worktree), Build (one Worker in the sandbox), Verify (the repository's own command), [Review](#review) (a second Worker), Publish (a draft PR with `Closes #N`) and [Watch](#watch), with a Stage report on the issue after each. A few Stages run [at once](#limits-the-ledger-and-claude-local), Jobs in the order their issues were labelled. A [spec](#specs) is one Job with one branch and one PR. Child tickets start nothing; an issue with an open `blocked by` waits, and holds up no other.

Whoever may set a label can start a Job. The issue's text goes to the Worker as data, and is only as trustworthy as the people who can write it.

It needs the [GitHub App](github-app.md), Orca with the local checkout added to it, and a `claude setup-token` token in a file only you can read. [`maromflow setup`](../README.md#set-up) sets these up.

**Policy**, `~/.config/maromflow/policy.json` (yours; relative paths start at that folder):

```json
{
  "repository": "owner/name",
  "checkout": "~/code/name",
  "owner": "your-github-login",
  "app": { "id": 123, "installationId": 456, "keyFile": "github-app.pem" },
  "tokenFile": "claude-token",
  "stages": {
    "split": { "model": "<model>", "effort": "<level>" },
    "build": { "model": "<model>", "effort": "<level>" },
    "fix": { "model": "<model>", "effort": "<level>" },
    "review": { "model": "<model>", "effort": "<level>" }
  },
  "escalation": { "model": "<stronger model>", "effort": "<level>", "after": 2 },
  "overrides": {
    "<label>": { "model": "<model>", "effort": "<level>" }
  },
  "limits": {
    "stageMinutes": 60,
    "scriptSeconds": 3600,
    "pollSeconds": 120,
    "attempts": 3,
    "limitRetries": 5,
    "limitWaitMinutes": 30,
    "ciWaitMinutes": 10,
    "stages": 2,
    "verifyStages": 1,
    "claudeLocalStages": 1,
    "fiveHourStopPercent": 80,
    "weeklyMarginPoints": 10,
    "weeklyStopPercent": 90
  }
}
```

`app.keyFile`, `effort`, `stages.split`, `stages.fix`, `stages.review`, `escalation`, `overrides`, `limits` and [`claudeLocal`](#claude-local) may be left out; the values shown for `app.keyFile`, `limits` and `escalation.after` are the defaults. There is no default model: without `stages.split`, `stages.fix` or `stages.review`, that Worker is run as `stages.build`. `scriptSeconds` is the time limit of one run of the install or verify command; left out, it is `stageMinutes`.

**Escalation** moves a failing fix loop to a stronger model before the Gate. With `escalation`, a loop [ends](#review) like this: `after` failures, then one more fix Worker run as `escalation`, then the Gate. With the default, 2, that is two failures, one attempt on the stronger model, and the Gate. `limits.attempts` then no longer counts in the two fix loops. Only the fix Worker changes: Build and Review are never escalated, and neither is a redraft.

**Escalation is off until your Policy names a model for it**, since maromflow picks no model. Without `escalation` nothing is escalated, and a fix loop ends at `limits.attempts`. The author's Policy, which the [spec](https://github.com/mradkhh/maromflow/issues/14) gives as the defaults, has Build and fix on Sonnet and Review on Opus, all at medium effort, and Opus after two failures:

```json
"stages": {
  "build": { "model": "sonnet", "effort": "medium" },
  "review": { "model": "opus", "effort": "medium" }
},
"escalation": { "model": "opus", "effort": "medium", "after": 2 }
```

**Override labels.** A label named under `overrides`, put on a Job's issue, has every Worker of that Job (split, Build, fix and Review) run with its model and effort, in place of the Policy's. Leaving `effort` out means no effort is passed. Escalation does not replace an Override: the loop still ends after the same number of failures, but the last attempt runs on your label's model. The labels are read when each Worker starts, so a change counts from the next Worker on. Two Override labels that disagree stop the Job at a Gate: take one off and answer `retry`. Label names count without regard to case. Whoever may set a label on the issue can set an Override.

## Limits, the Ledger and claude-local

### Stages at once

The Router goes on polling while Stages run, so Gates, answers, new labels and pull requests are seen meanwhile. At most `limits.stages` Stages run at once, of them `limits.verifyStages` Verify and `limits.claudeLocalStages` on claude-local. A free place goes to a Job that is under way before a new one, and among those to the one labelled first. A Job at a Gate, on Hold, in Watch with nothing to do, or waiting, takes none. One Job runs one Stage at a time. A removed label [holds](#hold-stop-and-status) the Job when its running Stage ends.

### Pace stop

Each Worker's status line tells the Router how much of the subscription's two limit windows is used, by all your sessions together. While a Pace stop is on, no new Stage that uses the subscription starts. Running Workers finish, and scripts, claude-local Stages, Gates, answers and Watch go on.

- **5 hours:** from `fiveHourStopPercent` used, until the window resets.
- **Week:** while the use is more than `weeklyMarginPoints` above the Pace line (the share of the week that has passed), until the line catches up; from `weeklyStopPercent`, until the reset.
- **A Worker that hit a limit** has not failed: no failure is counted, and no subscription Stage of any Job starts until the window that reads nearly full (90 % or more) resets, the first of them if both do, or else for `limitWaitMinutes`. Its clone is not archived.
- **Hits that no window explains** are bounded: after `limitRetries` of them in a row for one Job, a Gate opens for it. A Stage that ends otherwise, or an answer at a Gate, starts the count anew. A hit with a window nearly full never counts.

Until a first reading arrives, one subscription Worker runs at a time. A window past its reset counts as 0 %. Of two readings of one window the higher use stays, so that a Worker that is behind cannot lift a stop; otherwise the later window counts. A stop and its end are logged once each. `pace.json` in the config folder keeps the last reading and the stop with its reason and end, over restarts. A Worker writes what is read, so a reading that cannot be true is left out, and none can hold the Router for longer than its window. Delete `pace.json`, with the Router stopped, to drop what it holds.

### Ledger

`ledger.jsonl` in the config folder (only you can read it) gets one line per Stage attempt: Job, Stage, attempt, outcome (`done`, `failed`, `gate`, `limit` or `killed`), duration and end time; of a Worker also agent, model, tokens (input, output, cache read, cache write) and, for Claude, `costEstimateUsd`, the client's estimate, which is not what your subscription costs. The counts come from the Worker's own transcripts and status line. What could not be read is `null`, not 0, and counts that may be too low are marked `partial`. A Stage that a stop of the Router ends is `killed`. Of a Router that was killed, see [Restarts](#restarts): an attempt whose end nobody saw is recorded with no duration. When the file cannot be written, the log says so once and the Jobs go on without entries.

The Exit notice and a repeated-failure Gate show the Job's total. Nothing of it goes to GitHub.

### claude-local

Claude Code with a model that a server on this machine runs, such as LM Studio. The server must speak Anthropic's `/v1/messages`.

```json
"claudeLocal": { "url": "http://127.0.0.1:1234", "contextTokens": 32000 },
"stages": {
  "build": { "model": "<local model>", "agent": "claude-local" },
  "review": { "model": "<model>" }
}
```

A stage, the `escalation` or an Override may name its `agent`: `claude`, the default, or `claude-local`. maromflow never switches to it by itself. The URL is `http://127.0.0.1:<port>` or `http://localhost:<port>`; `contextTokens` may be left out. Such a Worker runs in the same sandbox, with every model name pointing at the Stage's model. It is given no login, may send only messages to that port, and cannot reach Anthropic's API. While the server does not answer, its Stages wait, and nothing is counted. There is no cost, no Pace reading and no usage limit: a rate-limit error of the server is an ordinary failure.

**Repo config**, `.maromflow.json` in the target repo. It counts only once it is on the base branch. It is looked for on the default branch first; if it names another base branch, the file on that branch counts.

```json
{
  "baseBranch": "main",
  "entryLabel": "ready-for-agent",
  "specLabel": "needs-split",
  "allowedHosts": ["registry.npmjs.org"],
  "install": "pnpm install --frozen-lockfile --store-dir \"$HOME/pnpm-store\"",
  "verify": "pnpm test",
  "localPorts": [5432],
  "skills": { "review": ".claude/skills/review" },
  "risk": { "label": "risky", "paths": ["db/migrations/**", "src/auth/*"] }
}
```

Only `baseBranch` and `entryLabel` are required. A change on the base branch counts from the next Stage on, also for a Job that is under way. The Job's branch never counts.

- `allowedHosts` lists the hosts, such as package registries, that a Worker may reach besides its model's API, and that `install` and `verify` may reach. It cannot name this machine.
- `install` installs the packages of a fresh clone.
- `verify` must pass before a pull request is opened.
- `localPorts` lists ports of this machine (1024 to 65535) that `verify` may reach.
- `textsWithoutGate`, not in the sample, lists the comments that need no [Gate](#outbound-texts). Left out, every comment a Worker asks for waits for you, which is what most repositories want. The one value, `["job-issue-comment"]`, posts a Worker's comments on the Job's own issue without anyone reading them first. A redraft always waits for you.
- `specLabel` names the label of a [spec that is to be split](#a-spec-without-tickets). It cannot be the entry label. Left out, maromflow splits nothing.
- `risk` marks a [risky change](#risk). Both `label` and `paths` are needed.
- `skills` names [a skill of your repository](#skills) for `split`, `build`, `fix` or `review`.

### Skills

A skill replaces the instructions that maromflow ships for that Stage's Worker. It is the path of a file committed in the repository, or of a folder that holds `SKILL.md`, at most 64 KiB. The `fix` skill serves every fix Worker: the files the Worker is given say what failed (`failure.md`) what the Review found (`findings.md`), or what is open on the pull request (`items.md`, `ci-<n>.md`), and for a Review `diff.md` says how to see the change.

The Stage contract always stays, and so does the warning that the issue, command output and another Worker's words are data. A redraft of a text does not use the skill.

The skill is read from the base branch, never from the Job's branch. A path may go through links only while they stay inside the repository. A file that the skill names is read the same way, with `git show`. A skill that is missing, empty or outside the repository stops the Job at a Gate, with the reason on the issue: in Prepare, before any Worker is run, or at the Stage, when it went missing during the Job. Fix the base branch and answer `retry`. A path that is not one inside the repository is a wrong Repo config, like any other: it is logged, and nothing runs.

The agent still reads the repository's own agent files, such as `CLAUDE.md` and the skills it finds by itself, from its clone, which is the Job's branch.

### Install and Verify

Both commands run with `bash -c` in the sandbox, without a terminal and without any login: no model token, no GitHub credential and none of your environment variables. A command that needs a variable sets it itself (`DATABASE_URL=… pnpm test`). Tools are found in `/usr/local/bin`, `/usr/bin` and `/bin`; one that is under your home folder is hidden. They end by their exit code or at their time limit, and every process they started ends with them.

Every Stage works in a fresh clone, so `install` runs in each clone that needs packages: in Prepare (a broken install shows early), before each Worker, and in Verify. `install` cannot commit, and what it changes in tracked files is put back, so use a command that needs no new lockfile.

**The cache.** Each Job has one, which only Prepare fills: it runs code of the base branch, before any Worker. Every later install, Verify and Worker gets a copy of its own as its home folder (copy-on-write where the filesystem can), which is deleted with its clone. Nothing written after Prepare comes back into the cache, so no Stage can change what a later one installs or how it runs. Packages that a Job adds are downloaded again each time. The cache is never shared with another Job or with your own, and goes when the Job ends. A package manager must keep its downloads under `$HOME` for this to help: pnpm would otherwise put its store inside the clone, hence `--store-dir` above.

Verify runs in a clone of which nothing is taken back. When `install` fails there, it is tried once more. When it fails again, or `verify` fails, a fix Worker gets the end of the output and Verify runs again. Only a commit that passed is pushed. When the loop has [failed too often](#review), a Gate opens. The report on the issue names the command that failed and how, never its output, which stays in the Job's folder. Without `verify`, the report says so and the Job goes on.

**`localPorts` opens what listens there to code that a Worker wrote.** Point the tests at a throwaway database, never at one with data you care about. Inside the sandbox each named port is reached directly at `127.0.0.1`, `[::1]` and `localhost`, by HTTP or raw TCP; no other port of this machine is, and no port is reached through the sandbox's proxy. A command cannot listen on a named port itself.

**Unix sockets.** `verify` may make and use Unix sockets of its own, which tools such as `tsx` need. Those of your machine are out of its reach: they are in folders the sandbox hides, or are hidden when the command starts. The exception is one that is made, or made again, outside `/home`, `/root`, `/run`, `/tmp`, `/var`, `/mnt`, `/media` and `/srv` while the command runs. **Workers and `install` cannot open any Unix socket**, so such tools fail there. To allow them for `verify`, the sandbox has to drop its system call filter for that command, which also leaves it `io_uring` and `AF_VSOCK` sockets: on a virtual machine, or with the `vsock_loopback` kernel module, a vsock service of this machine or its host would be reachable. `verify` needs bubblewrap 0.8 or later.

## Specs

A labelled issue with sub-issues is a spec. It is one Job, on one branch, with one PR that closes the spec and every ticket it built. Build runs a fresh Worker per ticket, one at a time; each is given the spec, its own ticket with your comments on it, and the number, title and start of each ticket already on the branch. After each ticket maromflow reads GitHub anew: answers at other Gates are taken, a closed spec or a removed label stops the Job there, and an edit of the spec reaches the next Worker. Then Verify, and a Review of the whole diff against the spec and all its tickets.

A ticket comes after the tickets that block it (GitHub's `blocked by`), and otherwise in the order of the sub-issues. A blocker that is built blocks nothing, also when it left the spec. A ticket that is closed when the Job starts is skipped. The report after each ticket names those built and the next one.

A Gate opens, before any Worker is paid for, when maromflow cannot tell what to build:

- tickets block each other in a circle;
- a ticket is blocked by an open issue that is not a ticket of the spec;
- an open sub-issue is in another repository;
- an open ticket has sub-issues of its own;
- an open ticket has a Job of its own that is under way or has its pull request, as it would be built twice;
- no ticket is open.

The tickets are read again before each Build, the Review and Publish. **When one was added, closed or taken out of the spec, a Gate says which**; `retry` goes on with the tickets as they are then. Work that is built stays on the branch; the PR no longer closes a ticket that left the spec. When a Worker left commits for a ticket that then left the spec before it was built, the Gate, the Review and the PR description name it, and the PR does not close it. A built ticket that is closed changes nothing. An edited title or body counts from the next Worker on: a built ticket is not built again, and the Review judges the branch against the new text.

**A failure never repeats a ticket that is built**, also after `retry`, a Hold, a usage limit or a restart. `limits.attempts` counts anew for each ticket; the two [fix loops](#review) count over the whole Job. A note you answer at a Gate of one ticket's Build goes to that ticket's Workers and to the Review, not to the other tickets. Every such Gate names the ticket. A ticket whose Worker commits nothing has failed: if there is nothing left to do for it, close it on GitHub and answer `retry`, twice (the second Gate says that it was closed).

Whether a Job is a spec is decided in Prepare: sub-issues added to a standalone ticket later are not read.

### A spec without tickets

GitHub cannot tell such a spec from a standalone ticket, so you say it: a labelled issue that has the `specLabel` of the Repo config and no sub-issues is split. Without the field or the label, an issue without sub-issues is a standalone ticket.

After Prepare, a split Worker proposes up to 20 tickets with a title, a body and which of them block which. It changes nothing on the branch, and a [Gate](#ticket-split) shows you the plan. Once you approve it, the tickets are created as sub-issues of the spec with their `blocked by` links, without the entry label, and the same Job builds them. What is on GitHub already is not created again, also after a crash or a lost answer. When an issue was sent and no answer came, maromflow looks for it a few more times, as GitHub's list can lag; then a Gate asks you to look. If the issue is there, make it a sub-issue of the spec; then `retry` creates what is still not found. When GitHub refuses, a Gate says so, and `retry` creates what is missing. These two Gates take no note, and `stop` says which tickets were created already.

## Review

After a passing Verify, a fresh Worker reviews the Job's whole diff against the issue and the repository's rules. It shares nothing with the Worker that built it: it has its own clone, sandbox and brief. It ends with its findings; while any is open, a fix Worker gets them, Verify runs, and a new Review starts over. A pull request is opened only for the very commit that passed the last Verify and on which the last Review left nothing open.

A Review changes nothing. If its Worker commits on the Job's branch, the Stage has failed: none of those commits reach the branch (they are kept under `refs/maromflow/<issue>/`), and its verdict does not count. The findings are posted on the Job's issue, made inert as Stage reports are.

**What counts as a failure.** Each of the two fix loops has its own count, over all rounds of the Job:

- Verify loop: a failed Verify, or a fix Worker for it that fails or commits nothing.
- Review loop: a Review with open findings, or a fix Worker for them that fails or commits nothing.

A loop ends at its Gate when its count reaches `limits.attempts`, or with [Escalation](#running-the-router) at `escalation.after` + 1. A count starts anew only when you answer `retry` or end a Hold at a failure Gate, so no loop runs for ever, also when each Review finds something new. A usage limit, a restart and a Stage that could not run at all are not counted here; `limits.attempts` bounds the last of these for each Stage.

To dismiss a finding, answer the Gate with `retry <note>` and say why: the fix Worker may then change nothing, and the next Review reads your note. A comment on the issue reaches every later Worker too.

The report on the issue holds as many findings as GitHub takes in one comment, and says how many are left out; the fix Worker gets all of them. When the branch on GitHub holds commits that maromflow has not checked, no pull request is opened or changed: a Gate says which commit is there.

## Watch

After Publish the Job stays with its PR until it is merged or closed. The Router looks at the PR once each poll; no Worker runs while nothing is open. Jobs in Watch take no [place](#stages-at-once) from others, and are looked at while other Jobs' Stages run.

**A round** reads the PR once, collects everything that is open, and gives all of it to one fix Worker. Its work must pass [Verify](#install-and-verify) before it is pushed; then the answers are sent. What arrives while it runs waits for the next round. **Review is not run again in Watch**: what a round changes is checked by Verify, CI and you.

**Base.** The base branch is merged in when the PR conflicts with it. It is also merged in when GitHub says the branch is behind, which it does where the branch must be up to date, but only once CI of the head has ended, so that a busy base cannot keep CI from ever ending. A merge without conflict is made by maromflow, with no Worker; no hook runs. When nothing else changed, the notice that follows such a merge does not ring again. A conflict goes to the fix Worker, and before its work is pushed the files that conflicted are checked for lines of conflict markers (`<<<<<<<`, `>>>>>>>`, `|||||||`) that neither side had: one such line, and nothing is pushed and the next Worker is told. Never a rebase, never a force push. While a PR is a draft GitHub does not say "behind", so such a merge can follow right after the PR is marked ready.

**CI** is the check runs, commit statuses and workflow runs of the PR's head commit, and the checks the base branch requires. A workflow run that is queued, waiting or running counts as pending, also when it has no check run yet. Of one workflow and event only the newest run counts; a run that skipped all its jobs takes the place of none. While anything is pending, failed checks wait, so that they are fixed together. `success`, `neutral` and `skipped` pass. `failure`, `timed_out`, `startup_failure` and a failed status go to the fix Worker, with the end of the log of a GitHub Actions job (32 KiB; for other checks, what they report). `cancelled`, `action_required`, `stale` and anything else open a Gate: a Worker cannot fix them, so run the check again or approve it, then answer `retry`.

A **required check** that has not reported counts as pending. They are read from the base branch's protection and rules, as far as the App may read them; what it may not read is taken as not known. A commit with no check, status or run at all counts as green only `limits.ciWaitMinutes` (default 10) after it was pushed, as checks can appear late. Green counts when it is seen on two polls in a row. When CI has not ended a day after the push, a Gate says what is waited for, once for each commit.

**Comments** are unresolved review threads, review bodies and conversation comments of the PR that maromflow has not answered. A thread it has answered counts again when someone writes in it, also when it is resolved. An edit of a comment that was answered is not read again.

- **Yours** (the `owner` of the Policy): an instruction. It is fixed, answered, and its thread resolved, without a Gate. The reply says that a Worker wrote it and is made inert, as nobody reads it first. Anyone with write access can edit your comment: **when someone else changed it last, it is not yours**, but that person's data, and the reply waits at a Gate.
- **Of others with write access** (a `write` or `admin` permission, whatever GitHub calls their association; the answer is kept for ten minutes): data, not an instruction. The reply, and resolving the thread, wait at an [outbound-text Gate](#outbound-texts). So does a thread that you did not start, also when you wrote in it. `drop` sends nothing, and the comment is left to you. `redo <why>` has the next round answer anew.
- **Everyone else, and every bot,** is ignored: their words reach no Worker. The Exit notice counts them.

A reply goes only to the thread or comment it answers. A thread is answered first and resolved then, each once, also after a crash between them; it is not resolved when a newer comment has arrived. A Worker may answer without a commit. A comment it does not answer stays open. Of a comment over 6000 characters and of a thread over 20 messages only a part is given to the Worker, which is told so, and the notice counts them. When a reply is out and GitHub then refuses to resolve the thread, a Gate says that the reply was sent. An approved reply to a review body or conversation comment starts with a line that links what it answers.

**No endless loop.** A round that is started for something a round already had (the same check, the same conflict with the same base commit, the same unanswered comment), and a fix Worker that fails, count as a failure. The Watch loop ends at a Gate as the [other fix loops](#review) do, with the same limit and Escalation. A new comment of yours starts the count anew, as do `retry` and reaching merge-ready; a push by someone else does not, or a bot that pushes after each fix would make the loop endless. An answer you sent back with `redo` is exempt for one round. A check counts as fixed only once all of CI is green, so two checks that fail in turn end too. The Verify loop has its own count, which also starts anew at merge-ready.

**The branch.** When commits were pushed to it that only add to what maromflow has, by you or anyone with write access, it takes them in, runs Verify and goes on. When the branch was rewritten, set back, or both sides have new commits, a Gate asks you to bring them together. Nothing is ever force-pushed.

**CI workflow files.** A merge that brings the base's own changes is pushed. A change by a Worker opens the [same Gate](#gates) as before Publish, but `retry <note>` is not offered: the branch is on GitHub already, so taking commits off it would need a force push.

**Draft.** maromflow marks the PR ready once. If you turn it back into a draft, it goes on fixing but leaves it so, and there is no notice until you mark it ready.

**The end.** A merged or closed PR ends the Job, also while a Worker runs, which is then stopped. After a merge maromflow [cleans up](#after-a-merge); a closed PR leaves the worktree and the branch. A Job that an earlier version had finished stays finished; its PR is not watched.

Watch needs the App's read permission for [Checks, Commit statuses and Actions](github-app.md); without them maromflow gets no token and does nothing. An unchanged answer of GitHub costs no rate limit; the calls that are not of that kind are made only for a PR that has review comments, to read the threads, or has a comment of yours that is not answered, to see who edited it.

### Risk

A changed file that matches a pattern of `risk.paths` makes the change risky: the PR gets `risk.label`, at Publish and after each push of Watch, and the Exit notice names the files. In a pattern `*` is any part of one name, `**/` any number of folders, `**` anything; all else is itself, and the whole path from the repository's root must match. A pattern that could never match (one starting with `/` or `./`, ending with `/`, or holding `{}[]!?`) is a wrong Repo config. A label the repository does not have is **not** created: the notice says so. A label that was set is not taken off again.

### Exit notice

When the base is merged in where needed, CI is green for the very commit that passed Verify, no comment is open and nothing waits at a Gate, maromflow marks the PR ready and opens a notice in the Job's worktree: the link, the title, what was done, whether the change is risky, and how many comments were ignored. It rings once, as a [Gate](#gates) does, needs no answer, and closing it does nothing. When a new comment, conflict or CI failure comes, the notice is closed, and a new one follows when the PR is ready again.

## Gates

A Gate is where a Job waits for you: it keeps failing, a Worker wants to write a comment or proposes tickets, or a decision is yours. All of them look and behave alike; only their answers differ.

A Job never gives up by itself. It waits at a Gate when a Stage keeps failing, a Worker says it is blocked, a usage limit is hit again and again with no window to explain it, GitHub refuses one of its writes or keeps failing for some eight hours, or its worktree cannot be used. A change to CI workflow files opens a Gate at once. A waiting Job takes no Stage: the other Jobs go on.

The Gate is a small program without an LLM in a terminal of the Job's Orca worktree. For a Job that cannot go on it shows the Job, the Stage, why it stopped, what was tried and the end of the last error, and waits for one line, typed on the computer or in Orca mobile:

| Answer         | What happens                                                                                                                          |
| :------------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| `retry` (`r`)  | Failures are counted anew and the Stage runs again. After Verify or Fix, Verify runs again, as you may have repaired what it runs on. |
| `retry <note>` | A Worker gets your note: Build again after Build, the Review again when a Review stopped with nothing open, otherwise a fix Worker.   |
| `hold` (`h`)   | The entry label is removed. Put it back and the Job goes on, as after `retry`.                                                        |
| `stop` (`s`)   | After a `yes`: the label is removed and the Job is over.                                                                              |

Your note is kept until a Review has given its verdict, so the Review reads it too. The two Gates about creating tickets offer no note. A fix Worker that has your note may end without a commit once, and the Job goes on to Verify and Review: that is how you dismiss a finding, or say there is nothing left to do. A second empty fix on the same note counts as a failure.

The issue gets a report that the Job waits and why, and then which of the three you answered. Your note is not posted. A typed line holds at most 4094 bytes, which is what a terminal takes; a longer one is refused. Lines pasted together are joined into one note. A Gate stays open while Orca or the Router is down, and its terminal opens again if it is gone, also when you close the tab.

**After a change to CI workflow files** the App cannot push. Either read the files, push the branch yourself from your checkout with `git push --no-verify origin <branch>` and answer `retry`, or answer `retry <note>`. The `--no-verify` matters: the branch holds files that a Worker wrote, and a git hook that runs the repository's checks would run them on your machine, with your login. With `retry <note>`, maromflow then takes the changes to those files off the branch, as one commit, and keeps the commits it had under `refs/maromflow/<issue>/`.

**Phone push.** Pair your phone with Orca, and turn on the "terminal bell" notification in Orca's settings: it is off by default, and an Orca window sends no push for a Gate without it. The Gate rings the bell and also marks its pane as waiting (OSC 7501). No push arrives while you are in Orca mobile. Each Gate alerts once: a terminal that is opened again is silent.

A stopped or finished Job is not run again. Its state is in `jobs/<issue>/` of the config folder. `stop` at a Gate ends the Job for good; the command `maromflow stop` only [holds](#hold-stop-and-status) it.

### Outbound texts

A Worker cannot write to GitHub. It asks, and the Gate shows each text on its own: the issue or pull request it goes to, why, the comment it answers (fetched from GitHub), and the exact text. Characters that a terminal would hide or act on are taken out of a text before you see it, so what you read is what is sent, as written: its mentions and references work.

| Answer          | What happens                                                                                      |
| :-------------- | :------------------------------------------------------------------------------------------------ |
| `approve` (`a`) | The text is sent once all texts have their answer. If the draft changed, it is shown again first. |
| `edit` (`e`)    | The path of the draft file is shown. Edit it in Orca's Files, save, and answer `approve`.         |
| `redo <why>`    | A fresh Worker writes it anew, and a new Gate follows. It does not count as a failure.            |
| `drop` (`d`)    | Nothing is sent, and the Job goes on.                                                             |
| `hold`, `stop`  | As above, for the whole Job. What you have answered is kept over a Hold.                          |

Drafts are in `.maromflow-drafts/` of the Job's worktree. The folder ignores itself, so git does not show it, and the drafts are deleted when the Gate is answered, with the folder unless you put something else in it. After each text one line gives its length and target, and says when that is closed or locked. After a new text appears, typing is ignored for two seconds. A redraft Worker that writes no text has failed.

When GitHub refuses a comment for good, such as on a locked or moved issue, a Gate asks about that text again, with the reason: `approve` tries again, and `drop`, `edit` and `redo` work as above. The other texts are sent and not asked again. Review comments on lines of a diff cannot be answered yet.

A comment that the Repo config allows without a Gate says that a Worker wrote it, and is posted like a Stage report: it notifies nobody and closes nothing.

### Business questions

A Worker that needs a decision ends its Stage with a question, 2 to 6 options and the one it recommends. Type an option's number (`2` or `option 2`), or your own words, which are shown back and sent after a `yes`; `hold` and `stop` work as above. **The question and your answer are posted on the Job's issue**, where anyone who can read it sees them. A fresh Worker goes on with your decision, and every later Worker of the Job gets it too.

### Ticket split

The Gate shows the number of tickets, their titles and the path of the draft file, and then the whole plan as text, which is what the file holds:

```
=== ticket 1 ===
Title: Add the table
Blocked by:

What to build…

=== ticket 2 ===
Title: Use it
Blocked by: 1
…
```

| Answer          | What happens                                                                                                                |
| :-------------- | :-------------------------------------------------------------------------------------------------------------------------- |
| `approve` (`a`) | The tickets are created as shown. If the draft changed, it is shown again first.                                            |
| `edit` (`e`)    | The path of the draft file is shown. Edit it in Orca's Files, save, and approve.                                            |
| `redo <why>`    | A fresh Worker proposes anew, from the draft and your reason, which is not posted. A draft that cannot be used is not sent. |
| `hold`, `stop`  | As above. Your edits are kept over a Hold.                                                                                  |

In the file you may change, add or remove tickets. "Blocked by" names the numbers of the headings. A plan with a circle, an unknown number or an empty part is not taken, and the Gate says why. Titles and bodies are created exactly as shown, so their mentions notify.

## Hold, stop and status

**Hold.** A Job on Hold runs nothing, and goes on where it was once the entry label is put on the issue again. Failure counts stay as they were.

- **Remove the label** on GitHub: the running Stage finishes, then the Job is on Hold. A Gate that is open stays answerable.
- **`maromflow stop <issue>`** does not wait: the Router ends the processes of the Job's Worker or command within about two seconds, also while Orca hangs or is closed or a GitHub limit is waited out, removes the label and holds the Job. Other Jobs run on. A write to GitHub that is under way is finished and no next one of Publish starts; what is left is sent once when the Job goes on. The attempt is `killed` in the Ledger and counts as no failure; the Worker's files are kept as for any interrupted Worker. A Gate that was open is put away and comes back with the Job. The command waits a little and says what happened; while an `orca` call hangs, the Hold can take longer than that. Without a Router the request waits, and the next `maromflow run` carries it out before it starts any Stage. Exit code 0: the Job is on Hold, or will be; 1: there is no open Job to stop; 2: wrong call.
- **`hold` at a Gate**: as [above](#gates).

The label counts only when it is put on anew. After a `stop`, wait until the label is off the issue, which takes until GitHub and Orca answer again if either did not.

**Status.** `maromflow status` reads local files only, so it needs no Router, Orca or GitHub, and changes nothing. It shows whether the Router runs, a [Pace stop](#pace-stop), and for each open Job its Stage, attempt, since when, what it waits for and its PR, as the Router last saw them. It is 40 columns wide for a phone, but for the PR's link, which stays on one line. A wait that GitHub asks of the Router is not shown. A Job that is over is shown only when its clean-up kept something or waits.

**A closed issue** drops the Job: its Worker is ended at the next poll, its Gate and notice are closed, and the worktree and the branch stay. A draft that you have edited stays too. A transferred or deleted issue counts as closed, once GitHub has said so at two polls in a row and still answers for the repository; an outage or a refused request does not. A merge closes the issue too, so the PR is asked first. A dropped Job is over: opening the issue or labelling it again does not start it anew.

### After a merge

The Job's clones and cache are deleted, then its worktree, through Orca, and its local branch. The branch on GitHub is not touched: turn on "Automatically delete head branches" in the repository's settings if you want it gone.

Nothing is removed unless it is certain that nothing is lost. **The worktree and the branch are both kept**, and the log and `maromflow status` say why, when:

- the branch has a commit that is not in the head that was merged;
- the reflog of the branch or of the worktree names a commit that was amended, reset away or made on a detached HEAD, and that is not in the merged head or on a branch, tag, remote ref or `refs/maromflow/` ref; or git keeps no whole reflog to tell by;
- the worktree is not on the branch, or a merge, rebase, cherry-pick or bisect is under way in it;
- it has changed, staged, untracked or ignored files, other than maromflow's own drafts, or files that git is told to overlook, or git warns that it cannot read all of it;
- git no longer knows the worktree, and its folder is still there;
- a stash was made on the branch;
- Orca refuses, or a check cannot be made, at three polls;
- maromflow has no record that it made the worktree, as for a Job from an earlier version.

maromflow does not come back to a worktree it kept: remove it yourself.

**The clean-up waits**, for as long as it takes, while a terminal in the worktree runs something or another process works in it; `status` says what. It looks again once each poll. A terminal with a shell at its prompt is closed with the worktree, as Orca makes one for every worktree.

## Restarts

The Router, Orca or the computer can stop at any moment. After a start every Job goes on where it was, and what was sent is not sent again.

- **`maromflow run` ended by a signal** ends the running Stages; they start again at the next start and count as no failure.
- **A Router that was killed** leaves its Workers running. The next one watches them on, as the same attempt, with the same model and time limit, and they take their places among the [Stages at once](#stages-at-once). A Worker that ended meanwhile with a valid result has it taken. One that left none, or a result that cannot be taken, starts again, which counts as no failure; its commits and files are kept as for any interrupted Worker. Install and Verify commands cannot be taken over: what is left of them is ended, and they run again. A stop request, a removed label and a closed issue of the time in between count as they do while the Router runs.
- **Orca stops** under a running Worker: that is no failure either. The Worker is watched by its processes and files meanwhile, and one that died with Orca starts again once Orca is back. Open Gates get their terminals back.
- **State files** are written beside, flushed and moved into place.
- **Two Routers** cannot run with one config folder, on one checkout, or for one repository on GitHub.

**Lost Job state.** A labelled issue with no state in the config folder is looked up on GitHub before it counts as new: the App's Stage reports on it and the App's pull request. A branch is the Job's only if an unedited Prepare report names it or the App's pull request has it; one that merely looks like it is left alone, and maromflow does not work in a worktree of yours. A merged or closed pull request, and a Job that was stopped or dropped, stay ended. An open pull request is watched, and Verify runs first. Without one the Job goes on from its commits in the checkout: at Verify or Build, or at Prepare when none are left; in doubt it goes back further, never forward. Only reports after the last Prepare count as work done, and an edited one proves no progress. Tickets of a spec are found again; if the Router cannot know whether all were created, or cannot have a worktree, a Gate asks. The log and `maromflow status` say what was rebuilt, and what is lost: the Ledger's entries, failure counts, the Workers' summaries, a Review's findings, a Gate that had no answer, approved texts that were not sent (they need a new Gate) and what you said at a Gate. While GitHub cannot be asked, the issue waits. A state file that cannot be read is never replaced: repair it, or delete it to have the Job rebuilt.
