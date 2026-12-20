# Spike: Worker isolation inside `srt`

Spike for [#12](https://github.com/mradkhh/maromflow/issues/12), part of map [#1](https://github.com/mradkhh/maromflow/issues/1).
Feeds [#8](https://github.com/mradkhh/maromflow/issues/8) and [#7](https://github.com/mradkhh/maromflow/issues/7).
Background: `research/srt-worker-spike.md` (#11), `research/usage-and-limits.md` and
`research/plain-coordinator-spike.md` (#10), on their branches.

Run on 2026-12-20 on the dev PC (Linux 7.3, x86-64), with no human at the Worker's keyboard:

- Orca **1.4.309** (installed app; CLI over the local runtime).
- `@anthropic-ai/sandbox-runtime` (`srt`) **0.0.84**, local `npm i --prefix <spike>/srt`, bubblewrap 0.13.1,
  socat 1.8.1.3. The same way #11 ran it; `srt` is not on `PATH`.
- Claude Code **2.1.352**, started with no model or effort flag. Docs and CHANGELOG were read on the same day
  (CHANGELOG top entry: 2.1.353).
- 7 throwaway Worker folders, 6 throwaway Orca terminals (`mf12-*`, all closed), 1 throwaway stand-in HTTP server
  on `127.0.0.1` (stopped). 1 trivial prompt reached the real model API (one Worker, the user's login, masked
  and read-only, see step 4). No `/login`, `/logout` or `setup-token` was run. No credential file was read.

Paths below: `~` = home, `<spike>` = the throwaway scratch folder, `<w>` = one Worker folder `<spike>/wN`,
`<srt-tmp>` = a short private `0700` folder under `/tmp` used as `srt`'s own `TMPDIR`, `orca` = the Orca CLI
shim (`$ORCA_CLI_COMMAND`). A Worker folder has:

| Folder | Role inside `srt` |
| :- | :- |
| `<w>/wk` | Worker cwd, a git repo. Writable. |
| `<w>/cfg` | `CLAUDE_CONFIG_DIR`. Writable. |
| `<w>/home` | `HOME`. Writable. |
| `<w>/tmp` | `TMPDIR` and `CLAUDE_CODE_TMPDIR`. Writable. |
| `<w>/ctl` | Per-session Claude settings. Read-only. |
| `<spike>/pace/pace-reading.json` | Stand-in for the Pace reading file. The one writable file outside `<w>`. |

## Verdict

| Step | Result |
| :- | :- |
| 1. Own `CLAUDE_CONFIG_DIR` | **Works.** A fresh per-Worker config dir starts **logged out** (as expected). Three first-run prompts can stop a Worker; each one is pre-answered from inside the throwaway config: onboarding (`hasCompletedOnboarding`), workspace trust (`projects[<cwd>].hasTrustDialogAccepted`) and the bypass-mode warning (`skipDangerousModePermissionPrompt` in `--settings`). After that, no prompt appears, logged out, with a token, or with a full login. |
| 2. Token refresh | **The masked shared login does not survive a refresh, and no safe grant fixes it.** With the token host blocked, the Worker stops when the access token it started with expires. If the token host is allowed, `srt` puts the real refresh token in the request. A refresh token "works once", so the user's other sessions lose their login, and the new tokens come back unmasked inside the sandbox. **Proposed:** a `claude setup-token` token in `CLAUDE_CODE_OAUTH_TOKEN` (one year, no refresh), masked by `srt` `credentials.envVars`. The mask path works: with a **dummy** token, Claude Code accepted the sentinel and the proxy put the dummy value back on egress. A real token is not tested (it needs the user). |
| 3. Env allowlist | **Works.** `env -i` with `PATH`, `TERM`, `LANG`, and `HOME`/`TMPDIR` for `srt` itself. Inside, set `HOME`, `CLAUDE_CONFIG_DIR`, `TMPDIR`, `CLAUDE_CODE_TMPDIR` (and the masked `CLAUDE_CODE_OAUTH_TOKEN`). Claude, `git` and the verify script still run with any one of these removed. `srt` adds its own proxy and CA variables; keep them. No `ORCA_*` or GitHub variable reaches the Worker. |
| 4. Hooks and status line in `srt` | **Works.** `SessionStart`, `Stop`, `StopFailure` and the status-line command run inside `srt` (from `claude --settings <file>`). They wrote `.maromflow/` in the cwd and the one outside file. `StopFailure` **can** be triggered: a prompt while logged out gives `error: "authentication_failed"`. With a real login, the status line got `rate_limits.five_hour` / `seven_day` and wrote them to the Pace file. |
| 5. Verify inside `srt` | **Works.** HTTP clients reach a host listener on `127.0.0.1:<port>` through the `srt` proxy with `allowedDomains: ["127.0.0.1:<port>"]` and `NO_PROXY` cleared. Other loopback ports are blocked. A raw-TCP client (the shape of a database driver) needs a small `socat` forwarder inside the sandbox. `github.com` (HTTPS and SSH), `api.github.com`, `gh`, `~/.ssh`, `~/.config/gh`, `~/.claude*` and `/run/user/<uid>` all stay blocked. |
| 6. Worker in a linked git worktree | **Cannot be made safe; use one `git clone --shared` per Job.** See [Step 6](#step-6--worker-in-a-linked-git-worktree-summary). |

## Surprises that change the Worker design

1. **`srt` reads its own options after the command.** `srt --settings A.json bash x.sh claude --settings B.json`
   makes `srt` load `B.json` and refuse it ("does not hold a valid config — network: Required"). Always put `--`
   before the command: `srt --settings A.json -- …`.
2. **Hidden paths are a writable `tmpfs`.** A write to a denied path (`/tmp/x`, `~/x`, a folder that is not in
   `allowRead`) succeeds inside the sandbox and then disappears. Nothing reaches the host. So "the write worked"
   inside proves nothing. Check the file on the host. A Worker can also write "outputs" that are lost at exit.
3. **`srt`'s placeholder mounts break `git add -A` in the Worker cwd.** For each missing mandatory-deny path
   (`.bashrc`, `.gitconfig`, `.mcp.json`, `.vscode`, `.claude/commands`, …) `srt` mounts `/dev/null` or an empty
   read-only folder for as long as the command runs. Inside, `git status` lists them as untracked, and
   `git add -A` fails: `error: .bash_profile: can only add regular files, symbolic links or git-directories`.
   Fix: before launch, maromflow appends these names (and `/.maromflow/`) to the repo's `info/exclude`. After that
   `git status` is clean and `git add -A` works. The host never sees the placeholders (`srt` removes them).
4. **The first-run onboarding exits inside `srt`.** A fresh config dir runs a connectivity preflight to
   `platform.claude.com` (the OAuth host). It is not on the allowlist, so Claude Code printed
   `Failed to connect to platform.claude.com: ERR_PROXY_TUNNEL` and exited with code 1. `hasCompletedOnboarding`
   skips the preflight together with the theme and login screens.
5. **A one-file write grant fails if its folder is in `allowRead`.** The read-only bind of the folder covers the
   writable bind of the file (`Read-only file system`). List the file itself in `allowRead` and `allowWrite`, and
   do not list its folder. The file must exist before launch. Write it in place (`>`); a temp file plus rename
   fails.
6. **A logged-out prompt is a reliable `StopFailure` trigger** (`error: "authentication_failed"`,
   `last_assistant_message: "Not logged in · Please run /login"`). This is useful for tests of the failure path.
7. **A full login copies account data into the Worker's config.** With the borrowed login, `<w>/cfg/.claude.json`
   got `oauthAccount` (name, email, organization, rate-limit tier), and `<w>/cfg/skills/` got synced skills. The
   Worker can read both. The binary says env-var and setup-token sessions "default to `user:inference` only"
   (source-only, below), so with the proposed token the profile is probably not fetched.
8. **The default model may differ with an env token.** The stand-in run with `CLAUDE_CODE_OAUTH_TOKEN` showed
   `Sonnet 5.5 · Claude subscription`. The full login showed `Opus 5.5 · Claude Max`. This was not checked with a
   real setup-token. If the model matters, maromflow must set it, or the user must check this in the test below.
9. **`srt`'s `TMPDIR` must stay visible and short.** With `/tmp` denied, `<srt-tmp>` must be in `allowRead`. It
   holds the proxy bridge sockets and, with `tlsTerminate`, the CA bundle that `SSL_CERT_FILE` /
   `NODE_EXTRA_CA_CERTS` point at. Without it: `curl: (56) Proxy CONNECT aborted`. A long path breaks the Unix
   socket (#11). The scratch path here was too long, so `<srt-tmp>` was a separate short folder.

## Step 1 — own `CLAUDE_CONFIG_DIR` and first-run prompts

Each try started from a new, empty `<w>/cfg`, inside `srt`, with the env from step 3. A Worker in an Orca terminal:

```sh
orca terminal create --worktree path:<existing workspace> --title mf12-s1a \
  --command "exec bash <spike>/bin/launch.sh w1 <spike>/conf/w1-base.json claude"
```

The workspace is only a parent for the tab. `launch.sh` changes to `<w>/wk` and runs
`env -i … srt --settings … -- bash inner.sh` (§ Config). For quick checks the same command ran under `script -q -e -c …`
with a 12–20 s timeout and no input, and the screen was read from the pty log.

| Pre-answered in `<w>/cfg` | What appeared | Evidence |
| :- | :- | :- |
| nothing | onboarding preflight, then **exit 1** | `Welcome to Claude Code v2.1.352` / `Unable to connect to Anthropic services` / `Failed to connect to platform.claude.com: ERR_PROXY_TUNNEL`. Claude had already written `<w>/cfg/.claude.json` with `firstStartTime`, `migrationVersion`, `userID` and `machineID` only. |
| `.claude.json`: `"hasCompletedOnboarding": true` | **trust dialog** (no theme, no login screen) | `Accessing workspace: <w>/wk` … `❯ No, exit` / `Yes, I trust this folder`. "No, exit" is preselected, as in #10. |
| + `"projects": {"<w>/wk": {"hasTrustDialogAccepted": true}}` | **prompt, logged out** | Banner `Opus 5.5 · API Usage Billing`, a non-blocking notice `Auto mode is now Claude Code's default permission mode`, footer `⏵⏵ auto mode on  Not logged in · run /login`. |
| trust on the parent `<spike>` only | trust dialog again | Parent trust does not cover a repo root. Docs: "Trusting a parent folder doesn't count for allow rules or additional directories"; the key is per "repository root, or the folder itself outside a repository". |
| onboarding + trust, `--dangerously-skip-permissions` | **bypass warning** | `WARNING: Claude Code running in Bypass Permissions mode` … `❯ No, exit` / `Yes, I accept`. |
| + `--settings <w>/ctl/session-settings.json` with `"skipDangerousModePermissionPrompt": true` | **prompt** | Footer `⏵⏵ bypass permissions on`. The docs list this key for "User, local, or managed" files; the `--settings` layer works too on 2.1.352. |
| onboarding only, `--permission-mode bypassPermissions` + skip key | trust dialog | Bypass mode does **not** skip trust. |
| onboarding + trust, `CLAUDE_CODE_OAUTH_TOKEN` (dummy, masked) | **prompt** | Banner `Sonnet 5.5 · Claude subscription`. No "custom API key" approval (that one is only for `ANTHROPIC_API_KEY`). |
| onboarding + trust, borrowed full login (step 4) | **prompt** | Banner `Opus 5.5 · Claude Max`, a non-blocking model notice, no dialog. |

How each prompt is pre-answered (all inside the throwaway config dir or the per-session file; nothing in `~`):

| Prompt | Supported way | Source |
| :- | :- | :- |
| Onboarding (theme, login method, preflight) | `"hasCompletedOnboarding": true` in `$CLAUDE_CONFIG_DIR/.claude.json` | **Not documented** (the key is in the binary; it worked). The docs only say that a new config dir "walks you through login and setup". |
| Workspace trust | `"projects": {"<cwd>": {"hasTrustDialogAccepted": true}}` in `$CLAUDE_CONFIG_DIR/.claude.json`, with the exact repo root | Documented: "set `projects["<path>"].hasTrustDialogAccepted` to `true` in `~/.claude.json`, where `<path>` is the repository root" (https://code.claude.com/docs/en/permissions). With `CLAUDE_CONFIG_DIR` the file is `$CLAUDE_CONFIG_DIR/.claude.json` (seen). |
| Bypass-permissions warning | `"skipDangerousModePermissionPrompt": true`, here in the `--settings` file | Documented key (https://code.claude.com/docs/en/permission-modes#skip-all-checks-with-bypasspermissions-mode); the `--settings` layer is observed. |
| Login | Not a prompt once onboarding is done: the footer says `Not logged in`, and each prompt fails. Credential: step 2. | — |
| Theme | No prompt after `hasCompletedOnboarding`. A `theme` setting exists if wanted. | settings reference |

Hooks and the status line also need trust in interactive mode: "Until you accept the workspace trust dialog, the
status line stays blank" (https://code.claude.com/docs/en/statusline#workspace-trust-required). The trust key above
covers it. In `claude -p` there is no trust dialog, but a Worker is interactive.

Permission mode: a Worker has no human, so any prompt stops it. The spike used `--permission-mode bypassPermissions`
(the sandbox is the boundary) plus the skip key. Picking the mode is a #8 decision; this spike only shows that the
bypass warning can be pre-answered.

Transcripts and session state stayed in `<w>/cfg/projects/…`. Nothing appeared under `~/.claude/projects/`.

## Step 2 — token refresh

Answered from docs, the CHANGELOG, the `srt` source and the Claude Code binary. No live refresh was done. The
mask mechanism was tested with a **dummy** token only.

### How the subscription login is stored and refreshed

- Linux stores the login in `~/.claude/.credentials.json` (mode `0600`). "If you've set the `CLAUDE_CONFIG_DIR`
  environment variable, Claude Code keeps the `.credentials.json` file under that directory instead"
  (https://code.claude.com/docs/en/authentication#credential-management). So a fresh per-Worker config dir is
  logged out (seen in step 1).
- Claude Code refreshes the login itself. Refresh tokens are single-use: "A refresh token works once, because the
  exchange replaces it" (`CLAUDE_CODE_OAUTH_REFRESH_TOKEN`, https://code.claude.com/docs/en/env-vars). "Using
  Claude Code doesn't extend the login"; a stored login has an end date (`claude auth status --text` →
  `Sign-in ends: …`).
- Sessions that share one credentials file coordinate refresh with a lock, and a bad refresh hurts the others:
  2.1.248 "another Claude Code process held the token refresh lock"; 2.1.319 "Fixed a request that kept failing with
  a 401 refreshing your login on every retry and causing 401s in your other sessions"; 2.1.348 "Changed signing out
  in a container that mounts `.credentials.json` to also sign out the host".
- The refresh endpoint is `https://platform.claude.com/v1/oauth/token`. **Source-only**: this is the only
  `…/v1/oauth/token` string in the 2.1.352 binary. It is the same host as the onboarding preflight.

### What `srt`'s mask does on a refresh

`srt` source (0.0.84, `dist/sandbox/credential-mask-files.js`, `body-substitution.js`, README):

- A masked file is a fake copy with sentinels (`fake_value_<uuid>`), `--ro-bind`-mounted over the real path. The
  real file is never visible, and the fake is **read-only**. Seen in `/proc/self/mountinfo` inside:
  `mount root=/<srt-tmp>/srt-credmask-<id>/0.fake opts=ro,…` on `~/.claude/.credentials.json`.
- On egress to the entry's `injectHosts` (default: `network.allowedDomains`), the proxy swaps sentinel → real in
  request **headers and bodies**. Responses are passed through **unchanged**.
- "The credential masks were built when the command was wrapped": a later host-side refresh does not reach a
  running sandbox (README, `--control-fd`).

So, for #11's setup (shared or symlinked masked login):

| Token host `platform.claude.com` | What happens at access-token expiry | Effect on the user's real login |
| :- | :- | :- |
| **not** in `allowedDomains` (as in #11 and here) | The refresh call is refused by the proxy (`403 … blocked-by-allowlist`, seen with `curl`). Requests then fail with an auth error. The Worker stops mid-Stage; `StopFailure` fires (the error type at expiry is probably `authentication_failed`, not seen). | **None.** The real file cannot be written (read-only fake; a rename over a mount point fails), and no refresh leaves the sandbox. |
| in `allowedDomains` | The proxy puts the **real** refresh token into the request body. The server rotates it. The new access and refresh tokens come back **in clear** inside the sandbox. Claude cannot save them (read-only), so its next refresh sends the old, now spent token. | **Breaks it.** The host file keeps the spent refresh token, so the user's other sessions fail at their next refresh. The Worker also held real tokens. |

How long a masked login lasts is not documented. It is the access token's remaining life at launch, and that life
is not documented either. **No grant makes the masked shared login survive a refresh safely.** The smallest grant
that "fixes" it (allowing the token host) is the one that breaks the user's login.

### `claude setup-token` / `CLAUDE_CODE_OAUTH_TOKEN`

Official facts (https://code.claude.com/docs/en/authentication, `env-vars`, CHANGELOG):

- `claude setup-token` makes "a one-year OAuth token". "It does not save the token anywhere; copy it and set it as
  the `CLAUDE_CODE_OAUTH_TOKEN` environment variable." "This token authenticates with your Claude subscription and
  requires a Pro, Max, Ultra, Team, or Enterprise plan."
- No refresh: "To replace an expired token, generate a new one and restart." "Unless you run `/login`, Claude Code
  uses the token you set for the whole session." It ranks above the stored `/login` credentials (precedence 5 vs 7).
- Limits: "It can't establish Remote Control sessions or fetch claude.ai connectors. MCP servers you configure
  locally still work." `--bare` does not read it. 2.1.323: "`/usage` … keeps the session and weekly bars and says
  why the rest are missing" for setup tokens. 2.1.332: the prefix can be `oat01-` or `oat02-`; "mask the whole
  value". 2.1.225 fixed a transient 401 that replaced the env token with a stored login's token.
- A `claude -p` run inside a hook or Bash command "doesn't inherit `CLAUDE_CODE_OAUTH_TOKEN`".
- Scope, **source-only** (binary string): "env-var and setup-token sessions default to `user:inference` only".
- Interactive mode: not limited by the docs ("Alternative to `/login` for SDK and automated environments"). Seen
  with a dummy token: the interactive TUI started with no prompt.
- Subscription limits: the token "authenticates with your Claude subscription", so use counts against the same
  plan (inference from that sentence).
- Status line `rate_limits`: **not documented** for this credential. The statusline page says only "appears only for
  claude.ai Pro, Max, and Ultra subscribers … only after the first API response". It comes from the
  `anthropic-ratelimit-unified-*` response headers. 2.1.323 (session and weekly bars kept for setup tokens) suggests
  the headers arrive, but this is **untested**: the user test below checks it.

### Dummy-token test of the mask path (no real credential)

A stand-in server on `127.0.0.1:<port>` logged each request and only a **class** of its auth header (dummy /
sentinel / other), never the value. The dummy token started `sk-ant-oat01-MF12DUMMY-` and lived in a `0600` file
outside every grant. `srt` settings (`<w>` = `w5`):

```json
{
  "network": { "allowedDomains": ["mf12.localhost:<port>", "127.0.0.1:<port>"] },
  "credentials": {
    "envVars": [{ "name": "CLAUDE_CODE_OAUTH_TOKEN", "mode": "mask", "injectHosts": ["mf12.localhost"] }],
    "allowPlaintextInject": true
  }
}
```

(`injectHosts` refuses IP literals and `host:port`; a `.localhost` name works. `allowPlaintextInject` is only for
this plain-HTTP stand-in; the real recipe uses `tlsTerminate`.) Inside: `ANTHROPIC_BASE_URL=http://mf12.localhost:<port>`.

```text
inside: CLAUDE_CODE_OAUTH_TOKEN class            sentinel len=83     (same length as the dummy)
claude -p "say ok"                               Failed to authenticate. API Error: 401 mf12 stand-in server: not a real API
stand-in log, POST /v1/messages?beta=true        authorization: DUMMY-REAL-VALUE(len=83), anthropic-beta: …oauth-2025-04-20…
interactive TUI (Orca terminal mf12-s2tok)       banner "Sonnet 5.5 · Claude subscription", no prompt
"write ok to a.txt" (stand-in answers "ok")      reply shown; SessionStart + Stop hooks fired (step 4)
grep for the dummy and the sentinel in <w>/      no file holds either
```

So Claude Code takes a sentinel-shaped token without a local format check, sends it as a Bearer token with the
OAuth beta, and `srt` restores the real value only on the way out.

### Smallest safe design

1. The user runs `claude setup-token` once, outside any sandbox, and stores the token in a `0600` file that no
   Worker grant covers.
2. The launcher reads it into `CLAUDE_CODE_OAUTH_TOKEN` **for `srt` only**. `srt` masks it
   (`credentials.envVars`, `mode: "mask"`, `injectHosts: ["api.anthropic.com"]`, with `network.tlsTerminate: {}`).
   The Worker sees only a sentinel.
3. The Worker config dir has **no** `.credentials.json`. `platform.claude.com` stays off the allowlist, so no
   OAuth flow or refresh can run inside.
4. The user's own `~/.claude` login is never mounted, so it can never be rotated or signed out by a Worker.
5. Rotation is manual: a new `setup-token` once a year, or after a leak.

Open: whether `rate_limits` reaches the status line with this token, and which default model it picks. Both are in
the user test.

## Step 3 — env allowlist

The Orca terminal environment holds `ORCA_*` handles, pane keys, the hook token and any shell-exported secret. The
launcher drops it all:

```sh
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=~ TERM="${TERM:-xterm-256color}" LANG=C.UTF-8 TMPDIR=<srt-tmp> \
  [CLAUDE_CODE_OAUTH_TOKEN="$(cat <token-file>)"] \
  <spike>/srt/node_modules/.bin/srt --settings <w>/srt.json -- \
  /usr/bin/env -u NO_PROXY -u no_proxy HOME=<w>/home CLAUDE_CONFIG_DIR=<w>/cfg TMPDIR=<w>/tmp CLAUDE_CODE_TMPDIR=<w>/tmp \
  /usr/bin/claude …
```

- The outer `HOME` is only for `srt` (`~` in its settings; the settings here use absolute paths anyway). The inner
  `env` (without `-i`) keeps what `srt` adds.
- `srt` adds: `HTTP(S)_PROXY`, `ALL_PROXY`, `NO_PROXY`, `GIT_SSH_COMMAND`, `GIT_CONFIG_PARAMETERS`,
  `CLOUDSDK_PROXY_*`, `DOCKER_*_PROXY`, `GRPC_PROXY`, `RSYNC_PROXY`, `JAVA_TOOL_OPTIONS`, `SANDBOX_RUNTIME=1`,
  `CLAUDE_CODE_HOST_*_PROXY_PORT`, and with `tlsTerminate` `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`,
  `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO` and similar. The proxy URLs carry a per-sandbox proxy password; it opens
  only this sandbox's proxy.
- Env seen inside the live Worker (names): the list above plus `HOME PATH TERM LANG TMPDIR CLAUDE_CONFIG_DIR
  CLAUDE_CODE_TMPDIR PWD SHLVL`. No `ORCA_*`, `GH_*`, `GITHUB_*` or `ANTHROPIC_*` name.
- `NO_PROXY` is cleared only so that the verify command reaches the host loopback through the proxy (step 5).

Drop-one probe inside `srt` (`<spike>/bin/envprobe.sh`; each row = one variable removed with `env -u`):

| Removed | `claude --version` | `claude -p 'say ok'` (logged out) | `git status` | `git commit --allow-empty` | `bash verify.sh` |
| :- | :- | :- | :- | :- | :- |
| nothing | `2.1.352` | `Not logged in · Please run /login` (exit 1) | ok | ok | `verify-ok` |
| `HOME` | ok | same | ok | ok | ok |
| `PATH` | ok | same | ok | ok | ok |
| `TERM` | ok | same | ok | ok | ok |
| `LANG` | ok | same | ok | ok | ok |
| `TMPDIR` / `CLAUDE_CODE_TMPDIR` / both | ok | same | ok | ok | ok |
| `CLAUDE_CONFIG_DIR` | ok | same (uses `$HOME/.claude`, the throwaway home) | ok | ok | ok |

Notes:

- The interactive TUI also starts without `TERM`, `LANG` or both. Keep them for rendering (Orca sets
  `TERM=xterm-256color`).
- With `HOME` and `CLAUDE_CONFIG_DIR` both unset, Claude falls back to the passwd home. Inside, that is the
  denied, writable `tmpfs`: it wrote `~/.claude` and `~/.claude.json` there, and nothing reached the host. So the
  real `~` is safe even when the env is wrong, but state is lost. Set both.
- Without `TMPDIR`, Claude uses `/tmp/claude-<uid>`, which is the sandbox's `tmpfs` (no more `EROFS` as in #11,
  because `/tmp` is now denied and so a `tmpfs`).
- `git` needs no env: the identity comes from the repo's own config, written by maromflow outside (`.git/config`
  is write-protected inside). `git config --global` finds no file, because `HOME` is the throwaway home.
- Model token: only `CLAUDE_CODE_OAUTH_TOKEN`, masked (step 2). The docs' `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`
  would also strip it from Bash and hook subprocesses. On Linux it runs Bash in its own PID namespace, and `srt`
  blocks nested user namespaces by default, so it may not work inside `srt`. **Not tested.**

## Step 4 — hooks and status line inside `srt`

`<w>/ctl/session-settings.json` (read-only inside), passed with `claude --settings`:

```json
{
  "skipDangerousModePermissionPrompt": true,
  "hooks": {
    "SessionStart": [{"hooks": [{"type": "command", "command": "bash <spike>/bin/hook.sh SessionStart"}]}],
    "Stop":         [{"hooks": [{"type": "command", "command": "bash <spike>/bin/hook.sh Stop"}]}],
    "StopFailure":  [{"hooks": [{"type": "command", "command": "bash <spike>/bin/hook.sh StopFailure"}]}]
  },
  "statusLine": {"type": "command", "command": "bash <spike>/bin/statusline.sh", "refreshInterval": 10}
}
```

`hook.sh` appends the hook JSON to `<cwd>/.maromflow/<Event>.jsonl` and writes `{"writer":"hook",…}` to the Pace
file. `statusline.sh` saves its stdin to `<cwd>/.maromflow/statusline-last.json` and, when `rate_limits` is present,
writes it to the Pace file. Both log each write to `.maromflow/`. Results were checked **on the host**.

| Run | Hook / status line | Result |
| :- | :- | :- |
| Logged out (`w1`, Orca terminal `mf12-s4a`), one prompt | `SessionStart` | ran inside: `HOME=<w>/home`, `SANDBOX_RUNTIME=1`; wrote `.maromflow/SessionStart.jsonl` |
| | `StopFailure` | **fired**: `"error": "authentication_failed"`, `"last_assistant_message": "Not logged in · Please run /login"`; wrote `.maromflow/StopFailure.jsonl` |
| | status line | ran at start and every 10 s; footer `mf12 sl … rl=none` |
| | Pace file | **failed** at first: `Read-only file system`, because `<spike>/pace` was in `allowRead` (Surprise 5). Fixed by granting only the file. |
| Dummy token + stand-in (`w5`, `mf12-s2tok`) | `SessionStart`, `Stop` | fired; wrote `.maromflow/` and the Pace file (host: `{"writer":"hook","event":"Stop"}`) |
| Borrowed login (`w6`, `mf12-s4live`), prompt "write ok to a.txt" | Claude | ran `echo ok > a.txt`; host `a.txt` = `ok`; the turn took ~10 s |
| | `Stop` | fired; `.maromflow/` and Pace file written |
| | status line | stdin had `rate_limits`: `{"five_hour": {"used_percentage": <n>, "resets_at": <epoch>}, "seven_day": {…}}` and `cost.total_cost_usd`; it wrote them to the Pace file on the host |
| Final recipe, dummy token + stand-in (`w7`, `mf12-recipe`) | `SessionStart`, `Stop`, status line | fired, wrote `.maromflow/` and the Pace file |

The borrowed login is the user's own login used the way #11 did it: masked and read-only. The difference is that
`<w>/cfg/.credentials.json` was a **symlink** to `~/.claude/.credentials.json`. Inside, that path is `srt`'s
read-only fake (mount shown in step 2), `platform.claude.com` was blocked (no refresh could leave), and
`api.anthropic.com` was the only inject host. After the run the symlink was unchanged, the fake had been removed,
and no file in `<w>` held a token. This is a test path only, not the Worker design (step 2).

`StopFailure` from a real `rate_limit` or `server_error` was not triggered; only `authentication_failed` was.

## Step 5 — verify inside `srt`

Host listener (outside `srt`): a throwaway `python3 -I` HTTP server on `127.0.0.1:<port>`, stopped afterwards.
`allowedDomains: ["api.anthropic.com", "127.0.0.1:<port>", "localhost:<port>"]`. Probe = `<spike>/bin/netprobe.sh`
inside `srt`, with `NO_PROXY` cleared:

```text
curl http://127.0.0.1:<port>/                                   exit=0   hello-from-host
curl http://localhost:<port>/                                   exit=0   hello-from-host
curl http://127.0.0.1:<port+1>/ (port not allowed)              403 body "Connection blocked by network allowlist"
curl --noproxy '*' http://127.0.0.1:<port>/ (direct)            exit=7   Could not connect to server   (own empty loopback)
env NO_PROXY=127.0.0.1 curl http://127.0.0.1:<port>/            exit=7   Could not connect to server
python3 urllib http://127.0.0.1:<port>/                         exit=0   hello-from-host
python3 raw TCP connect 127.0.0.1:<port> (direct)               exit=1   ConnectionRefusedError
raw TCP via in-sandbox socat -> proxy CONNECT 127.0.0.1:<port>  exit=0   hello-from-host
raw TCP via socat -> CONNECT 127.0.0.1:<port+1> (not allowed)   b''      (closed)
curl -sI https://api.github.com                                 exit=7   X-Proxy-Error: blocked-by-allowlist
curl -sI https://github.com                                     exit=7   X-Proxy-Error: blocked-by-allowlist
curl -sI https://platform.claude.com                            exit=7   X-Proxy-Error: blocked-by-allowlist
curl -sI https://api.anthropic.com                              exit=0   HTTP/2 404 (reachable)
git ls-remote https://github.com/mradkhh/maromflow              exit=128 CONNECT tunnel failed, response 403
git ls-remote git@github.com:mradkhh/maromflow.git              exit=128 socat … CONNECT github.com:22: host is not on the allow list
ssh -T git@github.com (srt's GIT_SSH_COMMAND)                   exit=255 same
ssh -T git@github.com (plain)                                   exit=255 Could not resolve hostname github.com
gh auth status                                                  exit=1   You are not logged into any GitHub hosts
ls ~/.ssh ; ls ~/.config/gh ; ls /run/user/<uid>                No such file or directory
test -e ~/.claude/.credentials.json ; test -e ~/.claude.json     absent
ls /tmp                                                         only the granted path chain (1 of 67 entries in /tmp/claude-<uid>)
python3 socket(AF_UNIX)                                         PermissionError: [Errno 1] Operation not permitted (seccomp on)
```

- **The setting.** `network.allowedDomains` with the exact `host:port` the client dials: `127.0.0.1:<port>` for
  the IP and `localhost:<port>` for the name. Each covers only its own spelling (tested: with only the IP entry,
  `http://localhost:<port>` is blocked, and the other way round). Do not list other loopback ports.
- **`NO_PROXY` must be cleared** for the verify command: `srt` sets it to `localhost,127.0.0.1,…`, so clients dial
  the sandbox's own empty loopback (same as #11).
- **Raw TCP clients** (`psql`, database drivers) do not use HTTP proxies. Run an in-sandbox forwarder:
  `socat TCP-LISTEN:<port>,bind=127.0.0.1,fork PROXY:localhost:127.0.0.1:<port>,proxyport=3128,proxyauth=<user:pass from $HTTP_PROXY>`.
  The client then dials `127.0.0.1:<port>` as usual. The proxy still allows only listed ports.
- `network.allowLocalBinding` / `allowLocalPorts` do not help on Linux (ignored / macOS only, README).
- No real database or service was touched.

## Step 6 — Worker in a linked git worktree (summary)

Run after steps 1–5, as a shell inside `srt` (`env -i`, `~` and `/tmp` denied, no network, no login), git 2.56.1,
on throwaway repos: a main repo, two linked worktrees (two Jobs) and clones. Every result was checked on the host
with harmless `touch` marker payloads.

**Verdict:** a linked worktree cannot be made safe. Use one `git clone --shared` per Job.

- **Linked worktree.** A commit there writes into the main repo's shared `.git`. Granting it whole lets the Worker
  plant code in the shared `config` and `hooks` (run later by host git), change the other Job's worktree state and
  move other branches; all were planted. The smallest working grants (own `worktrees/<name>`, `objects`, own branch
  ref and its reflog, the branch in its own folder `refs/heads/mf/<job>/…`) block planting, but the Worker can
  still delete shared objects: `main` and the other Job became `fatal: bad object`.
- **Default local clone** (`git clone main x`) hard-links object files, so the Worker corrupted the main repo's
  object (`inflate: data stream error`). Use `--shared` or `--no-hardlinks`.
- **Fetching from a poisoned clone is safe.** `git -C <main> fetch <clone>` fired no marker with `core.fsmonitor`,
  `core.hooksPath`, a filter, `gpg.program`, `uploadpack.packObjectsHook` and hooks planted in the clone.
- **Host git on a Worker-touched folder.** Plain `status`, `add`, `commit`, `diff`, `log -p` and `fetch origin`
  fired the planted fsmonitor, filter, textconv, gpg, `ext::` remote and hook markers. This call stopped all of them:
  pin `GIT_DIR`, `GIT_COMMON_DIR` and `GIT_WORK_TREE`, set `GIT_CONFIG_NOSYSTEM=1`, and pass
  `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c diff.external= -c commit.gpgsign=false -c protocol.allow=never -c protocol.ext.allow=never -c protocol.file.allow=always -c protocol.https.allow=always -c core.pager=cat --attr-source=<trusted tree>`,
  with `--no-verify` on commit and `--no-ext-diff --no-textconv` on diff and log. `protocol.allow=never` alone loses
  to a planted `protocol.ext.allow=always`; without `--attr-source` a planted filter still runs (driver names cannot
  be reset with `-c`). Flags cannot save a poisoned config in general (`url.*.insteadOf` rewrites even an explicit
  push URL), so the grants must keep the config unwritable.
- **One more gap in `srt`'s default git protection** was found in this step. It is being reported to the
  maintainers privately; the details will be added here after a fix. The hardened host call above already blocks it.

**Recommended setup:**

- On the host, per Job: `git clone --shared <main> <job>`; `git -C <job> checkout -b mf/<job>/work <base>`; append
  `srt`'s placeholder names to `<job>/.git/info/exclude`; set the git identity in `<job>`'s config (read-only
  inside `srt`).
- `srt` settings, added to the recipe above with `<job>` as the cwd: `allowRead` `<main>/.git/objects` and
  `<job>`; `allowWrite` `<job>`; `denyWrite` `<job>/.git/objects/info/alternates` (pre-created, so `srt` can bind
  it read-only).
- After the Stage: `git -C <main> fetch <job> mf/<job>/work:refs/heads/<import-ref>`, review and push from
  `<main>`, then delete `<job>`. Any other host git command in `<job>` uses the hardened call with
  `GIT_DIR=GIT_COMMON_DIR=<job>/.git`.
- Caveat: no `git gc --prune=now` on the main repo while a Job runs, or use `--reference … --dissociate` instead of
  `--shared`.

## Config that works

The recipe is committed next to this file, in `research/worker-isolation-spike/`, with no machine paths:

| File | Role |
| :- | :- |
| `prepare-worker.py` | Outside `srt`: makes `<w>/{wk,cfg,home,tmp,ctl}`, a throwaway git repo with the `info/exclude` lines, the first-run answers, the session settings, the Pace file and `<w>/srt.json`. |
| `worker-launch.sh` | Outside `srt`: the `env -i` + `srt` + `claude` launch below. |
| `hook.sh`, `statusline.sh` | Inside `srt`: write `.maromflow/` and the Pace file. |
| `srt-exclude.txt` | The `info/exclude` lines. |
| `user-token-test.sh` | The user test below, in one command. |

These committed copies were run once end to end (`user-token-test.sh` with the dummy token and the stand-in
server, Orca terminal `mf12-committed`): hooks, status line, Pace file and a clean `git status` all worked.

### `srt` settings (recipe; generated per Worker by `prepare-worker.py`)

```json
{
  "network": {
    "allowedDomains": ["api.anthropic.com", "127.0.0.1:<verify-port>"],
    "deniedDomains": [],
    "tlsTerminate": {}
  },
  "filesystem": {
    "denyRead": ["~", "/run", "/tmp", "/var/tmp"],
    "allowRead": [
      "<base>/srt/node_modules/@anthropic-ai/sandbox-runtime/vendor",
      "<srt-tmp>",
      "<w>/wk", "<w>/cfg", "<w>/home", "<w>/tmp", "<w>/ctl",
      "<hook-scripts-dir>",
      "<pace-file>"
    ],
    "allowWrite": ["<w>/wk", "<w>/cfg", "<w>/home", "<w>/tmp", "<pace-file>"],
    "denyWrite": []
  },
  "credentials": {
    "envVars": [
      { "name": "CLAUDE_CODE_OAUTH_TOKEN", "mode": "mask", "injectHosts": ["api.anthropic.com"] }
    ]
  }
}
```

Why each part:

- `vendor` in `allowRead`: the `srt` install sits under a denied path (`/tmp` here, `~` for most installs), and with seccomp on `srt` runs its `apply-seccomp` binary from there inside the sandbox.
  Without it: `…/vendor/seccomp/x64/apply-seccomp: No such file or directory`.
- No `allowAllUnixSockets`: the Worker has no Orca access (the safe default from #11), and seccomp stays on.
- Grant each Worker subfolder, not `<w>` itself: an `allowRead` on a parent re-binds it read-only over its writable
  children. `bwrap` then failed with `Can't create file <w>/wk/.gitconfig: Read-only file system`.
- `"denyRead": ["~", …]` uses absolute paths in the real file; `srt` expands `~` from its own `HOME`.
- `api.anthropic.com` is enough for a turn (#11). `platform.claude.com` must stay off (step 2).

### Before launch (outside the sandbox)

```text
<w>/cfg/.claude.json        {"hasCompletedOnboarding": true, "projects": {"<w>/wk": {"hasTrustDialogAccepted": true}}}
<w>/ctl/session-settings.json   (step 4)
<repo>/.git/info/exclude    += /.bashrc /.bash_profile /.zshrc /.zprofile /.profile /.gitconfig /.gitmodules
                               /.ripgreprc /.mcp.json /.vscode /.idea /.claude/commands /.claude/agents /.maromflow/
<pace-file>                 exists (empty is fine)
<token-file>                0600, outside every grant
<srt-tmp>                   0700, short path
```

### Launch (`worker-launch.sh <base> <worker> <srt-tmp> <token-file>`, as an Orca terminal `--command`)

```sh
cd <w>/wk && exec /usr/bin/env -i \
  PATH=/usr/bin:/bin HOME="$HOME" TERM="${TERM:-xterm-256color}" LANG=C.UTF-8 TMPDIR=<srt-tmp> \
  CLAUDE_CODE_OAUTH_TOKEN="$(cat <token-file>)" \
  srt --settings <w>/srt.json -- \
  /usr/bin/env -u NO_PROXY -u no_proxy \
    HOME=<w>/home CLAUDE_CONFIG_DIR=<w>/cfg TMPDIR=<w>/tmp CLAUDE_CODE_TMPDIR=<w>/tmp \
  /usr/bin/claude --permission-mode bypassPermissions --settings <w>/ctl/session-settings.json
```

Checked end to end in Orca terminal `mf12-recipe`, with the dummy token and the stand-in server
(`ANTHROPIC_BASE_URL` added after `CLAUDE_CODE_TMPDIR`, inject host `mf12.localhost`). The inside token was a
sentinel, the prompt reached the stand-in, the hooks and the status line wrote `.maromflow/` and the Pace file,
`git status` was clean, and the step 5 probe gave the same results. **Not run with a real token** (user step below).

## What the user must do

One live test of the proposed token path. Steps (the agent did not do any of them):

1. In a normal terminal, **outside** any sandbox: `claude setup-token`. Approve in the browser. The token prints in
   the terminal.
2. Save it without shell history:
   `install -d -m 700 ~/.config/maromflow && read -rs T && printf %s "$T" > ~/.config/maromflow/claude-oauth-token && unset T && chmod 600 ~/.config/maromflow/claude-oauth-token`
   (paste the token at the silent prompt, then Enter). Then clear the terminal scrollback that shows the token.
3. From an Orca terminal, in a checkout of this branch:
   `stat -c %y ~/.claude/.credentials.json` (note the time), then
   `bash research/worker-isolation-spike/user-token-test.sh ~/.config/maromflow/claude-oauth-token`.
   It makes `/tmp/mf-token-test-XXXX` (Worker) and `/tmp/mfs-XXXX` (`srt` tmp), installs `srt` 0.0.84 there with
   `npm`, and opens a tab `mf-token-test` in the active Orca workspace.
4. Check: (a) the banner shows a subscription and **which model**; (b) type `write ok to a.txt` and Enter, then
   `<base>/w1/wk/a.txt` holds `ok`; (c) `<base>/w1/wk/.maromflow/Stop.jsonl` exists; (d)
   `<base>/w1/wk/.maromflow/statusline-last.json` has a `rate_limits` key, or not; (e)
   `stat -c %y ~/.claude/.credentials.json` shows the same time as before; (f) close the tab and delete the two
   `/tmp` folders.
5. If the token must be revoked later: run `claude setup-token` again for a new one; this spike did not find a
   documented revoke path for a single setup-token.

## Leftovers

- **Files:** everything is under `<spike>` (Worker folders `w1`–`w3`, `w5`–`w7` and `cbase/w1`, scripts in
  `bin/`, configs in `conf/`, pty and listener logs in `logs/`, the docs copy in `docs-dl/`, two local `srt`
  installs, the dummy token in `secrets/`, the doc worktree `doc-wt/`). `<w6>/cfg` holds the account metadata from the borrowed login (`oauthAccount`, synced skills); the
  `.credentials.json` symlink there was removed after the run.
- **Outside `<spike>`:** the empty `0700` folder `<srt-tmp>` (`/tmp/mf12-XXXX`). It was left in place because the
  spike's rules allowed deletes only inside `<spike>`.
- **Trust entries:** only in each `<w>/cfg/.claude.json`. Nothing was written to `~/.claude.json`, because the Worker
  cannot see `~`.
- **Transcripts:** only in `<w>/cfg/projects/…`. None under `~/.claude/projects/`.
- **Terminals:** `mf12-s1a`, `mf12-s4a`, `mf12-s2tok`, `mf12-s4live`, `mf12-recipe` and `mf12-committed` were all closed
  (`ptyKilled: true`). No Orca Run, task or worker record was created. Orca's temporary `/tmp/orca-launch-*.sh` for a
  long command was already gone.
- **Usage:** 1 trivial real prompt (one turn with one tool call, ~$0.12 estimated by the status line).

## Open items

1. The user test above: `rate_limits` and the default model with a real setup-token.
2. ~~A Worker in a real git worktree~~: done in Step 6.
3. Permission mode for #8: `bypassPermissions` inside `srt` was used here; `auto` or `dontAsk` + allow rules are the
   alternatives. A prompt in any mode stops a Worker.
4. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` inside `srt` (PID namespace inside `srt`'s sandbox).
5. `StopFailure` for `rate_limit` / `server_error`: not triggerable on purpose. A stand-in server returning `429`
   or `529` (with `ANTHROPIC_BASE_URL`) could test the hook path.
6. `hasCompletedOnboarding` is undocumented; a future version may add another first-run screen. A launch check
   should look for the prompt (`❯`) and fail fast on a dialog.
