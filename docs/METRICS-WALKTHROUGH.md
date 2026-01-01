---
description: Step-by-step worked examples of Flowgauge's time metrics, percentiles, Monte Carlo forecasts, quality signals, engineering flow, blockers, and local Usage Equivalent cost.
---

# Metrics and forecast walkthrough

**Prerequisites:** Open Flowgauge with any dataset—the built-in sample board, a Jira comma-separated values (CSV) export, or a desktop Jira or GitHub connection—and keep [the glossary](../GLOSSARY.md#language) open for canonical terms.

**Scope:** Every date, duration, and item count below is a **hypothetical worked example** illustrating Flowgauge's rules. For governing definitions, availability gates, and defect handling, read [Metrics](METRICS.md#metric-definitions).

## Two questions the dashboard answers

Flowgauge separates two planning questions:

- **Looking back ("How has work flowed?"):** Lead Time, Cycle Time, Active Time, Wait Time, Flow Efficiency, and Throughput summarize completed work.
- **Looking forward ("When will remaining work finish?"):** The Monte Carlo forecast resamples past daily completions to forecast how many items fit in a window or when a backlog may finish.

Both measure one level of work—**delivery-level items** (stories, tasks, bugs, features). **Parent items** (Epics, Initiatives, GitHub issues with sub-issues) group children and are excluded from delivery metrics by default unless you clear **Exclude parent items (Epics)**; Jira Sub-tasks are excluded unless you clear **Exclude sub-tasks**.

## One item's five time clocks

Follow one hypothetical delivery item from creation to completion:

```mermaid
flowchart LR
    Created(["Created<br/>Jan 1"]) --> ToDo
    subgraph Lead["Lead Time: 13 days (Created to Resolved)"]
        direction LR
        ToDo["To Do<br/>4 days<br/>Jan 1–5"] --> A1
        subgraph Cycle["Cycle Time: 9 days (Commitment to Resolved)"]
            direction LR
            A1["Active work<br/>3 days<br/>Jan 5–8"] --> W1["Waiting / blocked<br/>4 days<br/>Jan 8–12"] --> A2["Active work<br/>2 days<br/>Jan 12–14"]
        end
    end
    A2 --> Done(["Resolved<br/>Jan 14"])
```

*Text equivalent (hypothetical item):* Created 2026-01-01 and sits in To Do for 4 days; Active work from 2026-01-05 to 2026-01-08 (3 days); Waiting from 2026-01-08 to 2026-01-12 (4 days); Active work from 2026-01-12 to 2026-01-14 (2 days); Resolved on 2026-01-14. Lead Time spans 2026-01-01 to 2026-01-14 (13 days); Cycle Time spans commitment on 2026-01-05 to 2026-01-14 (9 days).

| Metric | Value | Calculation |
|---|---|---|
| **Lead Time** | 13 days | Created to Resolved (full calendar wait, nights and weekends included) |
| **Cycle Time** | 9 days | Commitment (first leave of To Do) to Resolved |
| **Active Time** | 5 days | Sum of working spans (3 + 2 days) |
| **Wait Time** | 4 days | Cycle Time minus Active Time (9 − 5 days) |
| **Flow Efficiency** | ≈ 56% | Active Time divided by Cycle Time (5 ÷ 9) |

Cycle Time excludes the 4 pre-commitment days in To Do while keeping every wait after work begins, including later returns to To Do. Because `Cycle = Active + Wait`, waiting is exposed rather than hidden inside one total.

Ordered status transition history (transition CSV, live Jira, or GitHub Project) measures commitment directly. An ordinary snapshot CSV with `[CHART] Time in Status` holds only aggregate totals per status, not visit order—subtracting all recorded To Do time from Created-to-Resolved approximates Cycle Time and can read short if an item bounced back to To Do after starting. See [Metric definitions](METRICS.md#metric-definitions) for exact rules.

## Percentiles and Service Level Expectation

Delivery times are right-skewed: most items finish quickly while a few take far longer, so averages conceal tail risk. Flowgauge displays a five-percentile distribution ladder—**50th, 70th, 85th, 95th, and 98th**—and offers the upper four (**70th, 85th, 95th, and 98th**) as **Service Level Expectation (SLE)** confidence levels ([glossary](../GLOSSARY.md#language)):

- **50th percentile (median, reference only):** A coin flip—half of items take longer, so it is shown on the distribution spine but never offered as an SLE commitment.
- **70th percentile:** Better than even, yet nearly one in three items still misses.
- **85th percentile:** The default commitment line and dashboard headline ("85% of items finish within N calendar days").
- **95th and 98th percentiles:** Conservative buffers for low-risk commitments.

SLE is Cycle-only, rounded up to whole days; it never falls back to Lead Time.

## Worked Monte Carlo forecast

Flowgauge fits no bell curve. It resamples your observed daily completed counts—including zero-delivery days—across many simulated futures ([Monte Carlo sampling](METRICS.md#monte-carlo-sampling) gives the count) to answer two questions:

- **"How many by date D?"** Draws one past day per calendar day through date D and reports floored 50%, 70%, 85%, and 95% item counts.
- **"When will N items finish?"** Draws past days until completions reach N and reports 50%, 70%, 85%, and 95% finish dates rounded up to whole days.

Consider a hypothetical open parent item's finish forecast. Suppose **today is 21 January 2026**, **5 loaded children remain**, and **14 complete calendar days** of own-child history exist:

- **1 delivery every day:** Every sampled future day completes 1 child. Counting today (21 January) as day 1 of 5 calendar days, all four confidence dates land on **25 January 2026**.
- **2 deliveries every day:** Five children complete in 3 calendar days, placing all four confidence dates on **23 January 2026**.
- **Real histories with quiet days:** Zero-delivery days stay in the pool (including quiet covered days after the latest delivery), widening the gap between 50% and 95% dates. The final partially covered day—and its deliveries—is excluded so an unfinished day does not skew the sample.

A simulated future that runs past the forecast horizon counts as the slowest outcome in the forecast's percentiles, and when too many do, Flowgauge shows no forecast; [Monte Carlo sampling](METRICS.md#monte-carlo-sampling) gives the horizon and the suppression rule.

## Honest unavailability

When data cannot support a figure, Flowgauge shows an explicit unavailable state rather than a fake zero or silent fallback:

```mermaid
flowchart TB
    Start{"Ordered status transition<br/>history present?"} -->|Yes| TransGate{"≥30% of completed items<br/>have computable Cycle Time?"}
    TransGate -->|Yes| Direct["Compute Cycle, Active, Wait<br/>and Flow Efficiency directly"]
    TransGate -->|No| Unavail["Show explicit Unavailable state;<br/>never substitute Lead Time"]
    Start -->|No| Snap{"Snapshot has [CHART] Time in Status,<br/>a To Do category, and ≥30% coverage?"}
    Snap -->|Yes| Approx["Approximate from aggregate totals<br/>(later To Do parking can read short)"]
    Snap -->|No| Unavail
```

*Text equivalent (Cycle Time availability):*

1. If ordered status transition history is present, check whether at least 30% of completed items have computable Cycle Time: if yes, compute Cycle Time, Active Time, Wait Time, and Flow Efficiency directly; if no, show an explicit **Unavailable** state.
2. If no ordered transition history is present, check whether the snapshot carries `[CHART] Time in Status`, at least one To Do status, and at least 30% of completed items with computable Cycle Time: if yes, compute the aggregate approximation and note that later To Do parking can read short.
3. Otherwise, show an explicit **Unavailable** state naming the cause and next action; never silently substitute Lead Time.

See [Cycle Time availability](METRICS.md#cycle-time-availability) for full gates and Work Item Age fallback rules.

## Companion signals in brief

### Quality signals

Quality cards use the global date window and work-item filters while ignoring Issue Type so filtering to Features cannot hide bugs or pull requests. See [Quality signals](METRICS.md#quality-signals).

- **Returned:** Four items delivered in September include one that moved backward to an earlier workflow stage in August before first delivery → **1 ÷ 4 = 25%**. Leaving Done *after* delivery is **Reopened**, not Returned.
- **Bug rate:** Six bugs created in September while four items of any type were delivered in September → **6 ÷ 4 = 150%**. Distinct from bug intake share, which divides by all items created.
- **CI failures before green:** Five merged closing pull requests in September include two with a failing continuous integration (CI) commit before their first passing commit while ready for review → **2 ÷ 5 = 40%** (distinct from the DevOps Research and Assessment (DORA) change failure rate). Pull requests with no concluded checks or unfinished checks are excluded from both sides and disclosed.

### Engineering flow (GitHub)

GitHub repository and Project dashboards add three repository-level cards kept separate from work-item Lead and Cycle Time. See [Engineering flow](METRICS.md#engineering-flow).

- **Review response time:** A pull request ready Monday at 09:00 and first reviewed by a non-author human Tuesday at 09:00 is a **1-day** sample dated Tuesday; the card highlights the **85th percentile** while listing still-waiting pull requests separately.
- **Change lead time** measures each commit from committer date to the first successful production deployment of its pull request's exact merge commit, and **Deployment frequency** counts successful production deployments per week per repository without summing across repositories.

### Blocker clustering (Risk)

A blocked episode spans one stretch an item carried Jira's Impediment flag. Grouping episodes by cause (Jira label, local cause tag, or "is blocked by" link) and reading the duration **range** (shortest, median, longest) matters more than count: five 1-day blocks and one 40-day block look similar by count, yet only the 40-day block threatens delivery. Whole episodes are counted even when they started before the card's window so long blocks are never clipped.

### Desktop Usage Equivalent cost and Coach conversation

In the desktop app, **Usage** calculates **Equivalent cost** (what those tokens would cost at published application programming interface (API) list rates, not your subscription bill) locally from your Claude Code, Codex and Antigravity logs, and marks turns it cannot price honestly (such as unknown models or missing cache-write durations) explicitly **Unpriced** rather than $0; see [Local usage setup](LOCAL-USAGE-SETUP.md). The optional desktop **Coach conversation** computes every count, percentile, and forecast through Flowgauge's engine, inherits the same unavailable reasons, and flags any ungrounded number in its reply; see [Coach conversation in Privacy](PRIVACY.md#coach-conversation-desktop-app-optional).

The Usage breakdown also shows, for each Tool, the share of priced Equivalent cost on Turns that name a work item; [Usage figures](METRICS.md#usage-figures) defines that share and when it reads Unpriced.

A Codex Turn names a Project work item when its session log ties it to a recorded repository checkout with an exact job directory, or when the session’s first Turn matches the startup checkout and its exact job branch. A single Jira key in the startup branch can name a Jira item for the first Turn. A job directory can work even when the session started on `main`. A move to a different checkout, conflicting directories or a missing recorded repository can leave a Turn **Unattributed**. Older records without a decision still use the branch or folder conventions. Jira keys carry no site identity, so use the Repository filter if you work on sites with identical keys. See [the Usage file](ARCHITECTURE.md#the-usage-file) for the checkout evidence.

## Where to go next

- [Metrics](METRICS.md) — exact definitions, availability gates, and defect rules.
- [Glossary](../GLOSSARY.md#language) — canonical Flowgauge terms and synonyms to avoid.
- [Local usage setup](LOCAL-USAGE-SETUP.md) — configuring local Claude Code, Codex and Antigravity usage tracking.
- [Privacy](PRIVACY.md#coach-conversation-desktop-app-optional) — what stays local and what optional desktop features send.
