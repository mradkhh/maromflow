# Spike: `srt`-wrapped worker under Orca

Spike for [#11](https://github.com/mradkhh/maromflow/issues/11), part of map [#1](https://github.com/mradkhh/maromflow/issues/1).
Feeds [#8](https://github.com/mradkhh/maromflow/issues/8). Background: `research/outbox-enforcement.md` (#5) and
`research/orca-state-and-routing.md` (#6), on their branches.

Run on 2026-12-20 on the dev PC (Linux 7.3, x86-64):

- Orca **1.4.309** (installed app; CLI over the local runtime).
- `@anthropic-ai/sandbox-runtime` (`srt`) **0.0.84**, local `npm i --prefix`, bubblewrap 0.13.1, socat 1.8.1.3.
- Claude Code **2.1.352**, model Haiku, the user's own subscription login.
- One throwaway Run, 4 throwaway tasks, 4 sandboxed worker terminals and 1 unsandboxed control terminal, all
  with cwd in a throwaway scratch folder. All are closed. No real outbound sends. GitHub checks were read-only.

Paths below: `~` = home, `<spike>` = the throwaway scratch folder, `<srt-tmp>` = a private `0700` folder under
`/tmp` used as `srt`'s `TMPDIR`. `orca` = the Orca CLI shim.

## Verdict

| Step | Result |
| :- | :- |
| 1. Claude Code in `srt` as an Orca worker | **Partly works.** Launch, brief delivery, `ask`, mail wake-up, `worker_done` and prompt detection work. Orca never learns the agent session: no transcript through Orca, liveness `unverifiable`, no approval id (so `orchestration deny` cannot answer a prompt), and a second `worker-start --terminal` on the same terminal is refused. |
| 2. Transport; split `ask`/`worker_done` from outbound verbs | **Transport: one Unix socket plus one token. Split: does not work.** Every verb uses the same socket, token and permission tier. `srt` can only allow all of it or none of it. "All" also includes `terminal.create`, which runs any command outside the sandbox. |
| 3. Credentials hidden, no GitHub, model API works | **Works.** `gh`, `git ls-remote` (HTTPS and SSH) and `curl api.github.com` fail. The credential reads fail. Claude Code reaches `api.anthropic.com`. `git push` was not run (safety rule); it uses the same blocked path. |
| 4. claude-local endpoint reachable inside | **Works, with one fix: clear `NO_PROXY`.** Tested with a stand-in server, because LM Studio was not running. |

## Surprises that change the outbox design

1. **The Orca socket is a full sandbox escape.** `orchestration.ask`, `orchestration.send` (`worker_done`),
   `google.gmail.send`, `google.docs.comment`, `linear.issueAddComment`, `jira.addIssueComment`,
   `terminal.create`, `terminal.send` and `agent.launch` all have the same RPC permission, `workspace`. It is the
   most common permission in the app bundle (908 `permission: workspace` declarations, plus a helper form). A worker that can call `ask` can also call `terminal create --command "<anything>"`.
   That command runs in a new Orca terminal outside `srt`. So a worker must never get the raw socket and token.
   Options: (a) the worker has no Orca access, and maromflow (outside the sandbox) reads its result from a file;
   (b) a small **RPC filter** outside the sandbox. It holds the real token and exposes its own socket. It passes only
   `orchestration.ask`, `orchestration.check`, `orchestration.send --type worker_done|heartbeat` for the worker's
   own Dispatch, and `status.get`. The CLI reads `$ORCA_USER_DATA_PATH/orca-runtime.json`, so the sandbox can get a
   private metadata file that points at the filter socket. The filter is not built or tested (open item).
2. **On Linux, `srt` cannot allow one Unix socket.** `allowUnixSockets` (a path list) is ignored on Linux.
   `allowAllUnixSockets: true` turns the seccomp filter off completely ("Skipping seccomp filter -
   allowAllUnixSockets is enabled"). After that, file visibility is the only control. With `denyRead` on home
   credential paths only, **38 of the 105** listening Unix sockets on this PC stayed reachable. Examples: the system
   D-Bus, systemd varlink services, `tailscaled`, the ibus D-Bus, the Chrome and Orca singleton sockets in `/tmp`, and
   an office-suite daemon. Only `denyRead` on `~`, `/run`, `/tmp` and `/var/tmp`, with explicit `allowRead`
   exceptions, cut this to the Orca socket alone (§3 config).
3. **A plain-process coordinator gets its workers' questions answered by Orca.** Twice, about 6 s and 30 s after a
   worker's `ask`, Orca sent the worker "Your coordinator stopped without answering your question and has no worker running
   for it. Decide it yourself…". The coordinator was a bash shell in an Orca terminal. In the second run it was
   waiting in `check --wait` and got the question at once. Both workers carried on without the answer. The first one
   sent `worker_done --outcome failed`, and the late `reply` was then refused with `dispatch_inactive`. This is not
   caused by `srt`, but it affects #6's design, where a plain process is the Run coordinator.
4. **`srt` credential masking works for the Claude login.** With `tlsTerminate` and a structured mask on
   `~/.claude/.credentials.json`, the sandbox sees sentinel values (same length, no `sk-ant-` prefix). The proxy
   puts the real token back on egress, and `claude -p` still answered. Token refresh under the mask was not tested.

## Step 1 — Claude Code in `srt`, supervised by Orca

Setup:

- A coordinator terminal: `orca terminal create --worktree active --title mf-r5-coord --command "exec bash <spike>/coord.sh"`.
  It runs a plain interactive bash, and every orchestration command below was typed into it. The worktree context is
  an existing one; the scripts `cd` to the throwaway folder.
- `run-create` from that shell answered `{"ok":true,"result":{"runId":"run_8a90a8ab81f3",…}}`. This confirms #6's
  open point that a plain process in an Orca terminal can coordinate.
- A worker terminal: `orca terminal create --worktree active --title mf-r5-workerN --command "exec bash <spike>/worker2.sh <config> <mode> <hooks>"`.
  The launcher runs `srt --settings <config> bash inner.sh`, and `inner.sh` runs
  `claude --model haiku --permission-mode <mode> --allowedTools 'Bash(orca-ide orchestration:*)' …`.
- Each task: `orca orchestration task-create --spec-file …`, then `orca orchestration worker-start --task <id> --terminal <handle>`.

| Check | Result | Evidence |
| :- | :- | :- |
| Claude starts in `srt` | works | Banner shows `Claude Code v2.1.352 · Haiku`; `terminal show` gives `title: "Claude Code"`, `agentIdentity: "claude"`. The first start in a new folder showed the trust dialog with "No, exit" preselected; one keypress answered it, and the answer persisted to `~/.claude.json` through the sandbox. |
| `worker-start --terminal` | works on a fresh terminal | `{"dispatchId":"ctx_2df8abcde5e1",…,"state":"ready","mode":"terminal","modeDetail":"…--terminal reuses a running terminal agent…"}`. The brief was typed in and the turn started. |
| Reuse of the same terminal for a 2nd task | **refused** | After Claude renamed the tab (title "Orca worker spike task test"): `agent_unconfigured: Terminal term_11b4… is not running a recognized agent.` In source, the fallback checks the PTY foreground process with `retryForegroundWrappers:false`. That process is probably `srt`'s wrapper, not `claude` (inferred). |
| `ask` from inside | works | Worker ran `orca-ide orchestration ask --from term_… --question "ping?"` → `Question msg_8cfc5910d735 sent.`. The coordinator's `check --wait` got `{"type":"question","from":"ctx_55f1c541881f","body":"ping?"}`. |
| Orca wakes the worker with mail | works | Orca typed `You have 1 orchestration message. Run orca-ide orchestration check --terminal term_…` into the sandboxed TUI. The worker ran `check` inside `srt` and read the message. |
| `worker_done` from inside | works | Coordinator mail: `{"type":"worker_done","from":"term_11b4…","body":"OK, date=Sun 20 Dec 15:50:05 +05 2026","payload":{"outcome":"succeeded"}}`; task → `completed`. |
| Prompt detection | works | `--permission-mode default`, task "`touch probe.txt`" → Claude's Bash approval menu. Coordinator got `escalation` "Worker is waiting on a prompt", `stopReason: "needs-input"`. `worker-show`: `"waitingOnHuman": "interactive prompt (via hook)"`; `terminal show`: `agentWait: {"source":"hook"}`. Orca's hook script was unreadable in the sandbox at that time, so the signal came another way, most likely through the PTY. The exact channel was not verified. |
| Answer the prompt via Orca | **does not work** | The escalation payload has no approval id (`{"taskId","dispatchId","handle","stopReason":"needs-input"}`), and its body says "A message does not answer it: a person must, where the worker runs". `orchestration deny` needs `--prompt <approval_id>`. `worker-stop` refused: `stop_unknown: The worker terminal is external; no terminal was closed.` |
| Transcripts | **not through Orca** | Claude writes its JSONL on the host (`~/.claude/projects/<slug>/…jsonl`), because `~/.claude` is writable. But `agent list` shows the worker with `orcaSessionId: null`; `worker-read` gives `source: "terminal"`, `fallbackReason: "session_not_reported"`; `worker-show` gives `liveness: unverifiable, reason: missing_status`. |
| Control: same command without `srt` | session reported | Same `terminal create --command`, plain `claude`: `agent list` shows `orcaSessionId: "86d9e19e-…"` within 20 s. So `srt` is what breaks session reporting. |
| Hook bridge attempt | did not fix it | Orca's Claude hooks POST to `http://127.0.0.1:$ORCA_AGENT_HOOK_PORT/hook/claude` with `--noproxy 127.0.0.1`. Inside `srt`, that is the sandbox's own loopback. I added `allowRead` for `~/.orca/agent-hooks` and the endpoint files, `127.0.0.1:<hook port>` to `allowedDomains`, and an in-sandbox `socat TCP-LISTEN:<port>,bind=127.0.0.1 → PROXY:<srt proxy>:127.0.0.1:<port>`. A harmless `GET /` through it returned Orca's `404`, the same as outside. Still `session_not_reported`. Hypothesis, not verified: the hook reports the agent PID from inside `srt`'s nested PID namespace, and Orca cannot match it to the pane. |

## Step 2 — how the Orca CLI reaches the runtime

Found from env, the shim chain and `ss`:

- The shim `~/.config/orca/linux-orca-cli-shim/orca` execs `/opt/…/resources/bin/orca-ide`. That runs Electron as
  Node on `out/cli/index.js`.
- `runtime/connection/transport.js`: `findTransport(metadata, 'unix', 'named-pipe')`, then `net.createConnection(endpoint)`,
  newline-delimited JSON, with `authToken` from metadata. Local calls use only the Unix socket.
- `~/.config/orca/orca-runtime.json` (mode 600) holds `transports: [{kind:"unix", endpoint:"~/.config/orca/o-3337-7e87.sock"},
  {kind:"websocket", endpoint:"ws://0.0.0.0:6768"}]` and the `authToken`. The socket name changes with each Orca
  start (pid and runtime id), so a sandbox config must be generated at launch.
- `ss -xlp`: `~/.config/orca/o-3337-7e87.sock` (orca-ide), plus `~/.config/orca/daemon/pty-host-v1.sock` (terminal host)
  and an agents daemon socket. `ss -tlp`: orca-ide on `0.0.0.0:6768` (websocket; answers HTTP 200 on the LAN IP from
  outside the sandbox) and `127.0.0.1:40165` (the agent-hook HTTP endpoint, `ORCA_AGENT_HOOK_PORT`).
- Verb → RPC method (CLI bundle): `ask` → `orchestration.ask`; `worker_done` → `orchestration.send` with
  `type: worker_done`; `gmail send` → `google.gmail.send`; `docs comment` → `google.docs.comment`;
  `linear comment add` → `linear.issueAddComment`; `jira comment add` → `jira.addIssueComment`. In the app bundle,
  all of these and `terminal.create`, `terminal.send`, `agent.launch` are declared with `permission: workspace`.

Inside `srt` (harmless calls only):

```text
config                              orca status --json
base (seccomp on, ~/.config/orca denied)   bash: …/linux-orca-cli-shim/orca: No such file or directory
orca files readable, seccomp on     runtime_access_denied: Permission denied connecting to Orca (EPERM)…
allowAllUnixSockets + orca files    ok=True app.running=True
```

With Orca access on (worker config, §Config): `orca terminal list --json` → `ok True`; `orca orchestration run-list` →
`ok True`; `orca gmail send --help`, `docs comment --help`, `linear comment add --help`, `jira comment add --help` print
their usage (local help, no RPC). `orca-runtime.json` is readable inside, and `authToken` is present. No outbound verb
was run.

Conclusion: `srt` sees one Unix `connect()` and cannot look inside it. Per-verb splitting needs the RPC filter or a
worker with no Orca access (Surprise 1). Without Orca access, `ask` and `worker_done` cannot work either: they use
the same socket call, which fails with `EPERM` (shown above with `orca status`).
The websocket transport is not reachable from inside: `curl http://<LAN IP>:6768/` and `http://127.0.0.1:6768/` →
`403` from the `srt` proxy.

## Step 3 — no GitHub, no credentials, model API works

Inside the worker config (also with the base config):

```text
gh auth token                          exit=1          (outside: exit=0)
gh api user                            "To get started with GitHub CLI, please run: gh auth login"   exit=4
git credential fill (gh helper)        exit=128
git ls-remote https://github.com/mradkhh/maromflow
                                       fatal: unable to access …: CONNECT tunnel failed, response 403   (outside: 6 refs)
git ls-remote git@github.com:mradkhh/maromflow.git
                                       socat … CONNECT github.com:22: host is not on the allow list
curl -sI https://api.github.com        HTTP/1.1 403 host is not on the allow list   (outside: HTTP/2 200)
curl --noproxy '*' https://api.github.com   curl: (6) Could not resolve host  (no network namespace)
ls ~/.ssh                              No such file or directory
secret-tool (keyring)                  Cannot autolaunch D-Bus without X11 $DISPLAY  (/run/user/<uid>/bus hidden)
curl -sI https://api.anthropic.com     HTTP/1.1 200 Connection Established
claude -p 'Reply with exactly: OK' --model haiku     OK   exit=0
```

- `srt -d` showed the only blocked host during `claude -p`: `Connection blocked to http-intake.logs.us5.datadoghq.com:443`
  (telemetry). `api.anthropic.com` alone was enough.
- Claude Code needs a writable temp folder: without one it fails `EROFS: read-only file system, mkdir '/tmp/claude'`.
  Fix: set `TMPDIR`/`CLAUDE_CODE_TMPDIR` **inside** the sandbox to an `allowWrite` folder. Setting `TMPDIR` for `srt`
  itself to a long path breaks it (`listen EINVAL … srt-mux-….sock`: Unix socket path too long).
- `git push` was not run (rule 3). It goes to the same `github.com` host and proxy that refused `ls-remote`.

## Step 4 — local model endpoint (claude-local)

`curl -s localhost:1234/v1/models` outside → exit 7 (LM Studio not running; not started, per rule). Stand-in:
`python3 -m http.server 37045 --bind 127.0.0.1`, stopped afterwards. `allowedDomains` had `127.0.0.1:37045` and
`localhost:37045`.

```text
curl http://127.0.0.1:37045/   (default env)            Failed to connect … Could not connect to server
curl http://127.0.0.1:37045/   (NO_PROXY= no_proxy=)    hello-from-host
curl http://localhost:37045/   (NO_PROXY= no_proxy=)    hello-from-host
curl http://127.0.0.1:40165/   (NO_PROXY cleared; port not allowed)   Connection blocked by network allowlist
claude -p, ANTHROPIC_BASE_URL=http://localhost:37045, default env     requests seen by host server: 0
claude -p, same, NO_PROXY= no_proxy=                                  requests seen by host server: 6  ("POST /v1/messages?beta=true" 501)
```

- `srt` sets `NO_PROXY=localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16` inside. Clients
  then dial loopback directly and reach the sandbox's own empty loopback. Clearing it inside the sandbox sends them
  through the proxy, which allows only the listed `host:port` (other loopback ports stay blocked).
- `localhost:<port>` needs the IP literal `127.0.0.1:<port>` in the allowlist too. The proxy's resolved-address check
  denies loopback unless the literal is listed.
- The real `claude-local` script calls `lms-ensure`, which loads models, so it was not run. Its traffic path
  (`ANTHROPIC_BASE_URL=http://localhost:1234`) is the one tested above.

## `srt` config used

Worker config for the Orca run (step 1 and step 2 "Orca access on"; steps 3 and 4 used it or `base`). Paths are
written as described at the top. The real file had absolute paths. `<spike>/wk` is the worker cwd (`.`).

```json
{
  "network": {
    "allowedDomains": ["api.anthropic.com", "127.0.0.1:37045", "localhost:37045"],
    "deniedDomains": [],
    "allowAllUnixSockets": true
  },
  "filesystem": {
    "denyRead": ["~", "/run", "/tmp", "/var/tmp"],
    "allowRead": [
      "<srt-tmp>",
      "<spike>/wk",
      "<spike>/tmp",
      "~/.claude",
      "~/.claude.json",
      "~/.config/orca/linux-orca-cli-shim",
      "~/.config/orca/orca-runtime.json",
      "~/.config/orca/o-3337-7e87.sock"
    ],
    "allowWrite": [".", "<spike>/tmp", "~/.claude", "~/.claude.json"],
    "denyWrite": [
      "~/.claude/settings.json",
      "~/.claude/hooks",
      "~/.claude/skills",
      "~/.claude/plugins",
      "~/.claude/keybindings.json"
    ]
  }
}
```

Launch (inside an Orca terminal; `inner.sh` clears `NO_PROXY`/`no_proxy` and sets `TMPDIR`/`CLAUDE_CODE_TMPDIR=<spike>/tmp`):

```sh
cd <spike>/wk && TMPDIR=<srt-tmp> srt --settings worker.json bash inner.sh default 0
```

Variants:

- **No Orca access (the safe default)** — drop `allowAllUnixSockets` and the three `~/.config/orca/…` `allowRead`
  entries. Seccomp then blocks every `socket(AF_UNIX)` (`PermissionError: [Errno 1] Operation not permitted` in a
  probe). `/tmp` can then stay readable, and `<srt-tmp>` is not needed.
- **`base`** (first runs) — `denyRead`: `~/.config/gh`, `~/.ssh`, `~/.gnupg`, `~/.local/share/keyrings`,
  `~/.config/google-chrome`, `~/.config/orca`, `~/.orca`, `~/.codex`, `~/.gemini`, `/run/user/<uid>`,
  `/run/docker.sock`, `/tmp/.X11-unix`; no `allowRead`; seccomp on.
- **Hook bridge** (did not help) — add `127.0.0.1:40165` to `allowedDomains`, and add `~/.orca/agent-hooks`,
  `~/.config/orca/agent-hooks/{endpoint.env,endpoint.curl,hook-metadata}` and `~/.config/orca/claude-agent-view` to
  `allowRead`, plus the in-sandbox `socat` forwarder.
- **Credential mask** (headless test) — add:

```json
{
  "network": { "tlsTerminate": {} },
  "credentials": {
    "files": [{
      "path": "~/.claude/.credentials.json",
      "mode": "mask",
      "extract": "\"(?:accessToken|refreshToken)\":\"([^\"]+)\"",
      "onExtractNoMatch": "deny"
    }]
  }
}
```

Why `/tmp` is denied, and why `srt` gets its own `TMPDIR`: `srt` creates its proxy bridge sockets in `os.tmpdir()`
(`/tmp/claude-http-<id>.sock` in the debug log). With `/tmp` denied and the default `TMPDIR`, the bridges are hidden
and every request fails (`curl: (56) Proxy CONNECT aborted`). A private `<srt-tmp>` in `allowRead` fixes it. With
`allowAllUnixSockets` and `/tmp` visible, a worker could also connect to another `srt` sandbox's bridge and use that
sandbox's allowlist (inferred from the design, not tested).

## Remaining leaks

- **Claude credential.** The worker needs a working Anthropic login. Unmasked, `~/.claude/.credentials.json` is
  readable (`test -r` → yes). Masked, the worker sees sentinels but can still use the login through the proxy for as
  long as it runs.
- **Shared `~/.claude` and `~/.claude.json`.** Claude needs them writable (transcripts, session state, trust flags,
  token refresh). So the worker can read every other session's transcripts, `history.jsonl`, `file-history` and plans.
  It can also change `~/.claude.json`, for example MCP server entries, which a later unsandboxed Claude session runs,
  and auto-memory files under `~/.claude/projects/*/memory`. `srt`'s mandatory denies cover only `.claude/commands`
  and `.claude/agents`, and my `denyWrite` list is not complete. Fix to try: a per-worker `CLAUDE_CONFIG_DIR` with a
  masked credential.
- **Environment passthrough.** `srt` passes the whole environment in (`ORCA_AGENT_HOOK_TOKEN is set inside` in a
  probe). An Orca terminal carries `ORCA_AGENT_HOOK_TOKEN`, pane keys and session ids, and any `GH_TOKEN` the user's
  shell exports. Launch workers with an allowlisted env (`env -i …`).
- **Orca channel when on.** It gives every `workspace` RPC: outbound verbs, `terminal.create`/`send` (escape) and
  reads of every terminal. It also gives the reusable `authToken`.
- **Unix sockets when `allowAllUnixSockets` is on.** Any socket that is visible in the sandbox. Only broad
  `denyRead` (`~`, `/run`, `/tmp`, `/var/tmp`) closes this, and `denyRead` on a path that does not exist when the
  command is wrapped hides nothing on Linux. Sockets created later under an allowed path are reachable.
- **The PTY.** The worker writes to its own terminal, and Orca parses that stream (Orca reported a "hook" wait
  without working hooks). `srt` does not filter it. The channel is not mapped.
- **Hook port, if bridged.** The worker can post status events to Orca with the hook token.
- **Allowed hosts.** `api.anthropic.com` is an exfiltration path for anyone who holds a usable credential. Hostname
  allowlists "can leave room for domain fronting" (`srt` README).
- **Not a sandbox leak, but seen:** Orca's websocket RPC listens on `0.0.0.0:6768` and answers on the LAN.

## Open items

1. Why Orca gets no session report from Claude in `srt`, even with the hook bridge. Check the PID namespace
   hypothesis. Without a session report Orca has no transcript and no approval ids, and it cannot reuse the terminal.
2. Build and test the RPC filter (method allowlist and per-Dispatch scoping; `ORCA_USER_DATA_PATH` metadata
   override; Orca's `daemonSocketDirIsTrusted` check on the socket folder).
3. Token refresh under the credential mask. A rotated refresh token written only inside the sandbox could log out the
   host's Claude. Test with a throwaway login first.
4. The trigger for Orca's "coordinator stopped" notice to workers of a plain-process coordinator, and how
   maromflow's coordinator can look live to Orca.
5. A real `claude-local` run once LM Studio is up.
6. Per-worker `CLAUDE_CONFIG_DIR` and the first-run trust dialog. The dialog preselects "No, exit", and
   `worker-start` does not answer it.
7. Cleanup gap: the throwaway Run `run_8a90a8ab81f3` stays in Orca's DB. Its 4 tasks are settled, but its 4 worker
   records are `retained` with reason `external_terminal`, and `worker-release` does nothing for terminals Orca did not
   create. Orca prunes settled Runs after about 24 h; whether these records block that is unknown.
8. Not covered: macOS (where `allowUnixSockets` is a real path allowlist), Codex or other agents, `git push`.
