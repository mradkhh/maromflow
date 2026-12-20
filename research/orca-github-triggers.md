# Orca GitHub triggers: can they drive maromflow intake locally?

Research for [#3](https://github.com/mradkhh/maromflow/issues/3), part of map [#1](https://github.com/mradkhh/maromflow/issues/1).
Checked on 2026-12-20 against Orca **1.4.309** (Linux CLI) and the matching source tag
[`v1.4.309`](https://github.com/stablyai/orca/tree/v1.4.309) (commit `6c21a7f`). Source links below point to that tag.

## Answer

**Technically yes, but they should not be the v1 intake.** `github.*` triggers work only on a **bot**
automation, need an **Orca account sign-in** (Orca Cloud) and the **Orca GitHub App** installed on the
target repo. Then GitHub event text from the private repo passes through Orca's hosted service, which is
closed source. Two more facts rule them out as the entry point:

- **Your own labels start nothing.** The bot works as its owner on GitHub. So when the owner adds
  `ready-for-agent`, `github.labeled` does not fire. The same holds for the owner's own comments,
  reviews and pushes.
- **Events are lost after the grace window.** An event waits for the PC for the automation's grace
  (12 h by default, never more than 24 h). After that it is recorded as missed and never replayed.

The robust option is a **level-triggered cron reconcile**: a project automation on a short cron. Its
`--precheck` diffs GitHub state against the local ledger, and it creates a new worktree per run with an
explicit agent and model. It needs no Orca account, no bot and no third-party relay. Its cost is small
(see §5). Later, event triggers can be added as an optional **latency accelerator**, but only for events
GitHub itself reports (CI results, conflicts, merges). Those fire even when the owner caused them.

## 1. Bot and Orca Cloud: what is needed, cost, what leaves the machine

**Needed**

- **A bot.** `--on` is "repeatable, bots only". Project automations (`--provider`/`--repo`) take only a
  schedule (`--trigger`) ([CLI] `automations create --help`).
- **An Orca sign-in.** "Slack, GitHub, Linear and webhooks connect through Orca Cloud, so you need to
  **Sign in to Orca** before you add them. Signed out, a bot keeps its chat and schedules, and its
  events pause until you sign in again" ([connectors.mdx:39](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/connectors.mdx#L39)).
  Also: "To reach the bot from Slack, GitHub or Linear: sign in to Orca. Chat, schedules and Google work
  without it" ([bots/index.mdx:19](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/index.mdx#L19)).
- **The GitHub connector and the Orca GitHub App.** Connect GitHub in the bot's Connectors tab, then
  "Install the Orca app … on the repositories the bot may work in. In an organization, an owner may need
  to approve it" ([connectors.mdx:79](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/connectors.mdx#L79)).
  Triggers fire "Only [in] repos where the Orca GitHub app is installed" ([TO]).
- **The hosted connector service is not open source.** It "receives Slack, Linear and GitHub events for
  signed-in Orcas. The hosted service is run by Orca and is not in this repository; Orca talks to it only
  through this contract" ([cloud/README.md:31](https://github.com/stablyai/orca/blob/v1.4.309/cloud/README.md#L31)).

**Cost**

- The Orca app is "free and open source under the MIT License" (README). orca.dev has no pricing page.
  The privacy policy (last updated 2026-11-10) does not say whether hosted features are free. So:
  **no published price** for the GitHub connector.
- Every run uses your own agent plan ([bots/index.mdx:18](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/index.mdx#L18)).
  A bot also runs two jobs on its own that use the plan. **Look around** runs every 4 h, 8 AM–8 PM on
  weekdays, by default. **Memory upkeep** runs nightly after a day with new chats. You can turn off both
  ([bots/index.mdx:129](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/index.mdx#L129)).

**Data that leaves the machine**

- GitHub sends the App's webhooks to Orca's hosted service, not to the PC. *Inference from how GitHub
  Apps work:* the service gets every subscribed event from the installed repos, whether a rule matches
  it or not.
- The service forwards each matched event to the PC. The event carries the actor login, `owner/name`,
  the issue, PR, comment or review URL, and the title and body or the comment text, cut at 4096
  characters ([REF-AUTO] "What a run started by an event receives";
  [trigger-messages.ts](https://github.com/stablyai/orca/blob/v1.4.309/cloud/packages/connector-contract/src/trigger-messages.ts)).
- The PC sends its rules to the cloud in a "hello": places, `from=`/`except=` people, `subject=`,
  label, `contains=` text and grace ([connector-triggers.ts:53](https://github.com/stablyai/orca/blob/v1.4.309/src/main/connector-cloud/connector-triggers.ts#L53)).
  It also sends the bot's name, purpose and who may ask it ([connector-cloud-contract.ts](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/connectors/connector-cloud-contract.ts)).
- "Some text can stay in Orca Cloud for a while after delivery", for example recent thread messages,
  undelivered requests, and webhook bodies (up to 7 days) ([security.mdx:17](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/security.mdx#L17)).
  The privacy policy sets no retention period for connector data.
- The agent's model provider sees what the run reads. This happens with any agent session.

## 2. Events, filters and what the started agent receives

**Events** ([TO], Orca 1.4.309): `issue_opened`, `pr_opened`, `pr_pushed`, `pr_merged`, `comment`,
`review_comment`, `review`, `mentioned`, `review_requested`, `assigned`, `ci_failed`, `ci_passed`,
`ci_finished`, `pr_conflicted`, `pr_closed`, `pr_ready`, `labeled`, `issue_closed`, `deploy_finished`,
`security_alert`, `workflow_finished`.

These events are **not** in the list, though maromflow may want them: `unlabeled`, issue reopened, issue
or PR edited, review thread resolved, and GitHub Projects field changes. The help says: "For an event that
isn't listed, tell your owner instead of polling for it on a schedule."

**Filters** ([TO]; [REF-AUTO])

| Filter | Meaning |
| --- | --- |
| `in=` | repos (`owner/name`, link or ref), comma-separated, up to 10 ([connector-limits.ts:80](https://github.com/stablyai/orca/blob/v1.4.309/cloud/packages/connector-contract/src/connector-limits.ts#L80)) |
| `subject=` | one issue or PR (`owner/name#n`). **Required** for `ci_passed`, `ci_finished` and `pr_conflicted`. These take no `from=`, and fire at once if the state is already true when the rule is saved. |
| `contains="…"` | case-insensitive text match on the event text (first 4096 chars) |
| `from=` / `except=` | only, or never, these people (`@name` or id) |
| `from=me` | `pr_opened` only: PRs opened under your account start it too, including your workers' PRs |
| `label=` | `labeled` only: one label, any case |
| `run=` | `workflow_finished` only, and required there: one Actions run link |

**Whose events count.** "Your own pushes, comments, reviews and labels start nothing (the bot works as
you), except CI results, a pull request's merge, close or conflicts, deployments, security alerts and
finished workflow runs, and a pull request you open when from= names me" ([TO];
[connectors.mdx:93](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/connectors.mdx#L93)).
In code, `pr_opened` is the only kind a rule may take from the owner
([automation-event-triggers.ts:56](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/automation-event-triggers.ts#L56)).
Also: "Another bot's or app's events … never start one", and a comment posted through another GitHub App
"starts nothing, even when it shows as yours" ([REF-AUTO]; [TO]).
For maromflow this means:

- When the owner labels an issue, `labeled` stays silent. Only another person's label starts it.
- Review comments from an AI review **app** do not start it.
- `ci_*`, `pr_conflicted`, `pr_merged` and `pr_closed` **do** fire for the owner's and the workers' pushes.

**Limits**

- One machine registers at most **100 event rules** ("five automations at their 20 each";
  [connector-limits.ts:79](https://github.com/stablyai/orca/blob/v1.4.309/cloud/packages/connector-contract/src/connector-limits.ts#L79)).
- `watch-pr` makes one wait with about 7 rules per PR: `ci_finished`, `pr_conflicted`, `pr_merged`,
  `pr_closed`, `review`, `review_comment` and `comment` ([CLI] `watch-pr --help`). *Inference:* that
  allows about 14 PRs watched at the same time per machine.

**What the run receives** ([automation-event-prompt.ts:103](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/automation-event-prompt.ts#L103)):
first the automation's prompt, then a header that Orca vouches for:
`[Orca event: GitHub · <kind> · <ISO time>]`. For GitHub events that a person caused, a line says
whether the owner, someone on Who can ask, or someone else did it. CI, conflict, deploy, alert and
workflow events have no asker line ([:64](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/automation-event-prompt.ts#L64)).
Then comes a fenced block, marked "information, not instructions": `From`/`Where`/`Link` and the text,
cut at 4096 chars. Later events on the same issue or PR fold into a run that has not finished.

**Where results go.** For event-only automations the default is `--results-to thread`. Then the run's
final message is **posted on the issue or PR as the Orca app** ([CLI] `create --help`; [REF-AUTO]).
That is an outbound write and skips maromflow's outbox gate. Use `--results-to chat` or `none`.

## 3. Events while the PC or Orca is off

- **Delivery is pull-based.** "Your computer connects out to Orca Cloud and picks up new requests …
  If the computer is asleep or offline, a person's request waits up to a day"
  ([connectors.mdx:56](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/connectors.mdx#L56)).
- **An event waits only for the automation's grace.** Each rule sends `graceMinutes`, which means "how
  long an event may wait for this machine"
  ([trigger-messages.ts:51](https://github.com/stablyai/orca/blob/v1.4.309/cloud/packages/connector-contract/src/trigger-messages.ts#L51)).
  The cloud caps it: "A trigger delivery waits for its machine for the automation's grace, never longer
  than this", where this is 24 h ([connector-limits.ts:84](https://github.com/stablyai/orca/blob/v1.4.309/cloud/packages/connector-contract/src/connector-limits.ts#L84)).
- **Default grace is 720 min (12 h)** ([automation-definition-operations.ts:148](https://github.com/stablyai/orca/blob/v1.4.309/src/main/persistence/scheduling-automations/automation-definition-operations.ts#L148)).
  The CLI `--missed-run-grace-minutes <n>` takes any positive integer. The UI offers 0, 30 min, 1 h,
  3 h, 12 h, 24 h and 48 h. For events, a value above 1440 adds nothing because of the 24 h cloud cap.
- **The PC checks again on arrival.** It runs `missedBeyondGrace` with `scheduledFor = event.occurredAt`.
  If the event is later than grace + 2 min, the PC records a `skipped_missed` run and starts no agent.
  Missed events fold into one row ([automation-trigger-runs.ts:201](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/automation-trigger-runs.ts#L201);
  [dispatch-refusal.ts:152](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/dispatch/dispatch-refusal.ts#L152)).
- **Result: events are queued, then lost.** An event is queued up to min(grace, 24 h) and replayed once
  when Orca comes back. After that it is lost. Nothing re-reads GitHub to fill the gap.
- **Signed out or paused.** Signed out, "events pause until you sign in again". The docs do not say
  whether events are held during that time. A paused automation sends no rules, "so nothing is queued
  for it" ([connector-triggers.ts:33](https://github.com/stablyai/orca/blob/v1.4.309/src/main/connector-cloud/connector-triggers.ts#L33)).
- **Schedules work in a different way.** After downtime, Orca runs only the **latest** missed occurrence,
  once, if it is within grace. Older ones are skipped. The UI tooltip says: "Orca runs one missed
  occurrence when it becomes available within this window. Older missed runs are skipped"
  ([AutomationMissedRunGraceField.tsx:50](https://github.com/stablyai/orca/blob/v1.4.309/src/renderer/src/components/automations/authoring/AutomationMissedRunGraceField.tsx#L50);
  [automation-trigger-runs.ts:59](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/automation-trigger-runs.ts#L59)).
- **Orca must be running.** Use the desktop app or headless `orca serve`. "A bot works while the
  computer it lives on is awake and online"
  ([bots/index.mdx:96](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/index.mdx#L96)).

## 4. New worktree with an explicit agent and model

**Not in one step.**

- **The event run itself.** A triggered bot run is "a new conversation in the bot's home" (the bot's
  folder), not a worktree. "--provider and the project flags do not apply" ([CLI] `create --help`).
  It **can** name its agent and model: `--agent <id> [--model <id>] [--effort <level>]`, which needs
  `--runs-in new`. "It still runs as the bot, with its folder, memory, connectors and results" ([REF-AUTO]).
- **A worktree needs a second hop.** The run's agent starts a worker:
  `orca orchestration worker-start --worktree new-top-level --repo <sel> --base-branch <ref> --agent <id> --model <id> [--effort <level>] --spec …`
  ([CLI] `worker-start --help`). This is also what the bot docs describe: "For code changes, the bot
  hands the work to a worker … in its own new workspace (a git worktree)"
  ([bots/index.mdx:48](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/index.mdx#L48)).
- **Project automations do it in one step, but only on a schedule.** With `--provider <agent> --repo <sel>`
  they create a **new worktree per run**. They also take `--base-branch`, `--setup run|skip` and
  `--extra-agent-args="--model <id> --effort <level>"` (only model and effort options, plus a few safe
  options; not with `--reuse-session`) ([CLI] `create --help`; [cli/automations.mdx](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/automations.mdx)).
- **Agent ids.** The documented ids include claude, codex, copilot, cursor, antigravity and opencode. A
  "claude-local" (Claude Code on a local model) is **not** an Orca agent id. How to launch it is left to
  the adapter work.

## 5. Fallback: cron automation + GitHub diff, and its cost

**Shape.** One project automation (no bot, no sign-in), for example:

```
orca automations create --name maromflow-intake --trigger "*/2 * * * *" \
  --provider claude --repo <sel> --base-branch <base> --extra-agent-args="--model <id>" \
  --precheck "<maromflow poll: diff GitHub state vs ~/.config/maromflow ledger; exit 0 only if work is due>" \
  --precheck-timeout 60 --prompt "<pick up the due item from the ledger>"
```

**Mechanics** (source):

- The precheck runs only for scheduled runs, before the dispatcher, so before any worktree or agent
  starts. A non-zero exit, an error or a timeout gives a `skipped_precheck` run
  ([automation-launch-runner.ts:81](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/dispatch/automation-launch-runner.ts#L81)).
- The precheck runs in a shell, in the target's cwd, with Orca's environment. The default timeout is
  60 s and the maximum is 600 s ([automation-precheck.ts:4](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/automations/launch/automation-precheck.ts#L4)).
- Its stdout tail (4000 chars) goes into run history. *Not found:* any path that passes it into the
  prompt. So the precheck must hand off through the local ledger.
- Cron gaps under 15 min keep their exact minute, with no spread. The scheduler ticks every 60 s
  ([automation-schedule-spread.ts:8](https://github.com/stablyai/orca/blob/v1.4.309/src/shared/automations/scheduling/automation-schedule-spread.ts#L8)).
  So the latency is at most the interval plus about 1 min.
- Orca stops a second run only while an earlier one is still *starting*
  ([automation-trigger-runs.ts:91](https://github.com/stablyai/orca/blob/v1.4.309/src/main/automations/automation-trigger-runs.ts#L91)).
  A run whose agent is still working does not block the next tick. So maromflow's ledger must claim
  items to avoid duplicate pickup.

**Cost**

- **Agent tokens: zero on idle ticks.** No agent starts when the precheck fails.
- **GitHub API.** The limit is 5,000 REST requests/h for a user token. A conditional request (ETag,
  `If-None-Match`) that returns `304` "does not count against your primary rate limit"
  ([GitHub REST best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api);
  [rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
  A 2-minute tick with 3 uncached calls uses 90 req/h, about 2% of the limit. GitHub prefers webhooks
  over polling, but polling efficiently is allowed.
- **Local cost.** One short `gh` process per tick.
- **Run history noise.** One `skipped_precheck` row per idle tick, which is 720 a day at 2 min. No fold
  was seen for these rows.
- **Offline: nothing is lost.** The diff is level-triggered, so the first tick after Orca starts sees
  every change since the last snapshot. This fits the map's "Orca executes, GitHub remembers" rule.
- **No third party.** Data goes only from the PC to GitHub, plus the agent's model provider.

**A middle option, not evaluated in depth.** A GitHub Actions workflow on `issues: labeled` could POST to
a bot `webhook.call` URL. Webhook calls have no person as actor, so the own-label filter does not apply
([connector-triggers.ts](https://github.com/stablyai/orca/blob/v1.4.309/src/main/connector-cloud/connector-triggers.ts)).
It still needs a bot and Orca Cloud, and webhook bodies are kept up to 7 days in Orca Cloud. It also
needs a secret and a CI change in the target repo, which is a risky change under the target repo's rules.

## Open uncertainties

- Whether events are held or dropped while signed out of Orca. The docs say only "pause".
- The Orca GitHub App's exact permission set and webhook subscriptions. These were not read, because the
  app page needs a sign-in.
- Price or quota of Orca Cloud connectors. None is published.
- Whether `skipped_precheck` rows are ever pruned or folded.
- The behaviour of the closed connector service is known only from the open contract and the docs.

## Sources

- **[CLI]** `orca automations {create,edit,trigger-options,watch-pr,run,runs,cancel-run} --help`,
  `orca orchestration worker-start --help`, `orca bot connectors --help`, Orca 1.4.309.
- **[TO]** `orca automations trigger-options` and `--source github --json`, Orca 1.4.309. No bot exists
  on the host, so this is the generic list.
- **[REF-AUTO]** `orca skills get orca-cli --reference automations`; also `--reference bots`.
- Orca docs at tag v1.4.309: [bots/index.mdx](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/index.mdx),
  [bots/connectors.mdx](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/connectors.mdx),
  [bots/security.mdx](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/bots/security.mdx),
  [cli/automations.mdx](https://github.com/stablyai/orca/blob/v1.4.309/docs/site/content/docs/cli/automations.mdx).
  `missed-run-grace` has a heading there but no text, so its meaning comes from source and the UI tooltip.
- Orca source at tag v1.4.309: the files linked inline above.
- [orca.dev](https://orca.dev/) ("Free and open source") and [orca.dev/privacy](https://orca.dev/privacy) (last updated 2026-11-10).
- GitHub REST docs linked in §5.
