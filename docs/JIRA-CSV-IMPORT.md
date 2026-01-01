---
description: Export a Jira CSV, load it locally in Flowgauge, check workflow stage categories, and recover from common export issues.
---

# Import a Jira CSV

Use this guide to export work items from Jira as a comma-separated values (CSV) file, load them locally in Flowgauge, and verify your workflow categories and dates. All parsing and metric calculations run on your device; no Jira data is uploaded.

## Starting state and prerequisites

- **Flowgauge open**: open the Flowgauge Desktop start screen and choose **Upload a Jira CSV** (or drag and drop a `.csv` file onto the window). You can also upload a CSV in the [hosted web demo](https://app.flowgauge.app) without installing the desktop app.
- **English Jira headers**: export with English column names (`Issue key`, `Issue Type`, `Status`, `Status Category`, `Created`, `Resolved`, `Updated`, `Status Category Changed`).
- **Supported date formats**: use English three-letter month names (Jira's default `dd/MMM/yy`) or ISO 8601 (`YYYY-MM-DD`). Numeric slash dates also load, with a confirmation toggle when ambiguous.

## Choose an export shape

Flowgauge detects the export shape automatically from the header row:

- **Snapshot export (one row per work item)**: Jira's **Filters → your filter → Export → Export Excel CSV (all fields)**. Unlocks Lead Time, Throughput, Work In Progress (WIP), and Monte Carlo forecasts. When the optional installed-app field `[CHART] Time in Status` (`Custom field ([CHART] Time in Status)`) is present, Flowgauge also approximates Cycle Time, Wait Time, Active Time, and Flow Efficiency. Because Jira exports numeric status IDs with no name legend, Flowgauge automatically names only Jira's five reserved default-workflow IDs (`1` Open, `3` In Progress, `4` Reopened, `5` Resolved, `6` Closed). Custom statuses (`10000+`) show by ID until categorised; if one unnamed ID holds the largest total time and appears on at least 95% of completed items with status times, Flowgauge labels it `To Do (inferred)`.
- **Status Transition export (one row per status change)**: detected from headers `Status Transition.from`, `Status Transition.to`, and `Status Transition.date` (such as Jira Cloud for Sheets or Excel's Status Transition export). Name-keyed transitions take precedence over `[CHART] Time in Status` and unlock Cycle Time, Wait Time, Active Time, Flow Efficiency, and Reopened counts directly from chronology.

## Step-by-step import

1. **Export from Jira.**
   For a Snapshot import, use **Filters → your filter → Export → Export Excel CSV (all fields)**. For a Status Transition import, confirm the export includes `Status Transition.from`, `Status Transition.to`, and `Status Transition.date`.
2. **Upload the CSV locally.**
   Choose **Upload a Jira CSV** on the start screen (or in the header on the hosted web demo) and pick your file, or drag and drop the `.csv` file onto the window. Flowgauge caches your latest upload in local storage (`localStorage`) so reloading restores it. Press **Forget** on the start screen's reload prompt—or clear site storage—to delete the cached copy.
3. **Review workflow and stage categories.**
   Open the workflow stage editor to check how each status maps to **To Do**, **Active**, **Wait**, **Done**, or **Abandoned**.
   - On a **Status Transition** import, mark queue columns (such as Code Review or Ready for Release) as **Wait**; otherwise Wait Time reads low and Flow Efficiency reads high.
   - On a **`[CHART] Time in Status`** snapshot with custom numeric IDs (`10000+`), verify any `To Do (inferred)` label and categorise the remaining IDs.
4. **Resolve ambiguous slash dates if prompted.**
   When numeric slash dates are all `12` or lower (for example `05/06`) or mix day-first and month-first values, use the banner's **`M/d`** vs **`d/M`** toggle. Flowgauge saves your choice with the cached CSV; re-exporting with `dd/MMM/yy` or ISO dates removes ambiguity.

## Captured fields reference

| Field or header | What Flowgauge reads | Notes |
|---|---|---|
| `Issue key`, `Issue Key`, `Key` | Work-item key | Trimmed and grouped on transition imports |
| `Summary`, `Issue Type` / `Type`, `Status`, `Status Category`, `Resolution`, `Priority`, `Assignee`, `Reporter`, `Project key` / `Project name` | Work-item metadata | Core classification and filter dimensions |
| `Created`, `Resolved`, `Updated`, `Status Category Changed` | Lifecycle timestamps | `Resolved` ends Lead Time, falling back to `Status Category Changed`; transition first-Done wins |
| `Labels`, `Component` | Multi-value tags | Repeated columns are combined |
| `Sprint` | Sprint membership | Repeated `Sprint` columns are combined (`Custom field (Sprint)` is not mapped unless exported as `Sprint`) |
| `Flagged`, `Custom field (Flagged)` | Current blocked state | Matches `Impediment` (case-insensitive); current state only, not historical episodes |
| `Parent key` → key-valued `Parent` → `Custom field (Epic Link)` → `Epic Link` | Parent-item key | Checked in this order; numeric internal `Parent` IDs are skipped, and the parent need not be in the file |
| `Custom field ([CHART] Time in Status)` or `Status Transition.from`, `.to`, `.date` | Status timing | Transitions take precedence over `[CHART] Time in Status` |
| **Story Points** | **Not captured** | Deliberately excluded; flow metrics count work items, never story points |

## Refusal, error, and advisory states

| Condition | What Flowgauge does | How to recover |
|---|---|---|
| Unreadable file or zero usable issues | Refuses upload and keeps the current dataset (or empty start screen) | Verify the file is valid CSV with a header row and at least one issue, then retry |
| Non-English column headers | Shows the header-recognition banner (`Created`, `Status Category`, `Issue Type` empty) | Switch Jira's export language to English and re-export |
| Localized month names in dates | Shows the date-parse banner for unreadable dates | Re-export using English three-letter months (`dd/MMM/yy`) or ISO dates |
| Missing `[CHART] Time in Status` and no transition columns | Shows Cycle, Wait, Active, and Flow Efficiency as **Unavailable**; Lead Time, Throughput, WIP, and forecasts still work | Export a Status Transition CSV, add `[CHART] Time in Status`, or use desktop live Jira connect |
| Time-in-Status defects (>10 years, negative, or contradicting `Created`–latest date beyond 1 day) | Excludes affected items from impacted timing metrics (never floored or zeroed) and raises notification-tray advisories | Check item dates and status history in Jira, then re-export or switch to Status Transitions |
| Non-blocking advisories (malformed rows, partial transitions, multi-project, left-censored, Scrum board, bulk migration, timezone shift, degenerate all-active board) | Loads the file and surfaces advisories in the banner or notification tray | Filter by project or date window, inspect timezone shifts, or—for an all-active transition board—use **Review setup** in the stage editor to categorise Done |

## Where to go next

- [Metric definitions](METRICS.md#metric-definitions) gives the clocks, cohorts, and availability rules for every flow metric.
- [Status-time defects](METRICS.md#status-time-defects) explains the 10-year ceiling, negative-duration checks, and date-contradiction rules.
- [Privacy](PRIVACY.md) explains `localStorage` caching and how to clear data on a shared machine.
- [Flowgauge glossary](../GLOSSARY.md) defines Snapshot import, Transition import, Status category, Flagged, and flow terms.
