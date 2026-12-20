# Usage ledger and pace line: what each coding agent exposes

Research date: 2026-12-20. Claude Code docs and CHANGELOG were read at the version current on that date (CHANGELOG top entry: 2.1.353). Codex source is pinned to commit `bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c`. Local checks used Claude Code 2.1.352, Orca 1.4.309, Codex CLI 0.179.0 and Antigravity CLI 1.4.3 (see [Local evidence](#local-evidence-this-machine)).

Scope: for each agent run, maromflow needs
- a **ledger**: tokens, cost, turns, wall time;
- a **pace line**: how much of the subscription limit is left (5-hour window, weekly window).

Hard constraint: the host app starts Claude Code as an **interactive TUI**, not `claude -p`. So each source below is marked by whether it works in an interactive session.

Conventions used in the tables:
- **Official**: stated in first-party docs, first-party source code, or the official changelog.
- **Source-only**: read from first-party source code, with no doc page that commits to it as an interface.
- **Scraped**: known only from third-party code or write-ups.

---

## Answer

**Claude Code (interactive).** Use the **status line** command as the main live source. Its stdin JSON has `cost.total_cost_usd`, `cost.total_duration_ms`, and `cost.total_api_duration_ms`. For Pro/Max/Ultra subscribers it also has `rate_limits.five_hour` / `rate_limits.seven_day`, each with `used_percentage` and `resets_at`. `rate_limits` was added in v2.1.80. The status line has no cumulative token totals and no turn count. Get tokens from **OpenTelemetry**, which officially works in interactive sessions and is keyed by `session.id`, or from the **transcript** (see below). Get turns from **hooks** or OTel. The `result` message with `num_turns`, `usage`, and `modelUsage` exists **only in print mode** (`-p` / SDK). Every dollar figure is a client-side estimate.

**For an Orca-started worker (the key question).** Orca has two launch surfaces (`orca agent launch --surface chat|terminal`). The terminal surface runs the plain interactive TUI. The chat surface runs Claude Code with `--input-format stream-json --output-format stream-json`, so `result` and `rate_limit_event` exist there, but Orca owns that stdout and `orca agent list|show|read --json` passes on no tokens, cost or limits. So for maromflow, `result` and `rate_limit_event` are out of reach on **both** surfaces, and the chat surface also loses the status line (there is no TUI to draw it; see table 1.2 g). What still works:

| Source | Works for an Orca worker? | Notes |
|---|---|---|
| Status line JSON (`cost.*`, `rate_limits.*`) | **Terminal surface: yes. Chat surface: no** (SDK mode has no TUI) | The only in-session source for the pace line, so launch workers with `--surface terminal` if the pace line must come from the worker itself. **Orca already holds the single `statusLine` slot** in `~/.claude/settings.json` and uses it to read `rate_limits` itself. maromflow must chain to Orca's script, not replace it. |
| Hooks (`SessionStart`, `Stop`, `SessionEnd`, `StopFailure`) | **Yes** | Hook entries merge across settings files, so maromflow can add hooks without breaking Orca's. `SessionStart` gives `session_id` + `transcript_path`: this is the join key between a worker and its data. |
| Transcript JSONL | **Yes** | Format is officially internal. Locally, a `cost-state` entry with `totalCostUSD`, per-model `modelUsage` (tokens + `costUSD`) and durations is written at normal exit. Per-message `usage` must be deduped by `message.id`. |
| OpenTelemetry | **Yes, with a wiring limit** | Telemetry variables are ignored in project/local `env` blocks. They must come from user settings, `--settings`, managed settings or the process environment. maromflow does not own the command line under `orca agent launch`. |
| `result`, `rate_limit_event`, `/usage` `usage_report` | **No** (from inside the worker) | `claude -p "/usage"` as a separate process is a possible out-of-band pace read, but the `usage_report` field is documented for the Agent SDK only. |

**claude-local (Claude Code → LM Studio).** Record tokens, wall time, turns and the model ID. Locally, claude-local transcripts carry real `usage.input_tokens` / `output_tokens` values, so LM Studio does return usage that Claude Code records. Do not record the dollar cost: the `cost-state` entry shows `hasUnknownModelCost: true` with a **non-zero** `totalCostUSD`, so Claude Code applies some fallback rate. Anthropic also does not support non-Claude models behind a gateway. There is no subscription window to pace. With `ANTHROPIC_AUTH_TOKEN` set, the claude.ai subscription limits do not apply, and LM Studio sends no `anthropic-ratelimit-unified-*` headers, so `rate_limits` stays absent. Transcripts land in the same `~/.claude/projects/` tree; tell them apart by `api-request-route.provider: "customEndpoint"` or the model ID.

**Codex CLI.** For per-run tokens: `codex exec --json` emits `turn.completed.usage` (exec mode only). In the interactive TUI, the rollout JSONL under `~/.codex/sessions/YYYY/MM/DD/` stores `token_count` events. Each has cumulative `total_token_usage` and, per source, a `rate_limits` snapshot: `primary` / `secondary` windows with `used_percent`, `window_minutes`, `resets_at`. **But locally `rate_limits` was `null` in all 15 newest rollouts** (Codex Desktop, ChatGPT sign-in), so do not count on it. For limits without a session, `codex app-server` serves `account/rateLimits/read`. Codex reports no dollar cost.

**Antigravity CLI (`agy`).** It is machine-readable. A custom status line command gets JSON on stdin with a `quota` map (`remaining_fraction` / `remaining_amount`, `reset_time`, `reset_in_seconds`), `cost.total_usd` (an estimate), and `context_window` tokens. For quota without a session: the docs name `agy usage --json` (v1.5.22+); on the installed 1.4.3, `agy -p "/usage" --output-format json` works, spends no quota, and returns `command.data.groups[].buckets[]` with `window`, `remaining_fraction` and `reset_time` (verified locally). Headless `--output-format json` gives `usage`, `num_turns`, and `duration_seconds`. Hooks carry no usage. The IDE app shows quota only on its Settings page.

---

## 1. Claude Code

### 1.1 Table

| Need | Field | How to read it | Works in interactive TUI? | Reliability | Official or scraped | Source |
|---|---|---|---|---|---|---|
| Ledger: cost | `cost.total_cost_usd` (status line stdin) | Status line command; keep the last value per `session_id` | **Yes** | Estimate: "computed client-side at list price … May differ from your actual bill". Resets to $0 on `/clear`, because `/clear` starts a new session | Official | https://code.claude.com/docs/en/statusline#available-data |
| Ledger: wall time | `cost.total_duration_ms` | Same as above | **Yes** | Good. "Accumulates across resumes and doesn't include time while the session isn't running" | Official | https://code.claude.com/docs/en/statusline#available-data |
| Ledger: API time | `cost.total_api_duration_ms` | Same as above | **Yes** | Good | Official | https://code.claude.com/docs/en/statusline#available-data |
| Ledger: code churn | `cost.total_lines_added`, `cost.total_lines_removed` | Same as above | **Yes** | Good | Official | https://code.claude.com/docs/en/statusline#available-data |
| Ledger: tokens | `context_window.total_input_tokens`, `total_output_tokens`, `current_usage.*` | Status line | Yes, but **not a ledger** | These are the **current context** from the last response, not session totals. A v2.1.132 fix removed the cumulative behaviour | Official | https://code.claude.com/docs/en/statusline#context-window-fields ; CHANGELOG 2.1.132 |
| Ledger: tokens | OTel metric `claude_code.token.usage` (`type` = `input`/`output`/`cacheRead`/`cacheCreation`, plus `model`, `query_source`) | Set `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, and an OTLP endpoint in the env of the launched process. Group by `session.id` | **Yes**. The docs name interactive sessions explicitly (`query_source` `repl_main_thread`, entrypoint `cli`) | Good. Includes subagents. Default metric export every 60 s (`OTEL_METRIC_EXPORT_INTERVAL`) | Official | https://code.claude.com/docs/en/monitoring-usage#token-counter ; https://code.claude.com/docs/en/monitoring-usage#detect-retry-exhaustion |
| Ledger: cost | OTel metric `claude_code.cost.usage` (USD) | Same | **Yes** | "Cost metrics are approximations" | Official | https://code.claude.com/docs/en/monitoring-usage#cost-counter ; https://code.claude.com/docs/en/monitoring-usage#cost-monitoring |
| Ledger: per-request detail | OTel event `claude_code.api_request`: `model`, `cost_usd`, `duration_ms`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `request_status` | `OTEL_LOGS_EXPORTER=otlp`. Default log export every 5 s | **Yes** | Good. `output_tokens` can be an estimate when `request_status` is `cancelled`/`failed`. From v2.1.349 it also logs background requests (`query_source` `quota_check` etc.); filter those out | Official | https://code.claude.com/docs/en/monitoring-usage#api-request-event ; https://code.claude.com/docs/en/monitoring-usage#interpret-higher-request-and-token-counts-after-upgrading-claude-code |
| Ledger: turns | OTel event `claude_code.user_prompt` (one per prompt, `prompt.id`) | Count events per `session.id` | **Yes** | Good. Join note: skip `user_prompt` events that carry `delivery.mode` (mid-turn) | Official | https://code.claude.com/docs/en/monitoring-usage#user-prompt-event |
| Ledger: turns | Hook events `UserPromptSubmit` / `Stop` | Count firings per `session_id` | **Yes** | Good. `Stop` does not fire on user interrupt (that is `Interrupt`) or on API error (that is `StopFailure`) | Official | https://code.claude.com/docs/en/hooks#stop |
| Ledger: anything | `transcript_path` (in every hook input and in the status line JSON) | Read the JSONL file | **Yes** | **Fragile.** "The entry format is internal to Claude Code and changes between versions". Written asynchronously, so it can lag the live session | Official (path); format **not** documented | https://code.claude.com/docs/en/hooks#common-input-fields ; https://code.claude.com/docs/en/sessions#where-transcripts-are-stored |
| Ledger: tokens per request | `assistant` entries → `message.usage{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens_details.thinking_tokens, …}`, `message.model` | Read the JSONL; **dedupe by `message.id`** (one entry per content block repeats the same `usage`); add `<session>/subagents/*.jsonl` | **Yes** | Internal format. Local sample: 174 `assistant` entries, 100 distinct ids. Output token values look final (650 of 653 distinct messages > 50 tokens), but this was not checked against OTel or a `result` total | Observed locally; not documented | [Local evidence](#local-evidence-this-machine) |
| Ledger: session total cost in transcript | `type: "cost-state"` entry: `totalCostUSD`, `modelUsage{<model>: inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, thinkingTokens, webSearchRequests, costUSD}`, `totalDuration`, `totalAPIDuration`, `totalToolDuration`, `totalLinesAdded`, `totalLinesRemoved`, `hasUnknownModelCost`, `startTime` | Read the last `cost-state` line after the session ends. Restored on `--resume` / fork | **Yes** (seen in sessions started as `cli`, `orca`, `sdk-cli`, `claude-desktop`) | Format internal; written only on **normal** exit (locally present in 610 of 1 959 transcripts; 6 of 23 `cli` ones). A killed worker leaves none | Official (that totals are saved); field names observed locally only | https://code.claude.com/docs/en/agent-sdk/cost-tracking#accumulate-costs-across-multiple-calls ; [Local evidence](#local-evidence-this-machine) |
| Ledger: subagent run | `PostToolUse` on the Agent tool: `tool_response.totalTokens`, `usage`, `totalDurationMs`, `totalToolUseCount` | Hook | **Yes** | **Final request only**: "This isn't a total across the whole run". No usage for background subagents | Official | https://code.claude.com/docs/en/hooks (Agent tool `tool_response` table) |
| Ledger: full run | `result` message: `total_cost_usd`, `usage`, `modelUsage{model→inputTokens, outputTokens, cacheRead/CreationInputTokens, costUSD, costBasis…}`, `num_turns`, `duration_ms`, `duration_api_ms`, `is_error`, `subtype` | `claude -p --output-format json` / `stream-json`, or the Agent SDK | **No**: `--output-format` is "for print mode" | Good. `total_cost_usd` / `costUSD` are client-side estimates | Official | https://code.claude.com/docs/en/cli-reference#cli-flags ; https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage ; https://code.claude.com/docs/en/headless#get-structured-output |
| Pace: 5 h / weekly | `rate_limits.five_hour.used_percentage`, `.resets_at`; `rate_limits.seven_day.used_percentage`, `.resets_at` (0–100, Unix epoch seconds) | Status line command | **Yes**: this is the main pace source. Orca's own status line script forwards exactly these payloads (it drops any payload without `"rate_limits"`) | Present **only for claude.ai Pro, Max, Ultra**, and only **after the first API response**. Each window can be absent independently. A window is dropped once its `resets_at` passes. Added in **v2.1.80**. v2.1.243 fixed stale pre-reset values after an idle window reset | Official | https://code.claude.com/docs/en/statusline#rate-limit-usage ; CHANGELOG 2.1.80, 2.1.243 |
| Pace: where the numbers come from | `anthropic-ratelimit-unified-*` response headers | Internal to Claude Code; shown in the status line and `/usage` | n/a | Explains why `rate_limits` needs a first API response, and why it is absent behind non-Anthropic backends | Official (gateway guide) | https://code.claude.com/docs/en/llm-gateway-protocol#response-headers |
| Pace: human view | `/usage` (aliases `/cost`, `/stats`) shows session cost, plan usage bars, and the plan usage breakdown. `/status` shows version, model, account, connectivity | Typed by a human in the TUI | Yes, **not machine-readable** | Session dollar figure "isn't your bill" on Pro/Max/Ultra. The usage endpoint can be rate limited ("Showing last-known usage", up to 60 min old) | Official | https://code.claude.com/docs/en/commands ; https://code.claude.com/docs/en/costs#using-the-usage-command |
| Pace: out-of-band snapshot | `usage_report.rate_limits.limits[]` (`kind` e.g. `session`/`weekly_all`/`weekly_scoped`, `percent`, `resets_at` ISO 8601, `severity`, `is_active`) and `usage_report.session` totals, on the assistant message that answers a `/usage` prompt | Agent SDK (or, by inference, `claude -p "/usage" --output-format stream-json --verbose`) | Runs as a **separate process**, not inside the TUI session | **Experimental** ("its shape may change"). Needs a claude.ai credential with a known plan or the `user:profile` scope, and not usage-based billing. Machine-wide plan values, not per-session. The usage endpoint is rate limited (CHANGELOG 2.1.275: one read per minute is shared on the machine) | Official (SDK type); the `claude -p` path is inference | https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport ; https://code.claude.com/docs/en/agent-sdk/typescript#sdkassistantmessage |
| Pace: warning events | `rate_limit_event` → `rate_limit_info{status: allowed / allowed_warning / rejected, resetsAt?, utilization?, overageEnabled?…}` | stream-json / SDK | **No** (print mode / SDK only) | Emitted only when a limit is hit or warned, not on every response. No window name in the documented type | Official | https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent ; CHANGELOG 2.1.45, 2.1.295 |
| Pace: retry while limited | `system/api_retry` with `usage_limit.resets_at`, `usage_limit.rate_limit_type` (e.g. `seven_day`) | stream-json; needs `CLAUDE_CODE_RETRY_WATCHDOG`, v2.1.348+ | **No** | Narrow case | Official | https://code.claude.com/docs/en/headless#handle-api-retries |
| Pace: limit hit | Hook `StopFailure` with `error: "rate_limit"`; `Notification` matchers `quota_auto_resume_fired` / `_stale` / `_disabled` | Hook | **Yes** | A signal only, with no percentages | Official | https://code.claude.com/docs/en/hooks#stopfailure ; https://code.claude.com/docs/en/hooks#notification |
| Pace: raw endpoint | `GET https://api.anthropic.com/api/oauth/usage` with header `anthropic-beta: oauth-2025-04-20` → `five_hour` / `seven_day` `{utilization, resets_at}` | Bearer = the stored claude.ai OAuth token | Independent of the session | **Undocumented.** The official docs and CHANGELOG mention only "the usage endpoint" / "plan-usage endpoint", with no URL. Rate limited. Would mean reading the user's OAuth credential | **Scraped** (third-party crates) | e.g. https://docs.rs/crate/claude-usage/0.2.3/source/README.md ; official mentions without URL: https://code.claude.com/docs/en/costs#when-the-usage-request-fails |

### 1.2 Notes per question

**a. `result` message.**
- Fields, from the TypeScript `SDKResultMessage`: `subtype`, `duration_ms`, `duration_api_ms`, `is_error`, `num_turns`, `result`, `stop_reason`, `total_cost_usd`, `usage`, `modelUsage`, `permission_denials`, `terminal_reason`, and others.
- `ModelUsage` has `inputTokens`, `outputTokens`, `thinkingTokens?`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `webSearchRequests`, `costUSD`, `contextWindow`, `maxOutputTokens`, `canonicalModel?`, `provider?`, `costBasis?` (`list` / `managed` / `unknown`).
- Python `ResultMessage` has the same data with `model_usage`.
- It exists only in print mode or the SDK: the CLI reference says `--output-format` is "Output format for print mode".
- On `--resume`, the result reports the whole conversation's total, including earlier runs (v2.1.277+).
- Per-assistant-message `usage.output_tokens` in the stream is a placeholder taken at `message_start`. Read output tokens from the result instead.
- Sources: https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage , https://code.claude.com/docs/en/agent-sdk/typescript#modelusage , https://code.claude.com/docs/en/agent-sdk/python#resultmessage , https://code.claude.com/docs/en/agent-sdk/cost-tracking#read-output-tokens-from-the-result-message

**b. Transcript JSONL.**
- Location is documented: `~/.claude/projects/<project>/<session-id>.jsonl`. Subagent transcripts are in `<session>/subagents/`.
- The docs say "Each line is a JSON object: a message, a tool use or result, a record of a request Claude Code sent the model, or a metadata entry. The entry format is internal to Claude Code and changes between versions, so scripts that parse these files directly can break on any release."
- The docs do **not** document per-line usage fields such as `message.usage.*`.
- The docs do say session cost totals are saved to the transcript on normal exit.
- Transcripts are deleted after `cleanupPeriodDays` (default 30), so the ledger must copy data out.
- Sources: https://code.claude.com/docs/en/sessions#where-transcripts-are-stored , https://code.claude.com/docs/en/claude-directory , https://code.claude.com/docs/en/agent-sdk/cost-tracking#accumulate-costs-across-multiple-calls

**c. Status line.**
- Configure it with `statusLine: {type: "command", command, padding?, refreshInterval?}`. It can be set per session with `claude --settings <file-or-json>`.
- It runs at session start and on resume, on each new assistant message, after `/compact`, on permission-mode change, when a `rate_limits` window reaches its `resets_at`, and every `refreshInterval` seconds if set. Updates are debounced at 300 ms.
- It stays blank until the workspace trust dialog is accepted.
- It is disabled by `disableAllHooks`, unless a managed `statusLine` is set.
- Other fields: `model.id`, `session_id`, `session_name`, `prompt_id`, `transcript_path`, `version`, `workspace.*`, `prompt_cache.*` (v2.1.251+), `effort.level`, `thinking.enabled`, `fast_mode`, `exceeds_200k_tokens`, `pr.*`, `worktree.*`, and `rate_limits.spend_limit.*` (Claude apps gateway only).
- Sources: https://code.claude.com/docs/en/statusline , https://code.claude.com/docs/en/cli-reference#cli-flags

**d. Hooks.**
- Every hook input has `session_id`, `transcript_path`, `cwd`, and `hook_event_name`. `prompt_id`, `permission_mode`, and `effort` appear on some events only.
- No hook input carries session cost or token totals.
- `SessionEnd` gets `reason` (`clear`, `resume`, `logout`, `prompt_input_exit`, `other`). SessionEnd hooks share a default 1.5 s budget, so a slow ledger write needs `timeout` or `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`.
- `Stop` gets `last_assistant_message`, `background_tasks`, and `session_crons`.
- `SessionStart` on resume and `PreModelSwitch` carry only a cost **estimate** for re-sending the context (`context_tokens`, `estimated_cache_write_usd`).
- Sources: https://code.claude.com/docs/en/hooks#common-input-fields , https://code.claude.com/docs/en/hooks#sessionend , https://code.claude.com/docs/en/hooks#stop

**e. Remaining limit.** See the table above.
- The status line `rate_limits` is the only **documented, machine-readable, in-TUI** source.
- OTel has no rate-limit metric. The only related item is a background `quota_check` request that shows up in `api_request` events.
- OTel works in interactive sessions: the docs describe `repl_main_thread` "in an interactive terminal session" and the `cli` entrypoint for "interactive CLI sessions".
- Do not use the `console` exporter in a TUI. Use OTLP, with protocol `grpc`, `http/json`, or `http/protobuf`; the default is `http/protobuf` for an http(s) endpoint.
- `OTEL_RESOURCE_ATTRIBUTES` keys are added to every metric and event, so a run ID can be attached.
- Sources: https://code.claude.com/docs/en/monitoring-usage#common-configuration-variables , https://code.claude.com/docs/en/monitoring-usage#standard-attributes

**f. Agent SDK.**
- TypeScript `SDKResultMessage` and Python `ResultMessage` carry the same ledger fields as `claude -p` JSON.
- `SDKRateLimitEvent` (`type: "rate_limit_event"`) carries rate-limit status.
- `SDKUsageReport` is attached to the `/usage` reply. It is experimental, and needs SDK v0.3.273+.
- All dollar figures are client-side estimates from a price table bundled at build time.
- Sources: https://code.claude.com/docs/en/agent-sdk/typescript , https://code.claude.com/docs/en/agent-sdk/cost-tracking

**g. Interactive vs print mode.**

| Source | Interactive TUI | Print mode / SDK |
|---|---|---|
| Status line JSON (cost, durations, `rate_limits`) | Yes | No (no TUI) |
| OpenTelemetry metrics + events | Yes | Yes |
| Hooks (`transcript_path`, turn counting, `StopFailure`) | Yes | Yes |
| Transcript JSONL | Yes (internal format) | Yes |
| `result` message (`total_cost_usd`, `usage`, `modelUsage`, `num_turns`) | **No** | Yes |
| `rate_limit_event`, `api_retry` | **No** | Yes |
| `/usage` screen | Yes (human only) | `usage_report` field on the reply (experimental) |

**Practical wiring for an interactive run** (all flags and variables are documented):
1. Launch with `claude --session-id <uuid>` so maromflow knows the session ID in advance (https://code.claude.com/docs/en/cli-reference#cli-flags).
2. Add `--settings '<json>'` with a `statusLine` that tees the stdin JSON to a per-session file. If the user already has a status line, chain to it. `--settings` overrides the same key.
3. Add `OTEL_*` env variables pointing at a local OTLP receiver, with `OTEL_RESOURCE_ATTRIBUTES=maromflow.run_id=…`.
4. On session end, take the last status-line snapshot for cost and time, and sum the OTel token counters by `session.id` for tokens.
5. Note: `/clear` replaces `session_id` / `session.id` and resets cost, so one "run" can span several session IDs.

**What changes when Orca launches the worker.** Steps 1–3 assume maromflow builds the `claude` command line. Under `orca agent launch`, Orca builds it, so:
- **No `--session-id`, no `--settings`, no per-run env** unless maromflow starts `claude` itself in an Orca terminal (`orca terminal create` + `orca terminal send`) instead of `orca agent launch`. Whether `orca agent launch` can pass extra flags or env was not found in its `--help`.
- **Join by hook instead.** Hook entries "merge across files rather than replacing each other" (https://code.claude.com/docs/en/settings-reference#hooks). A maromflow `SessionStart` hook records `session_id`, `transcript_path` and `cwd`; `cwd` maps the session to the worker's worktree. A `SessionEnd` hook marks the end. `SessionEnd` hooks get a 1.5 s default budget, so the hook should only enqueue work (https://code.claude.com/docs/en/hooks#sessionend).
- **Where to install hooks and the status line.** Precedence is managed > `--settings` > project local > shared project > user (https://code.claude.com/docs/en/settings#settings-precedence). `statusLine` is a single value, so the highest file wins; hooks merge. In a git worktree, Claude Code uses `.claude/settings.local.json` "at the main checkout's root" (https://code.claude.com/docs/en/settings#where-claude-code-keeps-the-local-file-in-a-git-repository), so a local file applies to every worktree of that repo. Options: user settings (global; must keep Orca's status line working) or the main checkout's `.claude/settings.local.json` (per target repo; never committed). Either way the maromflow status line must call Orca's `~/.orca/agent-hooks/claude-statusline.sh` after it tees the JSON, or Orca loses its own usage feed.
- **OpenTelemetry needs user-level or process env.** Project and local settings drop `CLAUDE_CODE_ENABLE_TELEMETRY`, the `OTEL_*_EXPORTER` selectors and `OTEL_EXPORTER_OTLP_*_ENDPOINT` (v2.1.282+; https://code.claude.com/docs/en/settings-reference#variables-claude-code-ignores-in-env). So OTel for Orca-launched workers means user `~/.claude/settings.json` `env` (applies to every session on the machine; filter by `session.id` from the hook) or a launch path maromflow controls.
- **Lowest-risk ledger for v1:** `SessionStart` hook for the join, then at session end read the transcript's `cost-state` line (cost, per-model tokens, durations), and fall back to deduped `assistant` usage when the session was killed. **Pace line:** the last `rate_limits` snapshot from the chained status line. Limits are per account, so the freshest snapshot from any session is the account value (inference).

---

## 2. claude-local (Claude Code → LM Studio)

| Need | Field | How to read it | Works in interactive TUI? | Reliability | Official or scraped | Source |
|---|---|---|---|---|---|---|
| Ledger: tokens | Same Claude Code sources (OTel `claude_code.token.usage` / `api_request`, status line `context_window`, transcript) | As in section 1 | Yes | Claude Code takes tokens from the `usage` the server returns. **LM Studio's docs do not say** whether `/v1/messages` returns `usage`. **Locally it does:** claude-local transcripts show real `input_tokens` / `output_tokens` (e.g. 13 153 in / 134 out) and a `cost-state.modelUsage` entry keyed by the local model ID; `cache_read_input_tokens` is 0 | LM Studio docs silent; observed locally; Claude Code side official | https://lmstudio.ai/docs/developer/anthropic-compat ; https://lmstudio.ai/docs/developer/anthropic-compat/messages |
| Ledger: wall time / API time | `cost.total_duration_ms`, `cost.total_api_duration_ms`; OTel `api_request.duration_ms` | As in section 1 | Yes | Good. Provider-independent | Official | https://code.claude.com/docs/en/statusline#available-data |
| Ledger: turns | Hooks / OTel `user_prompt` | As in section 1 | Yes | Good | Official | https://code.claude.com/docs/en/hooks |
| Ledger: cost | `total_cost_usd`, `costUSD`, `cost.total_cost_usd` | n/a | Yes, but **do not record** | Cost comes from "a price table bundled at build time" and can drift when "the installed SDK version does not recognize a model". `costBasis: "unknown"` marks a model ID that matched no table. The value for an unknown model is not documented; **locally** the transcript `cost-state` has `hasUnknownModelCost: true` and a **non-zero** `totalCostUSD`, so a fallback rate is applied and the number is meaningless | Official + observed locally | https://code.claude.com/docs/en/agent-sdk/cost-tracking ; https://code.claude.com/docs/en/agent-sdk/typescript#modelusage |
| Pace | none | n/a | n/a | **No subscription limit to pace.** With a gateway credential such as `ANTHROPIC_AUTH_TOKEN` active, "the subscription's usage limits don't apply". `rate_limits` comes from `anthropic-ratelimit-unified-*` headers, which LM Studio does not send | Official | https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways ; https://code.claude.com/docs/en/llm-gateway-protocol#response-headers |

Notes:
- LM Studio added the Anthropic-compatible `POST /v1/messages` in **0.4.1** (blog dated 2026-01-30). The documented setup is `ANTHROPIC_BASE_URL=http://localhost:1234` and `ANTHROPIC_AUTH_TOKEN=lmstudio`. The docs list no limitations other than "Some models work better than others for agentic tasks". Sources: https://lmstudio.ai/docs/developer/api-changelog , https://lmstudio.ai/blog/claudecode
- LM Studio documents `usage` only for its **OpenAI-compatible** API, e.g. 0.3.18 "`stream_options.include_usage` … returns prompt and completion token usage during streaming". Nothing similar is documented for the Anthropic endpoint. Source: https://lmstudio.ai/docs/developer/api-changelog
- Always set `ANTHROPIC_AUTH_TOKEN` (or `ANTHROPIC_API_KEY`). "Setting only [`ANTHROPIC_BASE_URL`], without a gateway credential … doesn't replace the subscription … a saved claude.ai login remains the active credential". In that case the claude.ai token would be sent to the local server. Source: https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways
- Anthropic "doesn't support routing Claude Code to non-Claude models through any gateway". Treat claude-local as best effort. Source: https://code.claude.com/docs/en/llm-gateway
- Some checks still call `api.anthropic.com` directly and ignore `ANTHROPIC_BASE_URL`: the fast mode availability check and the WebFetch domain safety check. Source: https://code.claude.com/docs/en/llm-gateway-protocol
- **Record:** input/output tokens (if non-zero), wall time, API time, turns, and model ID. **Skip:** dollar cost and pace.

---

## 3. OpenAI Codex CLI

| Need | Field | How to read it | Works in interactive TUI? | Reliability | Official or scraped | Source |
|---|---|---|---|---|---|---|
| Ledger: tokens per turn | `turn.completed` → `usage{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens}` | `codex exec --json` (JSONL on stdout) | **No** (exec mode only) | Good. Per turn, so sum across turns. Event types: `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.*`, `error` | Official (docs sample) + source | https://learn.chatgpt.com/docs/non-interactive-mode (old URL https://developers.openai.com/codex/noninteractive redirects there) ; https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/exec/src/exec_events.rs#L52-L75 |
| Ledger: cumulative tokens | `token_count` event → `info.total_token_usage{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens, total_tokens}`, `info.last_token_usage`, `info.model_context_window` | Rollout JSONL `~/.codex/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDThh-mm-ss-<uuid>.jsonl`; take the last `token_count` | **Yes**: TUI sessions write rollouts, and `TokenCount` is in the persisted set | Source-only; rollout format is not a documented interface. Not written with `--ephemeral` | Source-only | https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/protocol/src/protocol.rs#L2662-L2770 ; https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/rollout/src/policy.rs#L150 ; https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/rollout/src/list.rs#L420 |
| Ledger: cost | none | n/a | n/a | Codex usage structs carry no dollar field | Source | same `exec_events.rs` / `protocol.rs` |
| Ledger: wall time, turns | none as one field | Measure wall time in the orchestrator; count `turn.completed` (exec) or `task_complete` / `turn_complete` events (rollout) | Rollout: yes | Good enough | Source-only | https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/protocol/src/protocol.rs#L1593-L1609 |
| Pace: plan windows | `token_count.rate_limits` → `primary` / `secondary` `{used_percent (can exceed 100), window_minutes, resets_at (Unix s)}`, plus `plan_type`, `credits`, `rate_limit_reached_type` | Rollout JSONL (TUI and exec) | **Yes** in source; **not observed** locally | Source-only. Identify windows by `window_minutes` (e.g. 300 = 5 h, 10080 = 7 days), not by primary/secondary position. **Locally the key is present but `null` in all 15 newest rollouts** (Codex Desktop, ChatGPT sign-in, CLI 0.179.0) | Source-only | https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/protocol/src/protocol.rs#L2772-L2824 |
| Pace: on demand | JSON-RPC `account/rateLimits/read` → `rateLimits{primary, secondary: {usedPercent, windowDurationMins, resetsAt}, planType, credits…}`, `rateLimitsByLimitId`; notification `account/rateLimits/updated`; `thread/tokenUsage/updated` | `codex app-server` (stdio JSONL; `initialize` first) | Separate process, works next to a TUI session | Official method list; schema only in source | Official (method names) + source (shape) | https://learn.chatgpt.com/docs/app-server ; https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/app-server-protocol/src/protocol/common.rs#L1541 ; https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L392 |
| Pace: human view | `/status`: "show current session configuration and token usage". Renders rows such as "5h limit" | TUI | Yes, not machine-readable | Good | Source | https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/tui/src/slash_command.rs#L127 ; https://github.com/openai/codex/blob/bfefb0f2f158c0e5e0ba4d7a20a23c41ac74432c/codex-rs/tui/src/status/rate_limits.rs#L33 |

---

## 4. Google Antigravity

| Need | Field | How to read it | Works in interactive TUI? | Reliability | Official or scraped | Source |
|---|---|---|---|---|---|---|
| Pace: quota | Status line stdin `quota` map keyed by bucket ID → `remaining_fraction` or `remaining_amount`, `reset_time`, `reset_in_seconds`, `disabled?`; plus `plan_tier` | `statusLine.command` in `~/.gemini/antigravity-cli/settings.json`. Runs on agent-state change, at most every 300 ms. 5 s timeout | **Yes** (CLI TUI) | Official, but the docs do not say when `quota` is absent or what unit `remaining_amount` uses | Official | https://antigravity.google/docs/cli/statusline/ |
| Ledger: cost | Status line `cost.total_usd`, `cost.subagent_usd`, `cost.estimated` | Same | **Yes** | "estimates based on list prices, not billed amounts". Omitted until a cost is reported | Official | https://antigravity.google/docs/cli/statusline/ |
| Ledger: tokens | Status line `context_window.total_input_tokens`, `total_output_tokens`, `current_usage` | Same | Yes | Context-window figures; the docs do not say whether they are session totals | Official | https://antigravity.google/docs/cli/statusline/ |
| Ledger: full run | Headless envelope: `status`, `duration_seconds`, `num_turns`, `usage{input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}`; per-step `usage` on `step_update` | `agy -p … --output-format json` / `stream-json` | **No** (headless) | Official. No cost field and no per-model split | Official | https://antigravity.google/docs/cli/headless/ |
| Pace: out-of-band | `agy usage --json` / `--output-format json` (one row per quota limit: group, limit, remaining, reset) | Shell command, no session (v1.5.22+) | Separate process | Official, but **no JSON schema or example** on the page. Not available with Gemini API key sign-in | Official | https://antigravity.google/docs/cli/commands/usage/ ; https://antigravity.google/docs/cli/reference/ |
| Pace: out-of-band (older CLI) | `agy -p "/usage" --output-format json` → `command.data.groups[]{name, description, buckets[]{id, name, window, remaining_fraction, reset_time}}`, plus `num_turns: 0` and zero `usage` | Shell command; works on the installed 1.4.3 | Separate process | Verified locally: exit 0, no agent turn, no quota spent. One bucket here (`window: "weekly"`, group "Gemini Models"), so a five-hour bucket may be absent per plan. `agy changelog` 1.1.11: read-only slash commands in print mode emit "a structured payload under `--output-format json`" without "starting an agent turn, spending quota" | Official (bundled changelog) + observed locally | `agy changelog` (1.1.11, 1.2.15) ; [Local evidence](#local-evidence-this-machine) |
| Pace: windows | Model groups (Gemini; Claude and GPT) "share a weekly limit and a five-hour limit". Pro/Ultra quota refreshes every five hours up to a weekly limit. Free/Plus refreshes weekly | `/usage` panel; IDE app Settings page | Human only | Limits "are subject to modification" | Official | https://antigravity.google/docs/cli/commands/usage/ ; https://antigravity.google/docs/plans/ |
| Ledger via hooks | Hook stdin: `conversationId`, `transcriptPath`, `modelName`, … | Hooks | Yes | No token, cost, or quota fields | Official | https://antigravity.google/docs/hooks/ |

The Antigravity **IDE app** has no documented machine-readable usage surface; quota is visible on its Settings page only (https://antigravity.google/docs/plans/). The **CLI** (`agy`) does have one: the status line JSON and `agy usage --json`.

---

## Open questions

1. **Transcript usage fields (Claude Code).** The docs do not define per-line usage keys, and they say the format is internal. The SDK docs say per-message `output_tokens` in the stream is a `message_start` placeholder. Locally, transcript values do not look like placeholders (650 of 653 distinct messages > 50 output tokens), and the `cost-state` line gives per-model totals at exit. Still open: whether the deduped per-message sum matches `cost-state` / OTel exactly. One controlled run can check it.
2. **`rate_limits` on Team / Enterprise seats.** The status line doc lists only Pro, Max, and Ultra. `/usage` shows plan bars for Team and Enterprise too. Whether `rate_limits` appears for those seats is not documented.
3. **Does `claude -p "/usage" --output-format stream-json --verbose` carry `usage_report`?** It is documented for the Agent SDK only. The SDK drives the same CLI, so it probably does, but this is not stated. Also check that it makes no model call (it should be a local command).
4. **One account, several sessions.** Limits are per account ("seat-based usage window … shared across all models"). So the freshest `rate_limits` snapshot from any session is probably the account value. This is inference, not documented.
5. **Unknown-model cost value.** Undocumented. Locally answered: non-zero with `hasUnknownModelCost: true`, so a fallback rate. Which rate is not known; it does not matter, because maromflow should not record it.
6. **LM Studio `usage`.** Not documented for `/v1/messages`. Locally answered through Claude Code: claude-local transcripts carry non-zero input/output tokens. Not checked: whether LM Studio's counts match the model's real tokenizer.
7. **Codex rollout stability.** The `token_count` shape is from source at one commit, not from a documented contract. OpenAI could change it. `account/rateLimits/read` is the more stable surface (listed in official docs), but its response schema is documented only in source.
8. **Codex `notify` / hooks payloads.** Not checked for usage fields.
9. **Antigravity `agy usage --json` schema and `quota` absence rules.** Not documented. The older `agy -p "/usage" --output-format json` shape was captured locally (see the table). The newer `agy usage` subcommand is not in the installed 1.4.3; its shape is unchecked.
10. **Managed OTel settings.** If an organization's managed settings lock the OTLP destination, per-launch `OTEL_*` variables may be ignored (https://code.claude.com/docs/en/monitoring-usage#how-managed-settings-lock-the-otlp-destination). Not a concern for personal plans.
11. **Orca launch options.** Can `orca agent launch` pass extra CLI flags (`--session-id`, `--settings`) or env to the agent? Its `--help` shows none. If not, maromflow either uses the hook join above or starts `claude` itself in an Orca terminal.
12. **Orca rewriting `statusLine`.** Orca keeps a `claude-statusline.installed` marker and writes the user-level `statusLine`. If maromflow edits the user-level key, Orca may overwrite it. The main checkout's `.claude/settings.local.json` avoids that file, but it then outranks Orca's user-level status line, so the chain to Orca's script is required.
13. **Codex `rate_limits: null`.** Why the local rollouts have `null` (Desktop originator, sign-in mode, or version) was not found. `account/rateLimits/read` is the fallback to test.
14. **Status line on the chat surface.** "No status line without a TUI" follows from the docs' description of the status line as part of the terminal UI. It was not tested on an Orca chat session.

---

## Local evidence (this machine)

Collected on 2026-12-20 from one Linux dev PC. Only key names, flags and counts were read: no transcript text, no tokens, no credentials. Versions: Claude Code 2.1.352, Orca 1.4.309, Codex CLI 0.179.0, Antigravity CLI (`agy`) 1.4.3.

### How Orca starts Claude Code

- `orca agent launch --agent claude [--surface chat|terminal]` starts the agent "as a chat or a terminal". The user's Chat | CLI setting picks the default. (`orca agent launch --help`)
- **Terminal surface:** Orca runs the interactive `claude` TUI in a PTY. There is no `-p`, so there is no `result` event and no `rate_limit_event` on any stream.
- **Chat surface:** Orca runs Claude Code as a structured session. Process flags seen: `--output-format stream-json --input-format stream-json --verbose --include-partial-messages --replay-user-messages --permission-prompt-tool=stdio --session-id <uuid>` (or `--resume <uuid>`), plus env `CLAUDE_CODE_ENTRYPOINT=orca`. This is the Agent SDK wire protocol, so `result` and `rate_limit_event` messages do exist. But Orca owns the process stdio, and maromflow cannot read that stream.
- `orca agent list|show|read --json` carries no tokens, cost or limit fields. The key paths are only agent, kind, state, title, workspace, entries[].text and similar.
- **Orca already uses the statusline for limits.** Orca writes a user-level `statusLine` command into `~/.claude/settings.json` that runs `~/.orca/agent-hooks/claude-statusline.sh`. That script forwards the statusline stdin payload to Orca's local hook server (`POST 127.0.0.1:<port>/statusline/claude`). It forwards only when the payload contains `"rate_limits"`, and at most once every 15 s. Consequence: Claude Code has one `statusLine` slot, and Orca holds it. If maromflow wants the statusline JSON, it must chain to Orca's script, not replace it.

### Claude Code CLI (`claude --help`, 2.1.352)

- `--output-format`, `--input-format`, `--max-budget-usd`, `--include-partial-messages`: "only works with --print".
- `--session-id <uuid>`: has no print-only note. The orchestrator can pick the session id before launch, so it knows the transcript file name: `~/.claude/projects/<project-slug>/<uuid>.jsonl`.
- The binary contains the strings `rate_limit_event`, `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `used_percentage`, `resets_at`, `utilization`, `overageStatus`.

### Claude Code transcript shape (keys only)

Sample: one recent Orca chat session, 1 390 lines.

- Many entry types, most of them internal: `assistant`, `user`, `attachment`, `system` (only `stop_hook_summary` here), `api-request`, `api-request-route`, `api-request-blob`, `call-started`, `queue-operation`, `ai-title`, `last-prompt`, `pr-link` and others. The format is not a public contract.
- `assistant.message.usage` keys: `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `cache_creation.ephemeral_5m_input_tokens`, `cache_creation.ephemeral_1h_input_tokens`, `output_tokens_details.thinking_tokens`, `server_tool_use.web_search_requests`, `server_tool_use.web_fetch_requests`, `service_tier`, `speed`, `inference_geo`, `iterations[]`.
- That sample (a session still open) has no cost, rate-limit or quota key. **No transcript has limit data.**
- **Cost totals at exit.** Across all transcripts on the machine, a `type: "cost-state"` entry appears in 610 of 1 959 files, as the last line. Keys: `totalCostUSD`, `modelUsage.<model>.{inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, thinkingTokens, webSearchRequests, costUSD}`, `totalDuration`, `totalAPIDuration`, `totalAPIDurationWithoutRetries`, `totalToolDuration`, `totalLinesAdded`, `totalLinesRemoved`, `hasUnknownModelCost`, `startTime`, `sessionId`. It is present in files with entrypoint `claude-desktop`, `orca` and `sdk-cli`, and in 6 of 23 `cli` files. This matches the docs: totals are saved on normal exit only.
- **Double-count trap:** the sample has 174 `assistant` entries but only 100 distinct `message.id` values. Claude Code writes one entry per content block, and each entry repeats the same `usage`. Dedupe by `message.id` (or `requestId`) before you sum.
- Output token values look final, not like `message_start` placeholders: across the 10 newest transcripts, 650 of 653 distinct messages have more than 50 output tokens.
- Subagent transcripts are written to a `subagents/` directory next to the session file (249 such directories here). A full ledger must add them.
- `entrypoint` values across the 40 newest transcripts: `orca` (32), `sdk-cli` (6), `cli` (1), `remote-control` (1). Use this field to tell the launch path apart.
- `api-request-route.provider` is `anthropic` for subscription sessions and `customEndpoint` for a claude-local session (see below).

### claude-local

- The `claude-local` wrapper sets `ANTHROPIC_BASE_URL=http://localhost:1234` (LM Studio), a dummy `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` and the `ANTHROPIC_DEFAULT_*_MODEL` overrides, `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. It does not set `CLAUDE_CONFIG_DIR`, so its transcripts are in the same `~/.claude/projects/` tree as subscription sessions.
- In a claude-local transcript, `message.model` is the local model id (a `google/gemma…` build here) and `api-request-route.provider` is `customEndpoint`. `usage.input_tokens` and `usage.output_tokens` have real values (for example 13 153 in / 134 out), and `cache_read_input_tokens` is 0.
- Two claude-local transcripts have a `cost-state` line: `modelUsage` is keyed by the local model ID, `hasUnknownModelCost` is `true`, and `totalCostUSD` is **non-zero**. So Claude Code prices unknown models at some fallback rate; the dollar figure is meaningless.

### Codex CLI (0.179.0)

- Rollout files: `~/.codex/sessions/**/rollout-*.jsonl`. Event types here: `session_meta`, `response_item:message`, `event_msg:task_started`, `event_msg:task_complete`, `event_msg:item_completed`, `event_msg:token_count`.
- `token_count` payload: `info.total_token_usage` and `info.last_token_usage`, each with `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`, `total_tokens`. There is also a `rate_limits` key.
- In all 15 newest rollouts on this machine, `rate_limits` is `null`. These sessions have originator "Codex Desktop" and a ChatGPT sign-in. So the rollout file is not a reliable limit source here.
- `codex exec --json` prints events to stdout as JSONL (`codex exec --help`).

### Antigravity CLI (`agy` 1.4.3)

- `agy -p "/usage" --output-format json` returned exit 0 with `status: "SUCCESS"`, `num_turns: 0` and zero tokens: it spends no quota. Shape: `command.data.groups[].buckets[]` with `id`, `name`, `window`, `remaining_fraction` (number) and `reset_time` (string). On this account there is one group, "Gemini Models", with one bucket, `window: "weekly"`.
- `agy changelog` (first-party, bundled):
  - 1.1.11: in print mode the read-only slash commands (`/usage`, `/quota`, `/credits`, `/model`, `/effort`, `/skills`) emit "a structured payload under `--output-format json` and `stream-json`" without "starting an agent turn, spending quota, or leaving a conversation behind".
  - 1.2.15: `-p "/usage"` piped and `--json` output use UTC timestamps.
  - 1.1.8: the `json`/`stream-json` usage object includes `cache_read_tokens`.
  - 1.1.21: the status line data model has a `cost` field, "the unrounded estimated cost of the current session".
  - 1.0.8: the status line shows quota usage.
- Print-mode JSON result keys: `status`, `num_turns`, `duration_seconds`, `conversation_id`, `response`, `usage.{input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}`. There is no cost key.
- Orca ships an `antigravity-hook.sh` next to its Claude and Codex hooks, so `agy` has lifecycle hooks Orca listens to.
