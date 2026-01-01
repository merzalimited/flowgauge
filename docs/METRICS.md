---
description: How Flowgauge computes flow, quality, engineering flow, parent-item, blocker, and usage metrics, including inputs, availability, and scope.
---

# Metrics

Reference for Flowgauge's clocks, cohorts, availability gates, and exclusions. See [GLOSSARY.md](../GLOSSARY.md) for canonical terms and [Unavailable data](#unavailable-data) for missing-data rules.

## Metric definitions

Work-item clocks follow Kanban definitions.

| Metric | Definition | Availability & notes |
|---|---|---|
| **Lead Time** | `Resolved − Created` (fallback: Status Category Changed). Equal dates = `0`. | Completion before Created = null (never negative/zero/floored): excluded, blank export cell, explained in item detail, counted by completed-before-created notice. |
| **Cycle Time** | First leave of To Do continuously to delivery (later returns, parking, waits included). | Transition history wins. Snapshot comma-separated values (CSV) file approximates `(end − Created) − To Do time`, needing `[CHART] Time in Status` and ≥1 To Do status (else unavailable, never Lead Time); may understate with later To Do parking. |
| **Wait Time** | Median of per-item `Cycle Time − Active Time` (Wait columns + mid-flow To Do). | Optimistically low on transition imports until Wait columns are categorised (tooltip discloses). |
| **Active Time** | Sum of Active-category time. | Excludes items with Active or total [status-time defects](#status-time-defects). |
| **Flow Efficiency** | `Active Time ÷ Cycle Time`. | Optimistically high until Wait columns are categorised (tooltip discloses). All-zero Cycle Times show an unavailable tile pointing to workflow stages, status history, categorising In Progress statuses, transitions, or widening filters. |

**One-minute export-rounding allowance:** Jira exports Created/Resolved to the minute and status times to the millisecond, so To Do totals can exceed elapsed time by up to `1 minute` (`60,000 ms` passes; `1 ms` more fails). Exclusion follows discrepancy size alone (timezone shifts or date-only exports over 1 minute still count as inconsistent):

- **Cycle Time & Work Item Age:** `elapsed − To Do` in `[-1 min, 0]` becomes `0` and counts in series and availability numerator (Cycle Time's zero-count line discloses it reads dates and To Do time, not zero recorded time). Below `-1 min` is inconsistent (no figure, counted, disclosed; points to checking Jira dates/history or desktop transition import, promising no exact figure).
- **Flow Efficiency & Wait Time:** Aggregate and trend drop `Cycle Time = 0` items (including allowance zeros) before comparing Active Time—neither counted nor inconsistent. For `Cycle Time > 0`, Active `≤ Cycle + 1 min` clamps to 100%; further above excludes the item from Flow Efficiency as inconsistent (while Cycle gate is open) and gives `0` wait in Wait Time.
- **Disclosure:** Allowance note names the affected figure in Cycle Time footnotes/unavailable states and on the Flow Efficiency tile.

### Status-time defects

Applies only to snapshot `[CHART] Time in Status` values; transition timelines are exempt. Checks run in strict order (first failure wins):

| Order | Check | Rule | Export notice |
|---|---|---|---|
| 1 | **Unreadable** | Stored value `> 10 years` of 365.25 days (`315,576,000,000 ms`, inclusive), or non-finite sum (sized for agile teams/solo developers, not claiming longer times cannot exist). | Unreadable time-in-status |
| 2 | **Negative** | Any finite negative duration per status, even if hidden in the total. | Negative time-in-status |
| 3 | **Conflicting per status** | Single stored value `> span + 1 day` (`86,400,000 ms`, inclusive), where `span = max(Updated, Resolved, Status Category Changed) − Created`. | Contradictory time-in-status |
| 4 | **Conflicting total** | Only when all statuses pass 1–3: total across all statuses `> span + 1 day` (applies to every category; total cannot isolate the bad status). | Contradictory time-in-status |

**Scope & 1-minute interaction:** Assessed only on rows with both Created and Updated (missing either skips checks 3–4, keeps figures, never called verified); never uses today's date. Reversed dates (`span < 0`) cap values at `1 day − reversal`, so reversal `> 1 day` rejects every value including `0`. The 1-day bound is not verification: it absorbs minute rounding, timezone shifts, and date-only end dates (midnight), leaving 3–24h errors unflagged and rejecting date-only end dates only on 25-hour daylight saving time (DST) days. Passing and unassessed rows still face the 1-minute checks (e.g., a 10-day item with 2 To Do + 9 Active days totals 11 days, passes the 1-day limit, keeps an 8-day Cycle Time, leaves Flow Efficiency, and counts as `0` wait).

**Impact by surface** (bell notices fire export-wide regardless of date range, stating recorded times and dates disagree without blaming either side, and advising checking Jira dates/history and re-exporting):

| Surface | Effect & disclosure |
|---|---|
| **Cycle Time** | To Do/total defect removes Cycle Time, availability numerator, and downstream figures (never floored/zeroed/Lead Time); Active/Wait negatives leave Cycle Time alone. Footnote/unavailable state separates unreadable, negative, conflicting, and conflicting-total counts from inconsistent records. |
| **Active, Flow Efficiency, Wait** | Active/total defect removes Active Time and excludes the item from Flow Efficiency, Wait Time, and trends (never summed/clamped/zeroed). Tiles report excluded count, reason, and action; while Cycle Time is available, Wait Time shows a dash if all delivered items are excluded. |
| **Work Item Age** | To Do/total defect removes commitment age; falls back to calendar age from Created. Disclosed in Aging footnote, talking points, flagged list, Coach age-basis reporting, and item detail. |
| **Item detail & inferred backlog** | Defective values (and all values on a conflicting-total item) display as dashes with one note per reason (transition times always display) and leave status totals so corrupt cells cannot alter inferred backlog or column order (statuses with no valid durations are never inferred as backlog). |

### Cycle Time availability

- **Gate:** ≥30% of completed items need computable Cycle Time, or Cycle Time degrades to unavailable (never Lead Time).
- **Aging Work In Progress:** `commitment → now` (never active-only dwell), with global Cycle Time bands under the 30% gate. Below gate, bands vanish (never Lead Time); chart plots items and states reason/action for global selection, while Coach omits bands. In-progress items without a commitment signal—no time-in-status, inconsistent record (`To Do > (now − Created) + 1 min`; within 1 min = `0`), To Do/total defect, or `[CHART]` data with no To Do status—plot as grey **calendar age** dots from Created.
- **Service Level Expectation (SLE):** Cycle-only: `ceil(percentile(cycleTimes, selectedConfidence))`, same series and 30% gate. Whole days even when Cycle Time shows hours (positive `<1 day` reads "1 day", disclosed). Unavailable below gate; SLE confidence never alters Lead/Cycle Time p85 headlines or arrows.
- **Commitment clock:** First leave of To Do continuously to delivery; later returns, parking, waits, Blocked, Review, and queues stay inside Cycle Time.

### Parent items

Reads the full loaded dataset (ignores filters, date windows, parent toggle, and forecast settings), grouping direct links from **Loaded children** (delivery-level items only; no parents, child splits, or recursion; source completeness unknown).

| Measure | Definition & rules |
|---|---|
| **Loaded child progress** | Done, in progress, not started counts, plus cancelled/unknown separately (cancellation wins; Done needs current Done category and completion rule—reopened children stay unfinished). |
| **Parent lead time** | Delivered parent with all loaded children delivered: `last child first delivery − first child commitment` in calendar days (parent Created/closure unused). |
| **Parent age** | Open parent with unfinished loaded children: `now − first child commitment` (waits included). Open parent with all loaded children delivered prompts status/completeness check and keeps `Days since first loaded child started` without Parent age or comparison. |
| **Comparison & latest move** | Descriptive shortest-to-longest Parent lead time across finished loaded parents with usable history (with sample count). Latest child status change tracks the latest transition (post-delivery moves included; never substitutes Updated; does not prove activity). |
| **Parent finish forecast** | Open parent with ≥2 unfinished loaded children and own-child history (default ≥14 complete days, ≥6 retained deliveries; quiet days kept, partial final day dropped): 50/70/85/95% chance dates for loaded scope (assumes unchanged scope/conditions; not parent closure or portfolio commitment). |

**Unavailability:** Clocks need valid transition history per noncancelled loaded child and a transition per commitment (`Created` and `[CHART] Time in Status` never supply starts; current To Do child with empty valid history is valid not-started work). Cancelled/unknown children, Done parent with unfinished children, missing parent rows, duplicate IDs, or invalid/reversed/future timestamps make timing/forecasts unavailable with reason and action. Zero remaining children prompts status/completeness check; one remaining child points to item age.

### Blocker Clustering

Groups **blocked episodes** (stretches carrying Jira's Flagged mark, add to remove; open episodes capped at completion/read) touching the card window (default 30 days, independent of global date filter, delivered items included) by cause:

- **Whole episodes & range:** Window selects episodes without clipping duration (footer counts pre-window starts). Each cause shows shortest, median, and longest clear time beside count and total blocked days, distinguishing many short blocks from one long block.
- **Causes (many-to-many):** Source labels, local **Cause tags** (keyed to item + flag start, saved locally with dataset/snapshots, never written back), and **Dependencies** from pull-time Jira "is blocked by" links. Flagged is not a cause; unattributed episodes sit in "no cause recorded", never status.
- **Blocking tickets & live history:** Ranks blocking tickets by affected blocked days (disclosing pull-time snapshot limits and absent unbrowsable tickets; unavailable without links). Needs live desktop Jira Flagged history; CSVs carry only current Flagged state, so the card states unavailability and points to the desktop app.

### Usage figures

Desktop Usage parses local Claude Code, Codex and Antigravity transcripts into content-free **Turns** (deduplicated per request/response ID). Its delivered cohort honours [Delivery unit](#delivery-unit).

| Measure | Definition & rules |
|---|---|
| **Equivalent cost** | List-price application programming interface (API) cost from shipped price tables (Anthropic for Claude Code; OpenAI for Codex; Google for Gemini models in Antigravity, and Anthropic for Claude models run through it) at the Turn's local-day **Price epoch** (Claude Code cache writes price by 5-minute/1-hour time-to-live (TTL); Codex cache writes cost nothing; Gemini implicit caching has no write charge). Every priced Antigravity Turn is a lower bound: its log does not say whether the output count includes thinking tokens, which Google and Anthropic bill as output, never records Gemini 3.8 Flash cache storage, and records no cache writes for Claude models. List-price equivalence, never actual spend. |
| **Cost with a named work item** | Per Tool, selected priced Equivalent cost on Turns naming a work item divided by all selected priced Equivalent cost. Naming does not require a loaded board or delivery. Unpriced Turns are excluded; missing prices or token counts can move the share either way. A Tool with no priced Turns is Unpriced; a priced zero total has no share. |
| **Price epoch** | Effective-dated model price row active until the next row; historic Turns keep their local day's epoch. |
| **Unpriced** | Turn excluded from Equivalent cost with reason disclosed (tokens still count; never zero): unknown model or an Antigravity model id with no published rate, pre-first-epoch date, Codex auto-review before serving-model disclosure, Claude Code cache write lacking duration, another tool, or incomplete prompt counts making long-context pricing ambiguous. |
| **Priced merge cohort** | Merged pull requests (PRs) in selected local-day range with matched, priced usage under repo, Tool, and Branch filters (matched Turns up to exact merge, including pre-range; excludes all-unpriced PRs; includes priced zeros). Needs **≥5 priced PRs** for summary: interpolated median (p50) and p85, mean (`total ÷ count`), total, count, and top-three share (`top 3 ÷ total`, unavailable at zero total). Partially priced PRs (missing output/cache counts or unpriced Turns) make median, p85, mean, and total lower bounds and can shift shares. |
| **Cache hit ratio** | `Cache read ÷ (input + Cache read + 5-minute Cache write + 1-hour Cache write)`. |
| **Unattributed** | Bucket for Turns lacking recorded repo, branch, or subagent type; kept and counted, never dropped. |

## Quality signals

**Shared selection:** All five signals use the global date window, work-item filters, and delivery-unit exclusion, ignoring Issue Type filter and per-chart overrides.

| Signal | Formula / scope | Window clock |
|---|---|---|
| **Returned** | Delivered items with an earlier-stage move before first delivery `÷` delivered items. | Delivery date |
| **Bug rate** | Bug-typed items Created `÷` delivered items `× 100` (can exceed 100%). | Created / delivery |
| **Review rounds** | Distinct merged closing PRs linked to selected issues (per-PR list, no average). | PR merge date |
| **Reverts** | Distinct merged PRs reverting a merged closing PR linked to selected issues (no rate). | Reverting PR merge |
| **CI failures before green** | Merged PRs with ≥1 failed commit before first ready pass `÷` counted PRs. | PR merge date |

- **Delivered-cohort coverage (Returned & Bug rate):** Never shortens cohort; zero deliveries = unavailable (not `0%`). Missing completion dates on potential in-window deliveries or missing Created dates on known deliveries block both (fix Jira dates or reload Project/history).
- **Returned:** Workflow order defines backward; pre-window moves count once per item; same-stage moves excluded; post-delivery Done exit is **Reopened**. Missing/malformed/partial transitions or unknown stage = unavailable; observed zero = `0%`.
- **Bug rate:** Recognises Bug, Defect, and Incident (native issue type overrides GitHub label fallback). Pre-window items delivered in-window enter only denominator. Distinct from failure-demand intake share (denominator: all Created items). Needs known type on potential intake and Created date on known bugs; zero bugs with sound denominator = `0%`.
- **Review rounds:**
  - *GitHub count:* Each non-author human change request counts once (two reviewers on one version = `2`; approved with none = `0`). Bots, author's own, pending, deleted-account, and dismissed change requests (`DISMISSED` hides prior state) excluded.
  - *Description override:* Valid `Review:` line wins—either `Review: rounds=<n>` (`n ≥ 0`, rounds sent back) or a structured pass-summary `Review:` line (`rounds ≥ 1`, reviewer passes). Invalid lines are ignored with a note beside GitHub's count if present, else unavailable.
  - *Unavailable (never zero/commit proxy):* Missing/capped/unreadable closing references block the whole list; per-PR unavailability covers unloaded repos (or Project repos with no items), absent/unavailable review reads, PRs beyond newest 200 or absent, `>30` reviews, unknown author, or pre-feature Snapshots. Empty selection prompts clearing filters; zero merges prompts widening window.
- **Reverts:** Merged cross-referencing PRs with `Reverts <owner>/<repo>#<n>` (or `Reverts #<n>` in same repo), or titled `Revert "` without a `Reverts` line naming another target—regardless of target merge date. Refused/capped references or pre-revert Snapshots = unavailable. Never needs Checks, Actions, or Commit statuses permissions.
- **CI failures before green** (CI: continuous integration; not the DevOps Research and Assessment (DORA) change failure rate; failing without passing while ready counts as failure):
  - *Reporters:* All check runs, commit statuses, and Actions runs count. Fallback checks every commit/reporter; Actions route checks merged commit first, expanding only if a non-Actions reporter posted by merge. Status `failure`/`error` = red, `success` = pass, `pending` = unfinished, other = unreadable; multiple red reporters on one commit count once.
  - *Merge bound:* Post-merge check runs/statuses add neither red nor green, except post-merge re-run jobs placed in the merge-time attempt by [GitHub Project read](ARCHITECTURE.md#the-desktop-github-project-read). A `pending` status at merge takes its first later result (unfinished without one).
  - *Commit order:* Without another reporter, ordered by earliest run time then run ID (never commit time); with one, PR commit list with run-only commits (force-pushed/pre-PR) inserted by earliest run. Re-runs on one commit count once; force-pushed commits count via branch runs; pre-PR runs count only if in PR commit list or followed by a later run.
  - *Witness:* Passes end the count only inside a ready-for-review interval or on the merged commit (draft/pre-PR passes do not unless on merged commit). Runs/check runs witness by start time; statuses by post time (draft-started status posted while ready witnesses, unlike a run).
  - *Disclosed-exception denominator:* PRs with no check/status concluded while ready or unfinished checks/statuses (including `pending` before first witnessed green) leave both sides and are disclosed by count. Other missing verdicts (unreadable, capped, force-pushed beyond read, budget spent, none read, still reading) make the rate unavailable while rows keep reasons (spent budget names auto-retry/manual reload). Accounts lacking Checks or Commit statuses read make the rate unavailable and are named.
  - *Blind spots:* Pre-PR overwritten commits, runs lists lacking earlier commits, and reporters seen only before the merged commit go unseen; force-pushed overwritten commits without Actions runs go unseen (force-pushed PRs with no Actions run plus another reporter are withheld); on fallback (no Actions read), failed-to-start workflows leave no check run, re-running a draft check after ready can witness as first pass, and another branch's run on the same commit can inject foreign red/green. See [GitHub Project read](ARCHITECTURE.md#the-desktop-github-project-read).

## Engineering flow

Measures loaded repositories or repositories holding a GitHub Project's items (read after merged PRs), counting all observed repo activity whether linked to Project items or not.

- **Scope & selector:** Combined repo loads pool **Review response time** and **Change lead time**; **Deployment frequency** never pools. Projects show one repo at a time across all three cards via a shared selector (hidden for one repo).
- **Shared budget:** 300 API requests per read shared across review and deployment reads.
- **Headline & comparison (Review response time & Change lead time):** Headline is **p85**. Comparisons bucket samples daily from first timed sample to cutoff day (earlier of read instant and range end; cutoff day dropped as partial, empty days = `0`) and compare p85 of last `N` complete days vs prior `N` (`N` = 14 or 28). Null comparisons keep the distribution and state the cause in strict order: `periods` (`<2N` complete days) → `samples` (`<8` samples in either window) → `zero-baseline` (earlier p85 = `0`).
- **Unavailable (never zero):** Pre-feature Snapshots, in-progress reads, and failed repo reads (missing Deployments permission, access error, read failure, request cap, spent budget with reset) contribute no records and give next actions; multi-repo cards footnote unread repos.
- **Work-item isolation:** Ignores work-item filters and never feeds Lead Time, Cycle Time, Throughput, Monte Carlo, or forecasts. Keep canonical names ([glossary](../GLOSSARY.md#language)).

### Review response time

Uses [GitHub repository read](ARCHITECTURE.md#the-desktop-github-repository-read) evidence.

- **Clock & sample:** `first review − ready` in days, dated by first review (real `0` is a sample). Starts at ready (open or first draft exit; later draft returns stay inside) and ends at first submitted review by a non-author human (excludes bots, author's own, pending, deleted-account reviews, comments; ordinary-user automation counts as a person).
- **Classification (first match wins):** 1. Not timed (draft history capped/unreadable, reviews capped, unknown author) → 2. Draft (no ready instant) → 3. Responded while draft (first review before ready, not timed) → 4. Sample → 5. Still waiting (open, no review; stock `read instant − ready`, outside distribution) → 6. Closed/merged without review (dated by closure).
- **Window & limits:** Filters samples (first review) and closed-without-review (closure); still waiting ignores range (like [open backlog](#quality-date-windows)); drafts, responded-while-draft, not-timed are undated. Capped at newest 200 PRs (disclosing from when). No figure without read repos or timed PRs in range.

### Change lead time

Uses [GitHub repository read](ARCHITECTURE.md#the-desktop-github-repository-read) evidence.

- **Clock & sample:** One sample per commit of a traced PR: `deployment − commit` in days, dated by deployment (real `0` is a sample). Runs from committer date to earliest `SUCCESS` of the production deployment on the exact merge commit at/after merge (`production_environment` flag or `production`, any case). Commits dated after deployment are excluded and counted, never zeroed.
- **Caveats:** Exact merge commit only—later deployments shipping multiple merges leave earlier merges untimed (partial coverage can differ either way, footnoted). Committer date is not work start and rebasing resets it so rebased commits read shorter (footnoted; never "reads low").
- **Trace order (first match wins):** 1. Outside deployment history (capped list, merge predates oldest read) → 2. Statuses capped (`>20` statuses on merge commit's production deployment) → 3. Traced (`SUCCESS` at/after merge) → 4. Awaiting (merged after latest production success, never while a capped deployment lacks success; stock `read instant − merge`, outside distribution) → 5. Untraced (all others, including repos without production deployments).
- **Window & limits:** Filters traced PRs by deployment, others by merge; awaiting ignores range. Limits: newest 300 deployments (3 pages), newest 300 closed PRs by creation (older PRs unread even if merged later), first 20 statuses/deployment, commits for newest 100 traced PRs (latest merge first) up to 250 commits each (`≥250` capped, refused/empty unreadable, beyond 100 unread; none timed/substituted). Capped lists state from when; no figure without timed commits or production deployments.

### Deployment frequency

DORA deployment frequency per service: successful production deployments per local week (starting Monday), per repository.

- **Rule & span:** Each production deployment with earliest `SUCCESS` in span counts once; redeploys count separately; failed or `>20`-status capped deployments are excluded (capped counted in footnote). Span ends at `min(range end, read instant)`. Uncapped reads start at selected start or oldest deployment creation date (earlier empty weeks = `0`); capped reads start at `max(selected start, oldest deployment creation date)`. Empty weeks gap-fill to `0`; partial end weeks (starting after Monday or ending before week's end) fade and name counted days.
- **Capped caveat & no pooling:** On capped reads, every week is an observed count that may be incomplete because an older deployment can succeed later (disclosed in footnote, records, tooltips). Never summed, averaged, or medianed across repos; multi-repo views show one repo at a time and footnote other members' gaps.
- **Limits & unavailable order (first match wins):** Newest 300 deployments, first 20 statuses each. Unavailable: missing/failed read → no production deployments → Snapshot missing success dates (reload) → range after read → range before oldest read deployment (uncapped with no start, or capped).

## Weekly figures are counted per day

Every weekly/daily figure is a daily rate × period length (`7` in week mode, `1` in day mode); weeks group days for display only.

| Rule | Behavior |
|---|---|
| **Covered days** | Starts at `max(FROM moved to next midnight if mid-day, earliest unfiltered sample day)` so quiet days after `FROM` = `0`. Ends at cutoff day start (unfinished day dropped); clock-change days = 1 day. [Monte Carlo sampling](#monte-carlo-sampling) uses its own coverage. |
| **Comparisons** | Last `N` complete days vs prior `N` (`N` = `14` or `28`, default `14`); needs `2N` days plus metric floors. Covers Lead/Cycle/Wait Time, Flow Efficiency, Work In Progress (WIP) arrows; Throughput rates; failure-demand and SLE breach detectors; Review response time and Change lead time. |
| **Throughput tile** | Average completions over covered days per period; `<1` period shows dash and reason. |
| **Demand vs capability** | Arrivals and deliveries per day over the comparison window clamped at first covered day (quiet days = `0` both sides; copy names window in days). |
| **Partial periods** | Throughput, Bug cadence, Abandoned, and Monte Carlo weekly strip fade partial end weeks with counted-day tooltips; Throughput median excludes them (Monte Carlo sampling unchanged). |
| **Moving average** | Optional Throughput line (off by default): completions in `N` whole days ending at each bar's last covered day, scaled per period (`N` = `7`, `14`, `21`, or `28`, default `14`; no point until `N` days covered). Under the Type breakdown it counts only the shown types. |

## Metric-affecting rules

### Unavailable data

Every chart, key performance indicator (KPI) tile, and card states why a figure is unavailable and what unlocks it. Flowgauge never silently substitutes another metric (such as Lead Time for Cycle Time) or zero for missing, unreadable, or below-gate data.

### Monte Carlo sampling

Samples observed daily throughput on a fixed daily basis without parametric fitting. Its sampling window applies only to Monte Carlo forecasts—never the Throughput KPI or chart. [The worked Monte Carlo forecast](METRICS-WALKTHROUGH.md#worked-monte-carlo-forecast) applies this sampling to an example.

- **Simulated futures:** Each forecast replays the sampled history `10,000` times (`MC_SIM_COUNT` in `src/script/10-monte-carlo.js`). The dashboard forecasts, the parent finish forecast and the Coach forecast tools all use it.
- **Horizon:** A simulated future runs at most `1,000` days (`MC_HORIZON_DAYS` in `src/script/10-monte-carlo.js`). "How many by date" refuses a date past the horizon and asks for a nearer one (`src/script/19a-mc-results.js`). "When will N finish" counts a future still unfinished at the horizon as the slowest outcome in its percentiles, and returns no date for a percentile that falls among those futures (`calculateMonteCarloWhen`); its chart plots only the finished futures and states the unfinished share.
- **Suppression:** When fewer than half of the simulated futures finish within the horizon, "When will N finish" returns no forecast at all (`calculateMonteCarloWhen`).

### Per-chart date windows

A per-chart date override changes only that chart. Headline KPIs, Quality signals, and Aging percentile bands keep the global selection.

### Quality date windows

Bug flow uses the global date window. Open backlog snapshot and "Open now" count current stock independently of the date window.

### Breakdown

Splits scatter dots and, under Type, Throughput bars. Percentile bands and histograms pool the visible selection; dashed markers show percentiles. Throughput stacks one segment per shown type, and its median and moving average count only the shown types; a Label breakdown leaves it unsplit. The Throughput tiles keep every type, and the Monte Carlo forecast follows its own group picker, never the chips. `Combined | Split` defaults to Combined, changes only scatter layout, and keeps the same pooling rule.

### Abandoned and discarded work

Not-delivered work splits by commitment: **Abandoned** crossed commitment; **Discarded** did not. Both stay in the cancellation group for completion decisions. Reported strictly as counts and shares—no tile, Coach finding, list, or item panel shows time or age at abandonment or a distribution of one, even as unavailable. The Abandoned tile shows count, share of committed work, trend, and composition; item detail shows the cancellation date.

### Delivery unit

Counts one work-item level using the source's type hierarchy:

- **Parent items** (Jira Epics, Initiatives; GitHub Epics and issues with sub-issues) are excluded by default; turning off **Exclude parent items (Epics)** is the only way to include them. Also governs Usage's delivered cohort.
- **Child splits** (Jira Sub-task, Subtask; Jira Task is a counted work item; GitHub defines no child splits) are excluded by default unless **Exclude sub-tasks** is turned off. Only restored Snapshots saved with tasks excluded keep the older task-name exclusion.
