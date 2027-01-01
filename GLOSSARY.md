# maromflow

A personal pipeline on top of Orca that takes a ticket to a merge-ready PR. Agents do the work; the human only decides.

## Work

**Job**:
One spec with its tickets, or one standalone ticket, moving through the pipeline as one branch and one PR.
_Avoid_: task, run, pipeline item

**Ticket split**:
The tickets a Worker proposes for a spec that has none; they are created only as a Gate approved them.
_Avoid_: plan, breakdown, decomposition

**Stage**:
One step of a Job's chain (Prepare, Split for a spec without tickets, Build, Verify, Review, Publish, Watch, Exit), done by a script or by one fresh Worker.
_Avoid_: phase, step

**Worker**:
One agent session that does one Stage of one Job and then ends.
_Avoid_: helper, bot, subagent

**Stage report**:
The short record a Stage leaves on the Job's issue, from which the next Stage and a restarted maromflow pick up.
_Avoid_: handoff note, summary

**Stage result**:
The file a Worker writes at the end of its Stage; the Outbox turns it into the Stage report.
_Avoid_: output, handoff file

**Finding**:
One thing a Review wants changed before the Job may be published; the Job's branch is published only when none is open.
_Avoid_: issue, comment, remark

**Watch**:
The Stage of a Job from its pull request until that is merged or closed.
_Avoid_: monitoring, follow-up

**Round**:
One turn of Watch: all that is open on the pull request is collected, and one fix Worker deals with it.
_Avoid_: cycle, iteration

**Merge-ready**:
Of a pull request: the base is merged in where needed, CI is green for the verified commit, and no comment is open.
_Avoid_: done, finished, green

**Hold**:
A Job whose entry label was removed: it stops at the next Stage boundary and resumes there when the label returns.
_Avoid_: pause, cancel

**Event**:
A change maromflow reacts to: a label, a CI result, a review or comment, a merge conflict, a Gate answer, or the end of a Stage.
_Avoid_: trigger, signal, notification

**Slot**:
One of the places for a running Stage; the Policy says how many there are.
_Avoid_: worker pool, thread, lane

**Router**:
The maromflow process, with no LLM, that turns each Event into the next Stage of a Job.
_Avoid_: coordinator, daemon, engine, orchestrator

## Decisions

**Gate**:
A point where a Job waits for the human's answer: a business ambiguity, a repeated failure, an outbound text, or a ticket-split approval.
_Avoid_: approval, question, inbox item

**Exit notice**:
The message that a Job's PR is merge-ready; it informs and does not wait.
_Avoid_: final gate, approval request

**Outbox**:
The only path by which a Job writes outside the machine: it pushes, opens the draft PR, and sends what a Gate approved.
_Avoid_: publisher, sender, poster

## Policy

**Policy**:
The user-owned settings that say which agent and model each Stage uses, and the limits maromflow obeys.
_Avoid_: config, rules

**Repo config**:
The facts about the target repo that maromflow needs, kept in that repo and valid only once merged into its base branch.
_Avoid_: settings, project policy

**claude-local**:
The second agent: Claude Code with a model that a server on this machine runs, using no subscription.
_Avoid_: local model, LM Studio

**Override**:
A label on one Job that replaces a Policy default for that Job only.
_Avoid_: exception, flag

**Escalation**:
A Policy rule that moves a failing fix loop to a stronger model before raising a Gate.
_Avoid_: retry, fallback

## Pace

**Ledger**:
The local record of every Worker attempt: what it used, how long it took, and how it ended.
_Avoid_: log, history, cost table

**Pace line**:
The share of the weekly limit window that has passed so far; maromflow's use may run only a set margin above it.
_Avoid_: budget, quota line

**Pace stop**:
A state in which maromflow starts no new Stage because a usage limit is near; running Workers finish their Stage.
_Avoid_: pause, throttle, hold
