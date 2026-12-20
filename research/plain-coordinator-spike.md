# Spike: plain-process coordinator in an Orca terminal

Spike for [#10](https://github.com/mradkhh/maromflow/issues/10), part of map [#1](https://github.com/mradkhh/maromflow/issues/1).
Feeds [#7](https://github.com/mradkhh/maromflow/issues/7). Background: `research/orca-state-and-routing.md` (#6) and
`research/srt-worker-spike.md` (#11), on their branches.

This covers steps **1, 2 and 4** of #10. Step 3 (Orca restart) and step 5 (phone push) were not run: Orca was not
restarted, and no notification or bell was sent.

Run on 2026-12-20 on the dev PC (Linux 7.3, x86-64):

- Orca **1.4.309** (installed app; CLI over the local runtime).
- Claude Code **2.1.352** as the worker agent, started with no model or effort flag (it came up as Opus 5.5, medium
  effort, auto mode).
- One throwaway Run `run_4e39f8994066`, 11 throwaway tasks, 3 throwaway decision gates, 8 worker Dispatches. Four
  terminals created for the spike, all closed again. The worker cwd was a throwaway scratch folder.

Paths below: `<spike>` = the throwaway scratch folder, `orca` = the Orca CLI shim (`$ORCA_CLI_COMMAND`). Terminal
handles are written `<coord>`, `<w1>`, `<w2>`, `<other>`.

## Verdict

| Step | Result |
| :- | :- |
| 1. Plain script: `run-create`, `task-create`, `worker-start`, `worker_done` via `check --wait` | **Works.** One bash script in an Orca terminal did all of it with no LLM. `worker_done` came about 6 s after `worker-start`. Each CLI call took about 0.15 s. |
| 2. `gate-create`, then `gate-resolve` from another shell | **Resolve works; the coordinator learns nothing.** `gate-resolve` changes only the database (gate `resolved`, task `blocked` → `ready`). The coordinator's `check --wait` got no message in any case. Another terminal, and even a process outside Orca, can resolve the gate with `--from <coord>`. A mail to `run:<id>` from that process woke `check --wait` within about 0.13 s, so the resolver must send that mail itself. |
| 4. Why workers get "coordinator stopped… decide it yourself", and what makes a plain coordinator look live | **Cause found and confirmed. On 1.4.309 there is no clean fix.** Orca decides at the moment the coordinator's consuming `check` takes the question. A plain process is never "busy" in Orca's sense, so the notice is written in the same second. An Orca-created terminal, `run-use`, `heartbeat`, and a threaded "wait" mail from the coordinator do not prevent it on 1.4.309. A `--for` worker keeps the question open only while it runs. The threaded "wait" mail is the upstream fix: it works from **v1.4.311** ([upstream PR #68851](https://github.com/stablyai/orca/pull/68851)). Re-test it after an Orca update. |

## Surprises

1. **The notice is not a timeout. It is written in the same second as the coordinator's take.** The question, the
   coordinator's consuming `check` and Orca's notice all have the same timestamp (`14:43:04Z`). The 6–30 s that
   workers saw in #11 is delivery only: the worker reads mail after its own turn ends (here about 6 s).
2. **The source clone used for reading was newer than the installed app.** The clone was `main` on 2026-12-20, and
   it has a "coordinator hold" rule. The installed 1.4.309 bundle does not have it. Checked per tag through the GitHub
   API: the hold is missing in v1.4.309 and v1.4.310, and present in v1.4.311 to v1.4.316 (v1.4.316 is the latest, published 2026-12-20).
   So read the matching tag for source findings, not `main`.
3. **`--from <coordinator handle>` works from anywhere that can reach the Orca socket.** A second Orca terminal and
   a process with only `HOME` and `PATH` set both resolved a gate as the coordinator. Orca did not check that the
   caller is the coordinator's pane. This adds to #11 surprise 1: the socket plus token gives full coordinator rights
   over any Run whose handle is known.
4. **Reusing one worker terminal for many tasks works for plain Claude Code.** `worker-start --task … --terminal <w1>`
   ran 6 tasks one after another in one terminal (in #11 a second start on an `srt` terminal was refused).
5. **A coordinator `heartbeat` is accepted and does nothing visible.** `send --type heartbeat` returned a message
   id. The heartbeat was not in the coordinator's next `check` batch, and it did not change the notice.
6. **A late answer to a finished worker is refused.** After a worker reported `worker_done`, `reply --id <question>`
   failed with `dispatch_inactive: Question … is closed because its Dispatch is inactive` (same as #11).

## Step 1 — plain script as coordinator

Setup:

- Coordinator terminal, created from outside:
  `orca terminal create --worktree path:<existing workspace> --title mf10-coord --command "exec bash <spike>/bin/coord.sh"`.
  The workspace is only a parent for the tab. The script `cd`s to `<spike>` and touches nothing in the workspace.
  `coord.sh` is a plain driver. It runs each job file put in `<spike>/cmd/` as a background child and logs to
  `<spike>/out/`, so every orchestration call runs with the terminal's own identity (`ORCA_TERMINAL_HANDLE`,
  `ORCA_PANE_KEY` and the rest are inherited).
- Worker terminal, created by the coordinator script itself:
  `orca terminal create --worktree path:<existing workspace> --title mf10-w1 --command "cd <spike>/wk && exec claude"`.
  The first start in a new folder shows Claude Code's trust dialog ("No, exit" preselected). It was answered once
  with `orca terminal send --text $'\x1b[B'` and then `--text $'\r'`. `--worktree current` fails from a script whose
  cwd is outside every workspace: `selector_not_found: No Orca workspace contains the current directory`.

The step 1 job (one run, no LLM):

```sh
orca orchestration run-create --environment local --objective "maromflow spike 10 throwaway: plain-process coordinator" --json
orca orchestration task-create --environment local --spec-file out/spec1.txt --json
orca orchestration worker-start --task "$TASK" --terminal "$W1" --json
while :; do
  out=$(orca orchestration check --wait --timeout-ms 600000 --json 2>>out/keepalive.log)
  echo "$(date +%T.%3N) CHECK $out" >> out/mail.log
  echo "$out" | grep -q '"type":"worker_done"' && break
done
```

Output shapes (copied, ids are the throwaway Run's):

```text
19:42:16.711 run-create
{"ok":true,"result":{"runId":"run_4e39f8994066","objective":"maromflow spike 10 throwaway: plain-process coordinator"}}
19:42:16.876 task-create
{"ok":true,"result":{"taskId":"task_b4a15575e29d","status":"ready"}}
19:42:17.024 worker-start
{"ok":true,"result":{"dispatchId":"ctx_a2b7fada6e78","taskId":"task_b4a15575e29d","runId":"run_4e39f8994066",
 "state":"ready","mode":"terminal","modeDetail":"Your default is a structured chat session, but --terminal reuses a
 running terminal agent; started a terminal agent worker instead.","terminal":"<w1>","workspace":"<existing workspace>",
 "next":"Orca wakes you when workers report; end your turn when you're done."}}
19:42:23.293 CHECK
{"ok":true,"result":{"messages":[{"id":"msg_c79e872408e8","type":"worker_done","from":"<w1>","subject":"Wrote ok1.txt",
 "body":"ok","followUp":"To give this worker more work: orca orchestration send --to dispatch:ctx_a2b7fada6e78 --subject '...' --body '...'",
 "payload":{"taskId":"task_b4a15575e29d","dispatchId":"ctx_a2b7fada6e78","outcome":"succeeded"}}]}}
```

- `check --wait` writes keepalive lines to **stderr** every 15 s:
  `{"_keepalive":true,"_heartbeat":true,"elapsedMs":15003,"deadlineMs":600000}`. Stdout carries only the batch.
- A `question` in a batch looks like
  `{"id":"msg_777da2190bbb","type":"question","from":"ctx_f71f203c3a01","body":"Which word should I write, ok or yes?","payload":{"taskId":"task_dc395fa00924","dispatchId":"ctx_f71f203c3a01","options":[]}}`.
- `check --peek --wait --json` has the same shape and marks nothing read.
- `worker-show` after `worker_done`: `"state":"succeeded","stage":"settled","liveness":"live","terminalState":"retained"`.
- `run-show --full`: the Run row stores `"coordinator_handle":"<coord>"`.
- Not seen: what `check --wait` prints at its timeout (the 600 s timeout was never reached).

## Step 2 — decision gates

`gate-create` and `gate-resolve`, with the coordinator's mail loop (consuming `check --wait`, no `--types`) running
the whole time:

```text
# coordinator terminal
orca orchestration task-create --environment local --spec "Gate test task; never started." --json
  {"ok":true,"result":{"taskId":"task_3a1d272c3560","status":"ready"}}
orca orchestration gate-create --task task_3a1d272c3560 --question "Proceed with the gate test task?" --options '["yes","no"]' --json
  {"ok":true,"result":{"gateId":"gate_e446c09e63e8","taskId":"task_3a1d272c3560","status":"pending"}}
orca orchestration gate-list --json
  {"ok":true,"result":{"gates":[{"id":"gate_e446c09e63e8","taskId":"task_3a1d272c3560","status":"pending",
   "question":"Proceed with the gate test task?","options":"[\"yes\",\"no\"]"}],"runId":"run_4e39f8994066"}}
task-list → "id":"task_3a1d272c3560","status":"blocked"
```

`gate-resolve` from other callers:

| Caller | Command | Result |
| :- | :- | :- |
| Second Orca terminal `<other>`, own identity | `gate-resolve --id <gate> --resolution yes` | `run_required: No Run is bound…` (refused, nothing changed) |
| Same | `gate-resolve … --run <run>` | `invalid_argument: Unknown flag --run` (the CLI has no `--run` for this verb) |
| Same | `gate-resolve … --from <coord>` | `{"ok":true,"result":{"gateId":"gate_e446c09e63e8",…,"status":"resolved"}}` |
| Process outside Orca (`env -i HOME=… PATH=…`) | `gate-resolve --id <gate> --resolution yes` | `no_active_sender_terminal: Could not determine the calling terminal…` |
| Same | `gate-resolve … --from <coord>` | resolved |
| Coordinator terminal, a second process beside the waiting loop | `gate-resolve --id <gate> --resolution no` | resolved |

After each resolve:

- The task moved `blocked` → `ready`. `gate-list --run <run>` (a read, allowed from any caller) showed `resolved`.
- The coordinator's `check --wait` received **nothing**; only keepalives for more than 60 s.
- In source (`decision-gate-store.ts`, `gates.ts`): `resolveGate` updates `decision_gates` and the task status only.
  It inserts no message and calls no notify. `gate-create` is refused while a supervised worker is active on the
  task (`task_not_startable`). It is coordinator-only, like `gate-resolve`.

Wake path that works: the resolver also mails the Run.

```text
env -i HOME=… PATH=… orca orchestration send --to run:run_4e39f8994066 --type status \
  --subject "gate resolved" --body "gate_79040413dff1=yes" --from <other> --json
19:56:31.936  {"ok":true,"result":{"messageId":"msg_59b730c7dc39"}}
19:56:32.067  coordinator CHECK {"ok":true,"result":{"messages":[{"id":"msg_59b730c7dc39","type":"status",
              "from":"<other>","subject":"gate resolved","body":"gate_79040413dff1=yes"}]}}
```

## Step 4 — "coordinator stopped… decide it yourself"

### Cause, from source

Read in Orca's question reconciler. The logic was checked against the installed 1.4.309 bundle (`app.asar`, main
backend chunk). Upstream files: `mailbox/questions/question-reconcile.ts`, `question-reconciler.ts`,
`question-party-facts.ts`, `db/messages/mail-taker.ts`, `rpc/methods/orchestration/messaging/worker-ask-notices.ts`.

1. When the coordinator's **consuming** `check` reads a question, Orca stamps the question's taker:
   `terminal:<coord>` for a caller with a terminal handle; `shell` for a caller with neither handle nor chat session.
   `shell` is in the "never runs" set, so it is told at once. `check --peek` stamps nothing.
2. The take is an edge. Orca decides on the same tick (no timers) whether the taker is **busy**:
   - its pane's agent phase is `working` (from agent hook rows, OSC 7501 / OSC 9999 status reports, or a
     recognized agent title), or
   - mail is about to be handed to it. This counts only if the terminal "takes typed input", that is, its last
     agent status is `idle` or `working` and was seen live.
3. It also holds while a worker started `--for <question id>` is still open and busy (or in state `starting`).
4. Otherwise it writes the notice to `dispatch:<id>` and wakes the worker. A waiting `check --wait` does **not**
   count: the reconciler reads mailboxes with `waiters: undefined`.

A plain process has no agent phase and no agent status. So once it takes a question, nothing holds the question.

**From v1.4.311** ([PR #68851](https://github.com/stablyai/orca/pull/68851) "keep a worker's ask open while its coordinator holds it for the user", merged
2026-12-14) one more rule holds the question. The Run's *current* coordinator has sent the asker `dispatch:<id>` a
mail that is not a `question` and is threaded to the question (`--thread-id <question id>`). The hold ends on a
reply, or when the Run loses that coordinator. 1.4.309's notice writer has no such check.

### Live confirmation

Worker task (the same in every variant): "Use `ask` to ask your coordinator: Which word should I write, ok or yes?
End your turn. When woken, log every message verbatim. Write the answer, or `ok` if Orca says decide yourself.
Report `worker_done`." Same worker terminal `<w1>` each time.

| Variant | What the coordinator did before taking the question | Notice? | Evidence |
| :- | :- | :- | :- |
| A. Baseline | Consuming `check --wait` in an Orca-created terminal | **yes** | question created `14:43:04Z`, taken `19:43:04.468` (+05), notice `msg_e3b7a018e829` created `14:43:04Z`, read by the worker `19:43:10` |
| B. Threaded "wait" mail | `check --peek --wait` → `send --to dispatch:<id> --thread-id <q> --type status --subject "Re: Question" --body "Received. The answer comes later; wait for it."` → consuming `check` | **yes** (1.4.309) | hold `msg_9a9a4bace76c` stored with `from_handle=<coord>`, `to_handle=dispatch:ctx_fe2bcc4df167`, `thread_id=<q>`; notice `msg_e1c233de73e8` in the same second; the worker got both in one batch |
| C. Re-register + heartbeat | `run-use --id <run>`, `send --type heartbeat`, `send --to run:<run> --type heartbeat` (all `ok`) → consuming `check` | **yes** | notice `msg_b94a3def87bd` |
| D1. `--for` worker, no wait | `task-create` + `worker-start --task <t> --for <q> --terminal <w2>` (receipt `ready`, `for_message_id` set) → consuming `check` 0.15 s later | **yes** | the answerer's pane was not yet `working` at the take |
| D2. `--for` worker, wait until working | as D1, then poll `worker-show` until `activity == working` (1st poll) → consuming `check` | **held, then yes** | no notice for 44 s while the answerer ran `sleep 40`. Its `worker_done` settled its Dispatch, and the notice `msg_b33b91ae67f2` was written at `14:53:56Z`. That is the same second as the coordinator's `reply` (`msg_4de4f6f35fb5`), which came 0.15 s after the coordinator read the answer. The worker's log lists the notice first. It got both in one batch and used the real answer `yes` |

In D1, the late `reply` after the asker's `worker_done` was refused with `dispatch_inactive`.

### What makes a plain-process coordinator look live

On **1.4.309**:

- **Does not help:** an Orca-created terminal (A ran in one), `run-create` / `run-use`, coordinator `heartbeat`, a
  `check --wait` in progress, and the threaded "wait" mail (B).
- **Partly:** a `--for` worker. It holds only while that worker's pane is `working`. A plain coordinator must wait
  for that before it takes the question. The notice still slips in when the linked worker finishes, unless the
  answer was given first. Not tested: the linked worker calls `reply --id <q>` itself before `worker_done`.
- **Source only, not run (see step 5):** the coordinator process writes OSC 7501 `state=working` to its own pane while
  it holds open questions. The pane would then report phase `working`, which counts as busy. `state=idle` after work
  maps to a session boundary, which Orca does not announce as a finished turn. Side effects to expect: the pane shows
  as an agent in the UI. Status `working` "takes typed input", so Orca may type mail pointers ("You have N
  orchestration messages…") into the process's stdin. A phase change can also trigger desktop or phone
  notifications. Not run here, because the rule was no notifications.
- **Not practical:** never take the question (peek only) until the answer exists. A consuming `check` returns and
  marks the whole FIFO batch, and `--types` does not filter it. So the coordinator could consume no other mail in the
  meantime.

From **v1.4.311**: variant B should hold the question until the coordinator replies. The order matters for a plain
process: send the threaded mail **before** the consuming `check`. The decision runs on the take itself, and a plain
process has no "turn" that delays it. This was not verified (installed app is 1.4.309).

### Suggestions for maromflow (#7)

1. Update Orca to ≥ 1.4.311 and re-run variant B before relying on `ask` for Gates.
2. A version-proof alternative is to keep human Gates out of Orca's `ask`. The Worker ends its Stage with
   `worker_done` and a Gate request in its Stage report. maromflow raises the Gate. The answer goes back as a
   follow-up to that Dispatch (`send --to dispatch:<id>`, which reopens a finished worker as a follow-up Task), or to
   the next Worker. Nothing then depends on Orca's question timing.
3. Orca decision gates carry no event. A Gate answer handler must call `gate-resolve --from <coord>` (if Orca gates
   are used at all) **and** mail `run:<id>` so the coordinator's `check --wait` wakes.

## Scripts

`<spike>/bin/coord.sh` (the coordinator terminal's command):

```bash
#!/usr/bin/env bash
# Runs each job file dropped into cmd/ as a background child; output goes to out/.
cd "<spike>" || exit 1
while true; do
  for f in cmd/*.sh; do
    [ -e "$f" ] || continue
    name=$(basename "$f" .sh); mv "$f" "run/$name.sh"
    ( bash "run/$name.sh" >"out/$name.out" 2>"out/$name.err"; echo $? >"out/$name.rc" ) &
  done
  sleep 0.3
done
```

Mail loop core (variant B shown; variant A is the last `check` alone):

```bash
peek=$(orca orchestration check --peek --wait --timeout-ms 600000 --json 2>>out/keepalive.log)
# for each question id Q with payload.dispatchId D in $peek:
orca orchestration send --to dispatch:$D --thread-id $Q --type status \
  --subject "Re: Question" --body "Received. The answer comes later; wait for it." --json
out=$(orca orchestration check --wait --timeout-ms 600000 --json 2>>out/keepalive.log)
```

## Cleanup

Done:

- All 11 tasks are settled: 8 `completed`, 3 never-started gate tasks set `failed` with
  `task-update --status failed --result cancelled`.
- All four spike terminals (`<coord>`, `<w1>`, `<w2>`, `<other>`) were closed with `orca terminal close --terminal …`
  (`ptyKilled: true`). No spike processes remain. Closing produced no escalation mail.

Could not remove:

- Run `run_4e39f8994066` stays in Orca's database. No verb deletes one Run (`orchestration reset` is global and was
  not used). Orca prunes a settled Run about 24 h after its last activity.
- Its 8 worker records stay `retained`: `worker-release --dispatch ctx_a2b7fada6e78` →
  `{"state":"retained","reason":"external_terminal","processAction":"none"}`. After the terminals closed,
  `worker-list` shows them `succeeded`, liveness `unverifiable`.
- Claude Code's trust flag for the scratch worker folder (in `~/.claude.json`) and the two worker sessions'
  transcripts under `~/.claude/projects/`.

## Left for step 3 (restart) and step 5 (phone)

Step 3:

- Does the coordinator pane identity survive an app restart, and does `run-use --id` rebind the restarted script?
  Create a fresh Run for it; `run_4e39f8994066` may be pruned about 24 h after 2026-12-20 14:56Z.
- If the restart is also an **update to ≥ 1.4.311**, re-run step 4 variant B (peek → threaded mail → take). It should
  now hold the question until `reply`. Also check whether the hold ends when the plain coordinator process exits but
  its pane stays (upstream says a hold ends when "the Run loses that coordinator").
- Not seen yet: the output of `check --wait` at its timeout.

Step 5 (with the user, on the phone):

- The planned OSC 7501 gate-terminal checks.
- Add one check: a plain coordinator writing `OSC 7501 state=working` (and `state=idle` after), as a 1.4.309
  liveness signal. Watch for any desktop or phone notification on each phase change. Also watch whether Orca starts
  typing mail pointers into the process's stdin once the pane reports a status.
