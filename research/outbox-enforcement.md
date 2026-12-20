# Outbox enforcement: block outbound writes for any agent

Research for [#5](https://github.com/mradkhh/maromflow/issues/5), part of map [#1](https://github.com/mradkhh/maromflow/issues/1).
Checked on 2026-12-20 against:

- GitHub REST permission data at [`github/docs@0ce6afc`](https://github.com/github/docs/tree/0ce6afc4de2ad288389b1b8f842c1b1f7dbc036f/src/rest/data/fpt-2026-03-10)
  (the data the endpoint pages render; API version 2026-03-10) and the live GraphQL schema (introspection).
- Claude Code docs (code.claude.com), Codex docs (developers.openai.com).
- Anthropic `sandbox-runtime` (`srt`) README at v0.0.84.
- Orca **1.4.309** CLI (`agent-context --json`, bundled `orchestration` skill) and source tag `v1.4.309`.
- Linux: `nft(8)`, `iptables-extensions(8)`, `systemd.resource-control(5)` (systemd 262), kernel Landlock docs, plus one local test.

## Answer

**GitHub permissions cannot separate "open a draft PR" from "comment" or "review".** Creating a PR, creating
or submitting a review, review comments, and editing a PR all need the same permission, **Pull requests:
write**. "Create an issue comment" accepts **Issues: write or Pull requests: write**. So a worker that can
open a PR can also post on it.

The separation must come from **who holds the credential**. The worker holds no outbound credential.
maromflow's `outbox` is deterministic code outside the worker sandbox. It holds the only token. It pushes the
worker's branch and opens the draft PR with no gate, because the target repo allows those. It raises a gate
for every other write.

**On the same Unix user, "the worker never sees the token" is false by default.** Any process can run
`gh auth token`, read `~/.ssh` or use the SSH agent, and call the Orca CLI. So the real boundary is a
**process sandbox around the whole agent process**: hidden credential paths, no network namespace, egress
only through an allowlisting proxy. `srt` (bubblewrap + proxy) does this for any command, so it is
agent-agnostic. Hooks and Orca's `orchestration deny` are useful, but only as advisory layers.

## 1. GitHub: what each write permission allows

Each endpoint has a list of acceptable permission sets. The docs render it as "The fine-grained token must
have at least one of the following permission sets"
([`RestAuth.tsx`](https://github.com/github/docs/blob/0ce6afc4de2ad288389b1b8f842c1b1f7dbc036f/src/rest/components/RestAuth.tsx),
[`ui.yml`](https://github.com/github/docs/blob/0ce6afc4de2ad288389b1b8f842c1b1f7dbc036f/data/ui.yml)).
The same sets apply to fine-grained PATs, GitHub App installation tokens and user tokens: each entry below
has `fineGrainedPat`, `serverToServer` and `userToServerRest` all `true`
([`pulls.json`, `issues.json`, `commits.json`](https://github.com/github/docs/tree/0ce6afc4de2ad288389b1b8f842c1b1f7dbc036f/src/rest/data/fpt-2026-03-10)).

| Action | Endpoint | Acceptable permission sets |
| :- | :- | :- |
| Open PR (draft or not) | `POST /repos/{o}/{r}/pulls` | Pull requests: write |
| Edit PR title, body, state, base | `PATCH /repos/{o}/{r}/pulls/{n}` | Pull requests: write |
| Create review / submit review | `POST …/pulls/{n}/reviews`, `POST …/reviews/{id}/events` | Pull requests: write |
| Review comment / reply | `POST …/pulls/{n}/comments`, `…/comments/{id}/replies` | Pull requests: write |
| Request reviewers | `POST …/pulls/{n}/requested_reviewers` | Pull requests: write |
| Comment on issue or PR conversation | `POST /repos/{o}/{r}/issues/{n}/comments` | Issues: write **or** Pull requests: write |
| Edit issue/PR, labels | `PATCH …/issues/{n}`, `POST …/issues/{n}/labels` | Issues: write **or** Pull requests: write |
| Open issue | `POST /repos/{o}/{r}/issues` | Issues: write |
| Merge PR | `PUT …/pulls/{n}/merge` | **Contents: write** |
| Release, repository dispatch, refs | `POST …/releases`, `POST …/dispatches`, `POST …/git/refs` | Contents: write |
| **Commit comment** | `POST …/commits/{sha}/comments` | **Contents: read** |

More facts that matter:

- **Draft state.** `draft` is a body field of "Create a pull request" only. `PATCH` takes `title`, `body`,
  `state`, `base`, `maintainer_can_modify`, so it cannot change draft state
  ([Pulls REST](https://docs.github.com/en/rest/pulls/pulls)). Ready-for-review is the GraphQL mutation
  `markPullRequestReadyForReview`, and back to draft is `convertPullRequestToDraft` (live schema).
- **GraphQL is one endpoint.** `createPullRequest`, `addComment`, `addPullRequestReview` and
  `markPullRequestReadyForReview` all go to `POST /graphql`. GitHub documents no per-mutation permissions:
  "you should test your app to ensure that it has the required permissions"
  ([Choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)).
  `gh pr create` and `gh pr comment` both use GraphQL mutations
  ([`queries_pr.go`](https://github.com/cli/cli/blob/trunk/api/queries_pr.go), [`queries_comments.go`](https://github.com/cli/cli/blob/trunk/api/queries_comments.go)).
  So an HTTP path filter cannot tell `gh pr create` from `gh pr comment`.
- **Push.** HTTP Git access needs the "Contents" permission. Editing files in `.github/workflows` also needs
  "Workflows" ([Choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app#choosing-permissions-for-git-access)).
  Contents: write is not only push. It also allows merge, releases, `repository_dispatch` and ref deletion.
- **No branch or PR scope in tokens.** A fine-grained PAT selects a resource owner, repositories and
  permissions ([Managing PATs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)).
  It has "the same capabilities … that the owner of the token has, and is further limited by" its permissions
  (same page). So a PAT from a repo admin also gets the admin's ruleset bypass.
- **Commit comments leak through a read-only token.** Disallow them per repository in settings ("It is
  possible to allow or disallow commit comments at a repository level",
  [Managing commit comments](https://github.com/github/docs/blob/0ce6afc4de2ad288389b1b8f842c1b1f7dbc036f/content/organizations/managing-organization-settings/managing-commit-comments-for-your-organization.md)).
- **Branch confinement is server-side, by identity.** Ruleset rules "Restrict creations / updates / deletions"
  apply to everyone except bypass actors. Bypass can go to roles, teams or GitHub Apps
  ([Available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets),
  [Creating rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)).
  Rulesets on **private** repos need GitHub Pro, Team or Enterprise
  ([gated feature note](https://github.com/github/docs/blob/0ce6afc4de2ad288389b1b8f842c1b1f7dbc036f/data/reusables/gated-features/repo-rules.md)).
- **CI runs code the worker pushed.** A push to a branch in the same repo runs that repo's `push` workflows,
  with their secrets and `GITHUB_TOKEN`. Default `GITHUB_TOKEN` permissions can be set to a restricted set
  ([Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)).
  This leak belongs to the target repo's CI config. No PC-side control closes it.

## 2. Options compared

### A. Fine-grained PAT split (one token per role)

- **Blocks:** whatever permission the worker token lacks. With Contents: write only, it blocks PR creation,
  comments, reviews and issues.
- **Leaks:** it cannot block comments if the worker must open the PR itself (§1). With Contents: write it can
  still merge, release, dispatch workflows, push any branch and post commit comments. Actions are attributed
  to the human. If the human is a bypass actor, rulesets do not bind the token.
- **Cost:** low. A few minutes in the UI. No code.

### B. GitHub App with its own identity

- **Blocks:** the same permission model as A. Installation tokens can be **down-scoped per mint**: the
  `repositories`/`repository_ids` and `permissions` body fields. Each token "will expire after 1 hour"
  ([Generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)).
  Writes are attributed to the app, not the human
  ([Authenticating as an installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)).
  That gives a distinct actor, so rulesets can bind workers while the human and the outbox bypass.
- **Leaks:** the same granularity limits as A. The private key is a long-lived secret on the PC. If a worker
  can read it, it can mint any token the app allows.
- **Cost:** medium. Register the app, install it, store the key in `~/.config/maromflow/`, and write JWT →
  token minting (Octokit does it). About half a day. PRs from an app token trigger workflows normally
  ([GITHUB_TOKEN](https://docs.github.com/en/actions/concepts/security/github_token)).

### C. Separate credentials (the worker never sees the outbox token)

- **Environment only (unset `GH_TOKEN` and similar):** blocks almost nothing on the same Unix user. `gh` keeps
  its token "in the system credential store", or else "a plain text file" (`gh auth login --help`, gh
  2.108.0). `gh auth token` prints it for any process of that user. `~/.ssh`, `SSH_AUTH_SOCK`,
  `~/.git-credentials` and browser profiles are readable too. **Cost:** none. **Value:** cosmetic.
- **Separate Unix user for workers:** blocks file, keyring and agent-socket access by normal permissions.
  **Leaks:** whatever is put into that user (agent login, any token). The network stays open unless C is
  combined with F. **Cost:** medium. `useradd`, worktree ACLs, launching agents as that user from Orca, and a
  separate agent login. Orca support for this is not verified.
- **Process sandbox (`srt`/bubblewrap or a container):** hides chosen paths from the whole process tree. With
  `srt`, `credentials.envVars`/`credentials.files` in `mode: "mask"` put a sentinel in the sandbox. The proxy
  "substitute[s] the real value back on egress" to the allowed hosts only (needs TLS termination)
  ([srt README](https://github.com/anthropics/sandbox-runtime#other-configuration)). Reads are "allowed
  everywhere" by default, so every credential path must be in `denyRead`. **Cost:** medium (see F).

### D. Orca's permission layer

- **What it is:** `orchestration deny --dispatch <id> --prompt <approval_id> --reason <text>`: "Deny a
  worker's permission prompt with a reason; the worker carries on". "Orca picks the prompt's own refuse-once
  option, never a standing rule or a stop". Agents may approve "only with orchestration approve, when the
  user allows it" (`orca agent-context --json`, 1.4.309). `worker-show` reports `observation.agentWait` when
  a worker is parked on a prompt, with the evidence (hook, prompt-text or title).
- **Blocks:** only an action **the agent itself paused on**. It enforces nothing. A worker in auto,
  `bypassPermissions` or full-auto mode raises no prompt, so Orca has nothing to deny.
- **Leaks:** everything the agent does without a prompt. **Orca is also an outbound channel.** From a worker
  shell, the Orca CLI has `gmail send`, `docs comment` (both act "as the Google account connected on this
  computer"), `linear comment add` and `jira comment add`. `slack post` runs only "from a bot's chat or one
  of its automation runs" (agent-context). Orca agent shells carry `ORCA_ENVIRONMENT`, `ORCA_PAIRING_CODE`
  and session variables. In source, a non-bot shared-tool session runs tools "as the owner"
  ([`agent-session-caller-env.ts`](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/agent-session/lifecycle/launch/agent-session-caller-env.ts)).
- **Useful for:** the outbox's **human gate**. `orchestration gate-create --task … --question … --options …`
  and `gate-resolve` match "Gates answered in Orca UI". `deny` also gives a clear refusal when a worker does
  ask.
- **Cost:** none to use. It is not a boundary.

### E. Per-agent hooks (Claude Code `PreToolUse`)

- **Blocks:** tool calls whose input matches. A hook can return `permissionDecision: "deny"` with a reason
  ([Hooks](https://code.claude.com/docs/en/hooks)). Managed hooks cannot be disabled from user or project
  settings (`disableAllHooks`, `allowManagedHooksOnly`, same page). Hooks also run inside subagents.
- **Leaks:** anything phrased another way. Claude Code's own docs: "Bash permission patterns that try to
  constrain command arguments are fragile" (variables, `sh -c`, other paths), and "using WebFetch alone
  doesn't prevent network access" ([Permissions](https://code.claude.com/docs/en/permissions)). A hook that
  fails is "non-blocking" unless `onFailure: "block"`. Claude Code's own Bash sandbox "isn't a security
  boundary". It covers Bash, PowerShell and Monitor only. WebFetch, hooks and MCP servers run outside it
  ([Sandboxing](https://code.claude.com/docs/en/sandboxing), [Sandbox reference](https://code.claude.com/docs/en/sandbox-reference)).
  Hooks are per agent: Codex has its own sandbox and approvals, with network off by default
  ([Codex approvals & security](https://developers.openai.com/codex/agent-approvals-security)).
- **Useful for:** catching honest mistakes early with a message like "use `maromflow outbox`". It also covers
  claude-local, which is the same CLI.
- **Cost:** low per agent. It must be redone for each agent adapter.

### F. Network level on Linux (Telegram, Teams, email, arbitrary `curl`)

Outbound text to a person needs **a credential and a network path**. C removes the credentials. F removes
the path to everything else, and it also stops exfiltration to unauthenticated hosts.

| Mechanism | Filters by | Privilege | Notes |
| :- | :- | :- | :- |
| `srt` (bubblewrap + host proxy) | hostname; with TLS termination also method + path | unprivileged (user namespaces) | "The network namespace of the sandboxed process is removed entirely, so all network traffic must go through the proxies". It wraps "the entire process tree" of any command. Unix sockets are blocked by seccomp by default. `allowWrite`/`denyWrite` take host + path rules, for example `…/git-receive-pack`. TLS termination is **experimental**. Hostname checks "can leave room for domain fronting" ([srt README](https://github.com/anthropics/sandbox-runtime), [Sandbox reference](https://code.claude.com/docs/en/sandbox-reference#sandbox-network-proxy)). |
| bubblewrap `--unshare-net` alone | nothing (no network) | unprivileged | All or nothing. The agent's own model API would also be cut. |
| nftables `meta skuid` / `socket cgroupv2` | IP + port, per UID or cgroup | root | `skuid`: "UID associated with originating socket" (`nft(8)`). Good as a floor: the worker UID may reach only the proxy port. |
| systemd `IPAddressAllow=`/`IPAddressDeny=` | IP prefixes only | system manager | "Hostnames" are not supported ([resource-control](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)). **Local test:** `systemd-run --user -p IPAddressDeny=any curl https://api.github.com/zen` still returned **200** (systemd 262, kernel 7.3). It has no effect in the user manager. |
| Landlock ABI ≥ 4 | TCP **port** only | unprivileged | "Connect TCP sockets to the given remote port" ([Landlock](https://docs.kernel.org/userspace-api/landlock.html)). It cannot tell hosts apart. |
| Container (Docker/Podman) or Orca env recipe | whatever its network setup does | daemon / rootless | Orca recipes can be a "local container" (`orca skills get orca-per-workspace-env`). Its guide puts a git token into the runtime for cloning, so that default gives the worker a token. |

IP filtering alone cannot isolate GitHub. In `GET /meta`, every `web` range is also a `git` range (117 of
117), and `api` shares 6 ranges with `web` (checked 2026-12-20). Separating push from API needs a proxy that
sees hostnames, or paths after TLS termination.

### G. Server-side guards (cheap, complement every option)

Disallow commit comments in the repo. Give no **Workflows** permission to any token a worker can use. Set
the default `GITHUB_TOKEN` to restricted. Add a ruleset that restricts updates, creations and deletions on
every branch except the agent prefix. Put only the human and the outbox identity on its bypass list. The
ruleset binds workers only if they use a non-bypass identity (B).

### Summary

| Option | Blocks | Still leaks | Cost |
| :- | :- | :- | :- |
| A. PAT split | permissions the worker token lacks | comments if the worker opens PRs; merge, release and commit comments with Contents | low |
| B. GitHub App | same as A, plus 1 h tokens, per-mint scope, distinct actor for rulesets | same granularity as A; the key file | medium |
| C. Env-only split | nothing real | `gh auth token`, keyring, `~/.ssh`, Orca CLI | none |
| C. Separate user | file, keyring and agent access | network, anything given to that user | medium |
| C+F. `srt` sandbox | credential reads, all non-allowlisted hosts, Unix sockets | allowed hosts; domain fronting; CI on pushed code | medium |
| D. Orca deny | one prompt the agent raised | everything unprompted; Orca's own outbound verbs | none |
| E. Hooks | matching tool calls | rephrased commands; other agents | low per agent |
| F. nftables UID | non-allowlisted IPs | anything at allowed IPs (GitHub IPs are shared) | medium, root |

## 3. Recommended layering

1. **No outbound credential in the worker (identity layer).** The outbox runs outside the sandbox and holds
   the only GitHub token: a GitHub App for v1 if a distinct actor is wanted, otherwise the human's
   fine-grained PAT. The **outbox pushes** the worker's branch after it checks the branch name and that no
   `.github/workflows` change is in the diff. It then opens the **draft PR** with no gate (the target repo
   allows this). Every comment, review, ready-for-review, issue and non-GitHub message goes through an Orca
   gate (`gate-create`). The worker gets read context from the brief, or from a read-only outbox command.
2. **Whole-agent process sandbox (enforcement layer, agent-agnostic).** Start every worker as
   `srt --settings <per-stage file> <agent CLI>`. Orca can run a custom command and then supervise it:
   `terminal create --command "<agent_command>"`, then `orchestration worker-start --task <id> --terminal <handle>`
   (`orchestration` skill, `references/low-level-topology.md`). Settings:
   - `denyRead` on `~/.config/gh`, `~/.ssh`, `~/.git-credentials`, `~/.config/maromflow`, Orca's user-data
     folder and browser profiles. Unix sockets stay blocked, which also cuts the keyring D-Bus and
     `SSH_AUTH_SOCK`.
   - `allowedDomains`: only the agent's model API, and `127.0.0.1:<port>` for claude-local. Add package
     registries per stage if needed. No `github.com`, no `api.github.com`.
   - Do not pass `ORCA_PAIRING_CODE` into the sandbox unless Orca scopes worker callers (see open questions).
3. **GitHub-side guards (§2 G).** Disallow commit comments, give no Workflows permission, restrict the default
   `GITHUB_TOKEN`, add rulesets keyed to a non-bypass worker identity if a worker ever pushes itself.
4. **Advisory layers.** A Claude Code `PreToolUse` hook (managed) denies `gh pr|issue comment`, `gh api …/comments`,
   `curl` to messaging APIs, and similar. It returns "use `maromflow outbox`", so a worker learns the
   sanctioned path in one step. Orca `deny` answers any prompt that still reaches it.
5. **Fallback if a worker must push itself:** mint a **Contents: write-only** installation token for one repo
   (1 h). Inject it through `srt` `mask` so the worker sees only a sentinel. Allow `github.com` writes only on
   `<owner>/<repo>.git/git-receive-pack` (needs TLS termination). Rulesets keep that app identity on the
   agent branch prefix.

Optional hardening floor, if root setup is fine: a dedicated worker UID plus an nftables rule that lets that
UID reach only the proxy. This holds even if the sandbox is misconfigured.

## 4. Open questions (not verified)

- **Pull requests: write on a plain issue.** The docs list "Issues: write **or** Pull requests: write" for
  issue comments. Whether a token with only Pull requests: write can comment on a plain issue, and not only
  on a PR, is not stated. It needs a test token.
- **Commit comments outside the selected repos.** "All fine-grained personal access tokens include read
  access to public repositories"
  ([GraphQL forming calls](https://docs.github.com/en/graphql/guides/forming-calls-with-graphql)), and commit
  comments need only Contents: read. Whether a token can comment on commits in public repos it did not
  select is untested.
- **Orca caller scope.** Can a dispatched worker call `orca gmail send`, `docs comment`, `linear comment add`
  or `jira comment add` as the owner? How does the Orca CLI reach the runtime (Unix socket or TCP)? The answer
  decides whether the sandbox can block Orca's outbound verbs and still let `ask`/`worker_done` through.
- **Orca supervising a wrapped agent.** Does prompt detection, transcripts and `worker_done` still work when
  the terminal command is `srt … claude`? This is untested.
- **`srt` in practice.** TLS termination is experimental. Each agent CLI's own API traffic may need
  `tlsTerminate.excludeDomains`. Go and Node tools must trust the injected CA bundle.
- **systemd as root.** `IPAddressDeny=` under the system manager (`sudo systemd-run --uid=…`) was not tested.
  The user manager showed no effect.
