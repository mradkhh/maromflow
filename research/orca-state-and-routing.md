# Orca state and LLM-free routing

Research for [#6](https://github.com/mradkhh/maromflow/issues/6), part of map [#1](https://github.com/mradkhh/maromflow/issues/1).
Checked on 2026-12-20 against Orca **1.4.309** (Linux CLI, read-only commands only) and the matching source tag
[`v1.4.309`](https://github.com/stablyai/orca/tree/v1.4.309) (commit `6c21a7f`). Source links below point to that tag.
Key strings (`stable_pane_required`, `busy-program`, `skipped_precheck`, `RETENTION_AGE = '-24 hours'`) were also
found in the installed 1.4.309 app bundle.

Labels used below: **[CLI]** = `orca <cmd> --help` text; **[skill]** = `orca skills get orchestration` and its
references; **[src]** = Orca source at the tag; **[obs]** = read-only `run-list` / `task-list` / `worker-list` /
`inbox` output and a read-only look at the profile folder on the dev PC.

## Answer

**Yes, routing can run without an LLM, but not as an Orca automation.** Every automation run that is not skipped
starts an agent. `--precheck` is the only deterministic hook. It runs only before *scheduled* runs and can only say
"skip" or "go". The real LLM-free path is a **plain process that is the Run's coordinator**. It must run inside a
live Orca terminal. It drives the orchestration CLI (`run-create`, `task-create`, `worker-start`, `gate-*`) and
blocks on `orchestration check --wait`, which is a server-side long-poll, not polling. Orca's "never run watch
scripts" rule protects a mailbox from being drained by a *side* script; it does not forbid a process that *is* the
coordinator from reading its own mail.

**Orca state is durable but not an archive.** Runs, tasks, gates, dispatches and mail live in a SQLite file in the
Orca profile. They survive app restarts and updates (schema migrations, startup reconciliation of open workers).
But a fully settled Run is **deleted about 24 hours** after its last activity. Some restart edge cases leave a
Dispatch stuck. So the map decision "Orca state is disposable, GitHub remembers" fits the facts.

**Two facts change the map's assumptions:** (1) Orca has **no UI to answer a decision gate**: the Orchestration
panel is "temporarily unavailable", and `gate-resolve` is a coordinator-only CLI call that wakes nobody.
(2) Orca has **no cap on concurrent workers**, so maromflow must enforce its own.

## 1. Automations: always an agent? What can `--precheck` do?

- **Every non-skipped run launches an agent.** A project automation needs `--prompt` and `--provider <agent>`.
  A bot automation runs the bot's agent ([CLI] `automations create --help`, usage line). In the launch runner,
  a passed or absent precheck goes straight to `ctx.dispatcher(...)`, which starts the agent
  ([automation-launch-runner.ts:113](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/dispatch/automation-launch-runner.ts#L113)).
  No automation type runs only a command.
- **`--precheck` runs only for scheduled runs.** The runner checks `run.trigger === 'scheduled' && automation.precheck`
  ([automation-launch-runner.ts:81](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/dispatch/automation-launch-runner.ts#L81),
  [automation-dispatch-request.ts:268](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/dispatch/automation-dispatch-request.ts#L268)).
  "Run now" and `orca automations run` bypass it ([automations.mdx:154](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/automations.mdx#L154)).
  Event-triggered (bot `--on`) runs are not `scheduled`, so they never run a precheck.
- **What a precheck is.** Any shell command, run in the target's working directory, local or SSH
  ([automation-dispatch-request.ts:280](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/dispatch/automation-dispatch-request.ts#L280)).
  Exit 0 with no timeout and no error means "go"; anything else records the run as `skipped_precheck`
  ([automation-precheck.ts:35](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/automations/launch/automation-precheck.ts#L35),
  [automation-launch-runner.ts:102](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/dispatch/automation-launch-runner.ts#L102)).
  Timeout default 60 s, max 600 s; stdout/stderr are kept in run history, capped at 4000 characters
  ([automation-precheck.ts:5-6](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/automations/launch/automation-precheck.ts#L5)).
  The output is not passed to the agent's prompt; the prompt is the fixed `--prompt`.
- **So a precheck can decide, but not route.** It can run deterministic code (for example a GitHub-vs-ledger diff)
  and suppress the agent when nothing is due. It cannot choose the agent, model or prompt per event. Using it as a
  pure cron (always exit non-zero) works but fills run history with `skipped_precheck` rows.
- **Other LLM-free hooks: Orca plugins.** A `trusted-worker` plugin runs Node code in an out-of-process worker.
  It can subscribe to `agent.status.changed` (`working` / `blocked` / `waiting` / `done`) and workspace events, and
  it can hook `agent.launch.before`, `agent.prompt.before`, `agent.tool.before` and `terminal.send` (2 s per hook;
  a throw or timeout passes unless `onError: deny`). It can call `agent.launch`, `workspace.create`,
  `terminal.create` and `automation.create` ([skill] `orca skills get orca-plugin-authoring --reference events`
  and `--reference host-api`). It gets **no orchestration events** (no `worker_done`, mail or gate events) and
  **no orchestration host methods**. Installing it needs the user's approval of its capabilities.
  Side note for the outbox ticket: `agent.tool.before` lets a plugin deny a Claude Code tool call before it runs
  ("Claude Code waits for the answer"); agents on SSH or WSL hosts are not hooked yet.
- Orca once shipped a built-in polling coordinator (`orchestration run`, with `maxConcurrent`). It is retired:
  the CLI commands "perform **no effects**"
  ([orchestration.mdx:18-22](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L18)).

## 2. Can a plain script coordinate?

**Creating Runs, tasks, gates and starting workers — yes, from inside a live Orca terminal.**

- The coordinator's identity is a terminal handle plus a stable pane key. `run-create` and `run-use` refuse a
  caller without one: *"The coordinator terminal has no stable pane identity. Run this command inside a live Orca
  terminal."* ([run-scope.ts:109-110](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/rpc/methods/orchestration/runs/run-scope.ts#L109)).
  The `--from` default is "the current chat session or ORCA_TERMINAL_HANDLE" ([CLI] `run-create --help`), and Orca
  injects `ORCA_TERMINAL_HANDLE` into every terminal it spawns
  ([spawn-options.ts:15](https://github.com/stablyai/orca/blob/v1.4.309/src/main/ipc/pty/ipc/spawn-options.ts#L15)).
  No check in this path requires the caller to be an agent. So a process started with
  `orca terminal create --command "<maromflow>"` (or a plugin's `terminal.create`) can coordinate. A process from
  cron or systemd outside Orca has no pane and cannot. *Inferred from source; not run live (read-only rules for
  this ticket).*
- `task-create`, `gate-create` and `gate-resolve` require the caller to coordinate the Run
  (`coordinatedRunAccess`: "The caller must coordinate the Run it names, or be bound to one",
  [run-access-rules.ts:36-41](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/rpc/methods/orchestration/access/run-access-rules.ts#L36),
  [:190](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/rpc/methods/orchestration/access/run-access-rules.ts#L190),
  [:220](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/rpc/methods/orchestration/access/run-access-rules.ts#L220)).
  A restarted process in a new terminal rebinds with `run-use --id <run_id>`, which "unbinds you from every other
  Run you coordinate" ([CLI] `run-use --help`).

**Receiving `worker_done`, questions and escalations without polling — yes.**

- `check --wait` blocks "until a matching message arrives or --timeout-ms expires" ([CLI] `check --help`).
  Server-side it registers a waiter (`runtime.waitForMessage`) on the mailbox, a long-poll slot, not a loop of
  reads ([check-direct.ts:103-104](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/rpc/methods/orchestration/messaging/check-direct.ts#L103)).
  Default timeout 2 min ([orchestration-message-wait-timeout.ts:1](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/orchestration/mailbox/orchestration-message-wait-timeout.ts#L1));
  the process loops it. A plain `check` returns the oldest unread FIFO batch and marks it handled;
  `--retry-request` replays a lost response ([CLI] `check --help`).
- Orca will not type into the process's terminal. While an unfiltered waiter is active, "unfiltered waiters
  preempt all pointers" ([mailbox-pointer-eligibility.ts:41](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/mailbox/terminal-pointer/mailbox-pointer-eligibility.ts#L41)).
  Without a waiter, a terminal running a non-agent program gets a `busy-program` hold: "running a program Orca does
  not type into" ([mailbox-delivery-hold.ts:143](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/mailbox/delivery-hold/mailbox-delivery-hold.ts#L143)).

**Gate answers — there is no event to receive.**

- `gate-resolve` only updates the gate row ("First answer wins") and moves a `blocked` task to `ready` (or
  `pending` with unmet deps). It sends **no message and wakes no one**
  ([decision-gate-store.ts:119-158](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/db/decision-gates/decision-gate-store.ts#L119),
  [gates.ts:108-124](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/rpc/methods/orchestration/gates/gates.ts#L108)).
  Since only the coordinator may resolve a gate, the human's answer must first reach the coordinator by some other
  channel; then the coordinator records it. A gate is a coordinator-owned "task blocked until a decision is
  recorded" ([orchestration.mdx:177-190](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L177)).
- **No Orca UI answers a gate.** The docs say "The experimental Orchestration panel and its switch are temporarily
  unavailable" ([orchestration.mdx:12-16](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L12)).
  A search of `src/renderer` at the tag finds "decision gates" only in one settings description string. The UI
  surfaces a human *can* answer in today: an agent chat or terminal, a worker permission prompt (Allow/Deny), bot
  items and cards (bots only), plugin sidebar panels and notifications.
- Orchestration itself is marked **Experimental** and must be turned on under Settings → Experimental
  ([orchestration.mdx:12-13](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L12)).

**Does "never poll or run watch scripts" bind a non-agent process?** Not when that process is the coordinator.

- The rule's reason is mailbox ownership: "a script's plain `check` takes your mail, so it is hidden from you and
  Orca has nothing to wake you with. Orca wakes you." ([skill] main guide, "Never").
- The CLI says the same and allows watchers that do not consume: "Consuming checks belong to the agent itself. A
  script that only watches the inbox must use --peek (including --peek --wait) and must never --ack, or it takes
  mail the agent never sees." ([CLI] `check --help`).
- So the rule binds a *side* process reading a mailbox that an agent owns. A process that is itself the bound
  coordinator consumes its own mailbox; no agent is left without mail. Do not run an agent coordinator and a
  consuming maromflow loop on the same Run.

## 3. Persistence across restart and update

- **Where state lives.** `orchestration.db` (SQLite, WAL) in the Orca profile folder (`~/.config/orca/` on Linux)
  [obs]. Its tables include `runs`, `tasks`, `decision_gates`, `dispatch_contexts`, `worker_dispatches`,
  `messages`, `deliveries`, `mutation_receipts`, `worker_terminal_resources` and `worker_presence` [obs].
  Schema version 56 with forward migrations
  ([contract-constants.ts:9](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/db/contract-constants.ts#L9)).
  The docs call a Run a "durable namespace" and say "Records persist"
  ([orchestration.mdx:32](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L32),
  [:214](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L214)).
- **Observed.** The running app started on 2026-12-19 (its runtime id differs from the one recorded on older
  workers). `run-list` still shows Runs created 2026-11-30 and 2026-12-18, plus a legacy Run from 2026-09-04 that
  survived many app updates. One of them still holds 40 tasks and 47 mailbox messages from before the restart [obs].
- **Startup reconciliation.** On start Orca visits each open Dispatch. A worker whose turn ended while Orca was
  down is reported as a live stop would have been. A chat cut by a crash, quit or **update** ("Orca restarted to
  update during its turn") is reported as `exited` (restarts on mail) or as `lost` when exit or continuation is
  unproven ("its agent may still be running")
  ([restart-worker-stop-report.ts:1-4](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/workers/turn-stops/restart-worker-stop-report.ts#L1),
  [:54-58](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/workers/turn-stops/restart-worker-stop-report.ts#L54),
  [:138-139](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/workers/turn-stops/restart-worker-stop-report.ts#L138)).
- **Running processes.** Terminals live in Orca's terminal daemon. A supervised server refuses to start without it
  "because terminals outside it would not survive a restart"; a daemon restart "ENDS every process running in its
  terminals" ([CLI] `agent-context`: `serve`, `terminal-daemon restart`). A reboot ends them too. Agents that
  support resume can be resumed; plain processes (such as a maromflow loop) must be started again.
- **Caveat 1 — retention.** An hourly prune deletes a Run once it is settled: no task `pending`/`ready`/
  `dispatched`/`blocked`, no pending gate or question, no mail or delivery newer than **24 hours**, and no
  still-owned worker terminal
  ([settled-run-retention.ts:6](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/db/maintenance/settled-run-retention.ts#L6),
  [:47-70](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/db/maintenance/settled-run-retention.ts#L47),
  [orchestration-db-maintenance.ts:15](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/db/maintenance/orchestration-db-maintenance.ts#L15)).
  `run-show --removed` then keeps only counts. Mutation receipts can be pruned too: `request-show` says `absent`
  "is not proof that nothing happened" ([CLI] `request-show --help`).
- **Caveat 2 — stuck Dispatch.** One Dispatch has stayed `dispatched` since 2026-12-18 with liveness `exited`,
  `nextAction: recover` (`worker-read`), and no escalation in its Run's mailbox [obs]. It was a task given to an
  existing chat with `worker-start --terminal`. Reconciliation does not catch every case.
- **Caveat 3 — reset.** `orchestration reset --all|--tasks|--messages` deletes runtime-global state
  ([orchestration.mdx:201-209](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L201)).

## 4. Limits, `worker-list`, escalation

- **No cap on concurrent workers.** The v1.4.309 source has no global worker limit in orchestration. The only
  limit is **Nested worker depth** (default 4) for helpers that workers start
  ([orchestration.mdx:24](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L24),
  [dispatch-creator-evaluation.ts:110](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/db/dispatch-creator-evaluation.ts#L110)).
  "Up to about 4 at once" in the skill is start batching: each `worker-start` blocks until the agent is ready,
  "often about 10 seconds" ([skill] `parallel-start`). Real limits are RAM/CPU and the agent plans' rate limits.
  Optional Linux caps per terminal: `ORCA_TERMINAL_MEMORY_MAX`, `ORCA_TERMINAL_PROCESS_CEILING` ([CLI] `serve`
  notes in `agent-context`).
- **`worker-list` is terminal accounting, not resource metering.** Per worker it gives `workerState`,
  `dispatchStatus`, `terminalState` (`active`, `reclaimable`, `retained`, `release_pending`, `release_unknown`,
  `released`), liveness (`live`, `exited`, `unverifiable`), a `nextAction`, and `autoReleaseAt` (about 2 minutes
  after an accepted `worker_done`). Max 100 rows per page; scoped to the caller's bound Run, else all Runs
  ([CLI] `worker-list --help`, `worker-release --help`). No CPU, memory or token figures. On this PC: 54 rows,
  liveness `exited` 39 / `unverifiable` 15 [obs].
- **Escalation flow.** A worker that exits without `worker_done` fails its Dispatch; the Task returns to `ready`
  (or `failed` at the breaker) and the coordinator gets an `escalation`
  ([orchestration.mdx:213](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L213)).
  Stop reasons: `finished` (no report), `errored`, `needs-input`, `exited`, `lost`, `start-unconfirmed`,
  `start-blocked`, `never-ready`, `start-failed`, `background-wait`
  ([worker-turn-stop-report.ts:21-33](https://github.com/stablyai/orca/blob/v1.4.309/src/main/runtime/orchestration/workers/turn-stops/worker-turn-stop-report.ts#L21)).
  `exited` confirms process exit: stop if needed, then retry with `--retry-of`. `lost` may still be running:
  inspect `worker-show`; `unverifiable` liveness never authorizes a retry ([skill] main guide, `worker-teardown`).
  Three failed starts in one `--retry-of` chain trip `circuit_broken` and fail the Task; a worker's own
  `worker_done --outcome failed` does not count; never route around the breaker, "including on restart"
  ([skill] `recovery-and-cleanup`). Permission prompts arrive as escalations; `deny` (and `approve`, if the user
  allows coordinators to) answer them ([orchestration.mdx:98-108](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/orchestration.mdx#L98)).

## What Orca does natively / what a thin maromflow process must add

**Orca does natively**

- Durable store for Runs, task DAGs (`--deps`, `task-list --ready`), Dispatches, mail and gates; survives restarts
  and updates.
- Worker lifecycle: worktree creation, agent launch with agent/model/effort, readiness wait, preamble,
  `worker_done` / `ask` / escalation mail, exit detection, restart reconciliation, retry chains with a 3-strike
  breaker, terminal auto-release, follow-ups by `send --to dispatch:<id>`.
- Event-driven mailbox: `check --wait` long-poll; idempotent mutations (`--retry-request`, `request-show`).
- Deterministic hooks: scheduled automation `--precheck` (go/skip only); plugin events and hooks (agent status;
  launch, prompt and tool gates).

**A thin maromflow process must add**

- **Its own host.** Run inside an Orca terminal (stable pane); `run-create` once, `run-use --id` after every
  restart. Something must start it when Orca starts (the user, `orca terminal create --command`, or a plugin's
  `terminal.create`).
- **Intake.** Find `ready-for-agent` issues on GitHub (poll or a precheck automation, see #3) and turn them into
  tasks; keep it idempotent with the local ledger.
- **The routing loop.** `check --wait` in a loop; on each batch decide the next stage, the agent and model from the
  policy file, and the next `worker-start`.
- **A concurrency limit** from the policy file. Orca has none.
- **The human-answer channel for gates.** Orca has no gate UI and `gate-resolve` wakes nobody. maromflow must
  collect the answer (candidates: a coordinator chat, a maromflow plugin panel, a GitHub comment or label), then call
  `gate-resolve` itself and notify.
- **Failure policy.** Map `exited` / `lost` / `start-failed` / breaker states to "retry", "stop and raise a gate" or
  "report"; count failures per ticket (N from policy) on top of Orca's per-chain breaker.
- **Reconciliation on start.** Rebuild in-flight work from GitHub; compare with `task-list` / `worker-list`; handle
  Dispatches stuck in `dispatched` with liveness `exited`; expect Runs older than ~24 h after settling to be gone.

## Open uncertainties

- A non-agent coordinator process was **not run live** (this ticket allowed read-only commands only). Everything in
  §2 about it is inferred from source and CLI help. A short spike should confirm `run-create`, `worker-start` and
  `check --wait` from a script in an Orca terminal.
- Whether a terminal kept alive by the daemon keeps the same pane identity across an app restart (so the Run binding
  survives without `run-use`) is unknown.
- Why the stuck Dispatch got no escalation is unknown; it may be specific to `--terminal` reuse of a chat.
- Whether a plugin worker can run the `orca` CLI (Node `child_process`) was not checked; it could not resolve
  gates anyway, because it is not the coordinator pane.
- Orchestration is Experimental and changes fast (tags 1.4.309 → 1.4.313 within days). Pin and re-check the
  Orca version maromflow supports.

## Sources

- Orca CLI 1.4.309: `orca --help`, `orca orchestration <cmd> --help` (all 31 subcommands), `orca automations
  <cmd> --help`, `orca agent-context --json` (437 commands), `orca status`.
- `orca skills get orchestration` and every reference it lists: `coordinator-loop`, `low-level-topology`,
  `messaging-and-gates`, `parallel-start`, `placement-and-remote`, `recovery-and-cleanup`, `worker-teardown`.
- `orca skills get orca-plugin-authoring` with references `events`, `host-api`, `manifest`, `recipes`.
- Orca source and docs at [stablyai/orca@v1.4.309](https://github.com/stablyai/orca/tree/v1.4.309) (MIT), files
  linked inline; `docs/site/content/docs/cli/orchestration.mdx` and `automations.mdx`.
- Read-only observation on the dev PC: `orchestration run-list`, `run-show`, `task-list`, `gate-list`,
  `worker-list`, `worker-show`, `inbox`; the table list of `orchestration.db` (opened read-only, immutable).
