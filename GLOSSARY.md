---
description: Definitions for the work-item, flow, and coding-usage terms used throughout Flowgauge.
---

# Flowgauge glossary

Flowgauge turns Jira and GitHub work-item data into Kanban flow metrics and delivery forecasts, and local Claude Code, Codex and Antigravity Usage into Equivalent cost. This glossary defines the canonical name for each concept and the synonyms to avoid.

## Language

### Flow metrics

**Lead Time**:
Calendar time from when a work item was created to when it was delivered, nights and weekends included ([Metric definitions](docs/METRICS.md#metric-definitions)).
_Avoid_: Cycle Time (a different, usually shorter measure), turnaround.

**Cycle Time**:
Continuous calendar time from commitment to delivery, including nights, weekends, and mid-flow waits ([Metric definitions](docs/METRICS.md#metric-definitions)).
_Avoid_: Lead Time, time-to-done.

**Wait Time**:
In-process time an item spent waiting rather than being worked ([Metric definitions](docs/METRICS.md#metric-definitions)).
_Avoid_: Queue Time (reserve "queue" for the board column, not the metric), idle time.

**Active Time**:
Time an item spent in hands-on-work columns ([Metric definitions](docs/METRICS.md#metric-definitions)).
_Avoid_: Touch Time.

**Flow Efficiency**:
Share of Cycle Time that was Active rather than waiting ([Metric definitions](docs/METRICS.md#metric-definitions)).
_Avoid_: utilisation, busyness.

**Throughput**:
Count of work items delivered per unit of time, never story points—counted per calendar day and scaled per week or day ([Weekly figures](docs/METRICS.md#weekly-figures-are-counted-per-day)).
_Avoid_: velocity, points per sprint.

**Moving average**:
Optional Throughput chart line showing completions over the last N whole days ending at each bar, scaled per week or day ([Weekly figures](docs/METRICS.md#weekly-figures-are-counted-per-day)).
_Avoid_: rolling average, trailing average.

**Iteration**:
Fixed planning period of one to four weeks used as the forecast's "Plan around N items" horizon.
_Avoid_: sprint (Scrum's name for it; it stays only where it names Jira's Sprint field or Scrum itself).

**Work In Progress (WIP)**:
Items that have crossed commitment and are not yet delivered.
_Avoid_: backlog (the backlog is not-yet-started work), open tickets.

**Work Item Age**:
How long an unfinished item has been in progress so far, measured from commitment to now ([Cycle Time availability](docs/METRICS.md#cycle-time-availability)).
_Avoid_: Cycle Time (age is for unfinished items, Cycle Time for finished ones), dwell.

**Epics**:
The Now view of parent work and its direct loaded children. The finish forecast estimates when the loaded children will finish given the epic’s own delivery history. Scope changes in the Epic Inspector rerun the simulation for that epic without changing the list or child counts ([Parent items](docs/METRICS.md#parent-items)).
_Avoid_: parent closure forecast, portfolio commitment.

**Loaded child**:
A delivery-level work item directly linked to a parent in the full loaded dataset, excluding parents and child splits and unaffected by filters ([Parent items](docs/METRICS.md#parent-items)).
_Avoid_: all children (source completeness is unknown), descendant (links are not followed recursively).

**Parent lead time**:
Calendar time for a delivered parent whose loaded children are all delivered, from first loaded-child commitment to last loaded-child first delivery ([Parent items](docs/METRICS.md#parent-items)).
_Avoid_: Lead Time (the ordinary work-item measure starts at Created), time to parent closure.

**Parent age**:
Calendar time from first loaded-child commitment to now (waits included) for an open parent with unfinished loaded children ([Parent items](docs/METRICS.md#parent-items)).
_Avoid_: inactive time, time since last work, Cycle Time.

**Service Level Expectation (SLE)**:
Probabilistic delivery expectation ("we expect to finish within N days, X% of the time"), computed from Cycle Time only ([Cycle Time availability](docs/METRICS.md#cycle-time-availability)).
_Avoid_: SLA (service level agreement: a contractual guarantee, not a probabilistic expectation), deadline, target.

**Monte Carlo forecast**:
Probabilistic delivery forecast built by empirically sampling historical daily throughput ([Monte Carlo sampling](docs/METRICS.md#monte-carlo-sampling)).
_Avoid_: estimate, velocity forecast, parametric forecast.

### Item lifecycle

**Status category**:
The bucket every status maps to: To Do, Active, Wait, Done, or Abandoned.
_Avoid_: column (a column is one status, a category groups several), swimlane, stage (a stage is one ordered status in the workflow definition).

**Commitment**:
The moment an item first leaves To Do and work begins; starts the Cycle Time clock ([Cycle Time availability](docs/METRICS.md#cycle-time-availability)).
_Avoid_: start date, sprint start.

**Time in status**:
Total duration an item has spent sitting in one workflow status ([Status-time defects](docs/METRICS.md#status-time-defects)).
_Avoid_: dwell, dwell time.

**Abandoned**:
A not-delivered item that crossed commitment before being dropped ([Abandoned and discarded work](docs/METRICS.md#abandoned-and-discarded-work)).
_Avoid_: cancelled, discarded (discarded is the healthy opposite).

**Discarded**:
A not-delivered item filtered out before crossing commitment ([Abandoned and discarded work](docs/METRICS.md#abandoned-and-discarded-work)).
_Avoid_: abandoned, cancelled.

**Reopened**:
A delivered item that later left a Done status ([Quality signals](docs/METRICS.md#quality-signals)).
_Avoid_: reworked, bounced, regression.

**Returned**:
Share of items delivered in the window that moved to an earlier configured workflow stage before first delivery ([Quality signals](docs/METRICS.md#quality-signals)).
_Avoid_: Reopened as a synonym (it is a delivered item leaving Done, counted separately).

**Bug rate**:
Bug-typed work items created in the window divided by all work items delivered in that window; can exceed 100% ([Quality signals](docs/METRICS.md#quality-signals)).
_Avoid_: bug intake share (its denominator is all work items created in the window).

**Review rounds**:
Count of change requests sent back by non-author human reviewers on each merged closing pull request in the window, or a structured `Review:` override in the pull request description ([Quality signals](docs/METRICS.md#quality-signals)).
_Avoid_: commit count, average rounds across pull requests.

**Review response time**:
Time from when a pull request became ready for review (at open or first draft exit) to its first submitted review by a non-author human ([Review response time](docs/METRICS.md#review-response-time)).
_Avoid_: pickup time, review time, Lead Time or Cycle Time of a pull request.

**Change lead time**:
Time from a commit's committer date to the first successful production deployment of its pull request's exact merge commit ([Change lead time](docs/METRICS.md#change-lead-time)).
_Avoid_: deployment lead time, Lead Time or Cycle Time of a pull request.

**Deployment frequency**:
Count of successful production deployments of one repository per local week (starting Monday), never summed or averaged across repositories ([Deployment frequency](docs/METRICS.md#deployment-frequency)).
_Avoid_: release frequency, deploys per day, throughput of deployments.

**Revert**:
A merged pull request in the window that undoes a merged closing pull request linked to selected issues, identified by a `Reverts` line or standard revert title ([Quality signals](docs/METRICS.md#quality-signals)).
_Avoid_: rollback, a revert rate (there is no denominator).

**CI failures before green**:
Share of counted merged pull requests in the window where continuous integration failed on at least one commit before first passing while ready for review ([Quality signals](docs/METRICS.md#quality-signals)).
_Avoid_: change failure rate (the DevOps Research and Assessment, DORA, measure of failures in production), build failure rate.

**Work item**:
The counted unit of delivery on the board—such as a story, task, bug, or feature—excluding parent items and child splits by default ([Delivery unit](docs/METRICS.md#delivery-unit)).
_Avoid_: card (a card is the work item's position on a board, not the item itself), ticket.

**Work item type level**:
Where a type sits in its source's hierarchy—parent, work item, child split, defect, or unknown—governing default delivery-unit exclusions ([Delivery unit](docs/METRICS.md#delivery-unit)).
_Avoid_: hierarchy level, issue level, tier.

**Card**:
A work item's current position on a board: one Status and one Workstream.
_Avoid_: work item as a synonym (the work item is the underlying issue; the card is where it sits).

### Data and ingest

**Snapshot import**:
A comma-separated values (CSV) export where each row reflects one work item's current state without transition history ([Jira CSV import](docs/JIRA-CSV-IMPORT.md)).
_Avoid_: export, dump.

**Transition import**:
A data source carrying each work item's ordered status-change history.
_Avoid_: audit log, event log.

**`[CHART] Time in Status`**:
Optional Jira export field holding per-status duration totals rather than a transition timeline ([Metric definitions](docs/METRICS.md#metric-definitions), [Jira CSV import](docs/JIRA-CSV-IMPORT.md)).
_Avoid_: changelog (the changelog is the timeline; this field is totals only).

**Flagged**:
An impediment mark showing an item is blocked, independent of its workflow stage ([Blocker Clustering](docs/METRICS.md#blocker-clustering)).
_Avoid_: blocked status, blocked column (blocked is a flag, never a status or column).

**Blocked episode**:
One stretch during which an item carried the Flagged mark, from add to remove (or capped at completion or read time if still open) ([Blocker Clustering](docs/METRICS.md#blocker-clustering)).
_Avoid_: blocked item, blocked ticket as a synonym (an item can have several episodes).

**Blocker Clustering**:
Grouping whole blocked episodes over a window by cause to compare shortest, median, and longest clear times alongside count and total blocked days ([Blocker Clustering](docs/METRICS.md#blocker-clustering)).
_Avoid_: blocker triage, currently blocked list (those are the "right now" view, a different question).

**Cause tag**:
A short local phrase added to one blocked episode in Flowgauge to record why it was blocked; stored with the dataset and snapshots, never written back to the source ([Blocker Clustering](docs/METRICS.md#blocker-clustering)).
_Avoid_: label (a label belongs to the source, on the item, for every episode of that item).

**Dependency**:
A blocked episode attributed to a Jira "is blocked by" link read at pull time, never inferred from a label or tag ([Blocker Clustering](docs/METRICS.md#blocker-clustering)).
_Avoid_: blocker as a synonym for the linked ticket in prose (say "blocking ticket").

### Coach

**Coach**:
The fourth tab, deterministic and keyless everywhere: board-specific Findings plus a Guides library.
_Avoid_: AI coach, assistant (the model layer is the Coach conversation, not the Coach).

**Finding**:
One detector's verdict on a named pattern in the dashboard's computed metrics, carrying severity, evidence, plain-language meaning, and usual first move.
_Avoid_: insight, alert, recommendation (the move is worded as the usual first move, never an instruction).

**Guide**:
A plain-language reference article in the Coach library explaining a metric or control rather than any specific board.
_Avoid_: help page, tooltip, card (a card is a Finding's explanation text).

**Coach conversation**:
Desktop-only conversation with a user-configured model that calls Flowgauge's metric tools so every figure comes from the engine; nothing from your board leaves the machine unless you start it.
_Avoid_: chatbot, narrator, BYOK (bring your own key) as user-facing words.

### Build and usage

**Brand**:
A build-time input producing a branded artifact (name, logo, colours, default connector, and default status mappings); omitting it reproduces standard Flowgauge byte for byte.
_Avoid_: theme, skin, white-label (a Brand is compiled into the artifact at build time, not a runtime toggle).

**Usage**:
A person's local token consumption parsed from Claude Code, Codex and Antigravity transcripts into a content-free usage file, one row per Turn ([Local usage setup](docs/LOCAL-USAGE-SETUP.md)).
_Avoid_: cost as a synonym (Usage is token volume; Equivalent cost is the price derived from it).

**Turn**:
One deduplicated row in the usage file per request or response identifier, by model and token class ([Usage figures](docs/METRICS.md#usage-figures), [Local usage setup](docs/LOCAL-USAGE-SETUP.md)).
_Avoid_: message, request (a transcript can repeat one request's usage across several lines; a Turn is still counted once).

**Cache read**:
Token class for prompt tokens served from an existing prompt cache, priced at the cache-read rate ([Usage figures](docs/METRICS.md#usage-figures)).
_Avoid_: cached tokens (ambiguous between this and Cache write).

**Cache write**:
Token class for tokens creating or extending a prompt cache, priced by 5-minute or 1-hour time-to-live for Claude Code, free for Codex, and with no write charge for Gemini models in Antigravity ([Usage figures](docs/METRICS.md#usage-figures)).
_Avoid_: cache creation, cached tokens (ambiguous between this and Cache read).

**Equivalent cost**:
List-price application programming interface (API) cost derived from the runtime's shipped price table for the Turn's local day; unknown models show Unpriced, never zero ([Usage figures](docs/METRICS.md#usage-figures)).
_Avoid_: cost, price, spend (all read as what a person actually pays; this is explicitly not that).

**Priced merge cohort**:
Merged pull requests in the selected local-day range with matched, priced usage under active filters, summarised once at least five priced pull requests exist ([Usage figures](docs/METRICS.md#usage-figures)).

**Price epoch**:
One effective-dated row of a model's list prices; each Turn is priced by the epoch active on its local calendar day ([Usage figures](docs/METRICS.md#usage-figures)).
_Avoid_: price version, current price (an old epoch still prices the Turns dated inside it).

**Unpriced**:
A Turn excluded from Equivalent cost with its reason shown (for example, unknown model, pre-epoch date, or missing cache duration); its tokens still count ([Usage figures](docs/METRICS.md#usage-figures)).
_Avoid_: free, zero cost (an unpriced Turn has no cost figure, not a cost of zero).

**Cache hit ratio**:
Share of prompt tokens served from cache: `Cache read ÷ (input + Cache read + 5-minute Cache write + 1-hour Cache write)` ([Usage figures](docs/METRICS.md#usage-figures)).
_Avoid_: cache hit rate as a published metric (Anthropic publishes no such ratio).

**Unattributed**:
The group for Turns lacking a recorded repository, branch, or subagent type in grouped tables or rankings; always kept and counted, never dropped ([Usage figures](docs/METRICS.md#usage-figures)).
_Avoid_: unknown, other (the value was never recorded; the Turn does not belong to some other group).
