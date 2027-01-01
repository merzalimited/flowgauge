---
description: Bounded first-run walkthrough for Flowgauge Desktop — launch cleanly, explore the sample board across all four views, review workflow stages, and pick your first real data source.
---

# First run with Flowgauge Desktop

Follow this walkthrough to launch Flowgauge Desktop for the first time, load the built-in sample board, explore all four flow views, check how workflow status categories work, and pick your first real data source. Everything runs locally on your machine; no account, comma-separated values (CSV) file, or network connection is needed for this tutorial.

**Prerequisites:** Flowgauge Desktop installed on macOS, Windows, or Linux. Pre-release installer downloads are pending; until installers publish, compile and install a local bundle with [Build Flowgauge from source](BUILD-FROM-SOURCE.md).

**Scope and verification boundary:** The sample board is a synthetic team dataset whose dates shift forward in whole weeks whenever you load it, so your calendar dates will differ from the screenshot below. Start-screen controls, sample-board loading, view switching, the workflow stage editor, and the Usage view were verified in a clean supported desktop session; the live Jira and GitHub sign-in steps linked at the end match the implemented desktop client and automated tests, and pre-release installer downloads will be verified on release.

## 1. Launch Flowgauge Desktop and inspect the start screen

Open Flowgauge Desktop. On a clean start with no saved board loaded, you land on the start screen:

![Flowgauge Desktop clean start screen showing Boards and Appearance in the header, the Load sample data and Upload a Jira CSV actions, and the Connect a source panel with Jira and GitHub tabs](images/desktop-start.png)

Take a quick look at the three areas on screen:

- **Header bar:** **Boards** opens your saved offline copies once you load live sources, `No file loaded` shows the active dataset status, and the contrast icon on the far right opens **Appearance**. Unlike the browser build, the desktop header omits the web-only CSV upload button and local-only badge.
- **Hero (`Check the flow. Mind the cost.`):** **Load sample data** opens the bundled synthetic dataset, and **Upload a Jira CSV** opens a local file picker (you can also drag and drop a `.csv` file anywhere onto the window).
- **Connect a source:** Two tabs, **Jira** and **GitHub**, for connecting live boards.

## 2. Load the synthetic sample board

Click **Load sample data**.

Flowgauge loads the bundled synthetic dataset (`510` work items with full status-transition history, and `Code Review` and `Ready for Release` pre-configured as **Wait**). The header updates to show the work-item count, row count, and dataset chip (`sample-team-board.csv`), and the dashboard opens on **Now**:

![Flowgauge Desktop Now view loaded with the synthetic sample board, displaying Service Level Expectation, Lead Time, Wait Time, Cycle Time, Delivered items, Work In Progress, and the weekly Throughput bar chart](images/desktop-now.png)

## 3. Tour the four flow views

Once a board loads, a tab strip appears along the top. Use its first four tabs—**Now**, **Risk**, **Forecast**, and **Coach**—to switch between delivery questions. The **Usage** tab shows your local coding usage (step 5):

- **Now:** Headline tiles summarise **Service Level Expectation (SLE)** (85th-percentile **Cycle Time** by default), **Lead Time**, **Wait Time**, **Cycle Time**, **Delivered items**, and **Work In Progress (WIP)**, followed by **Throughput**, **Lead Time**, **Cycle Time**, quality signals, and the Cumulative Flow Diagram. Click **List items** on a scatter chart (such as **Lead Time** or **Cycle Time**)—or click a plotted point—to inspect an individual work item's lifecycle and time-in-status breakdown.
- **Risk:** Shows **Work Item Age** for unfinished work in progress against your historical **Cycle Time** percentiles, currently **Flagged** work items, **Blocker Clustering** where Flagged history exists, and **Abandoned** work over time.
- **Forecast:** Runs a **Monte Carlo forecast** resampled from historical daily completions to answer how many work items may finish by a chosen date or when a given count may finish.
- **Coach:** Displays deterministic **Findings** about the loaded board (the badge on the **Coach** tab shows how many Findings fired) alongside the **Guides** library explaining each metric. On desktop you can also start an optional **Coach conversation** with your own model key or a model server on this computer; nothing from your board is sent unless you start one (see [Coach conversation privacy](PRIVACY.md#coach-conversation-desktop-app-optional)).

Along the right side of the view strip, **By None / Type / Label** breaks charts down by work-item type or label, **Customise** reorders or hides headline tiles, and **Tools → Snapshots** freezes the current dataset and active filters under a name for later comparison.

## 4. Check workflow stages and status categories

**Cycle Time**, **Wait Time**, **Active Time**, **Flow Efficiency**, **Work Item Age**, and the Cumulative Flow Diagram all rely on mapping every workflow status to the right **Status category**: **To Do**, **Active**, **Wait**, **Done**, or **Abandoned** (defined in [Item lifecycle](../GLOSSARY.md#item-lifecycle)).

Inspect the sample board's mapping so you know what to check on your own data:

1. Open **Filters** (the funnel icon in the view strip) and choose **Edit workflow stages…**, or open **Tools** and click the categorised-status pill (`N categorised`).
2. In **Edit workflow stages**, note how working columns sit in **Active** while handoff queues (`Code Review` and `Ready for Release`) sit in **Wait**. If queue columns stay in **Active**, **Wait Time** reads low and **Flow Efficiency** reads high.
3. If you move a status to test how tiles react, click **Reset to auto-detected stages** to restore the detected mapping, then close the modal.

When you load your own Jira board, GitHub Project, or Jira CSV for the first time, Flowgauge displays an inline confirmation banner with **Looks right** and **Review setup**. If Flowgauge cannot recognise any **Done** status on resolved work items, the banner escalates to *We couldn’t recognise a Done category* and offers only **Review setup**.

## 5. Check Appearance and Usage

Before connecting real work data, check two desktop-wide panels:

- **Appearance:** Click the contrast icon in the top-right corner of the header to switch between **Dark**, **Light**, and **System** themes (plus **Omarchy** on Omarchy Linux) and to enable **Colour-blind-safe palette**. Display preferences save locally and apply to every dataset.
- **Usage:** Click the **Usage** tab in the top strip to see your local Claude Code, Codex and Antigravity **Usage** and **Equivalent cost**. The tab has three sub-views: **Overview**, **Delivery & PRs** and **Activity & Details**. Opening it the first time reads those tools' logs on this computer and, if that read succeeds and the port is free, starts a listener on `127.0.0.1:14318`; nothing is uploaded. Open **Pricing & data** and expand **Data & privacy** to change folders or pause tracking. For details, see [Set up local Claude Code, Codex and Antigravity usage](LOCAL-USAGE-SETUP.md).

## 6. Bring your own data next

You now have a working Flowgauge Desktop window and know how to read all four views and confirm status categories. Pick your next step based on where your work lives:

- **Live Jira or GitHub:** Follow [Connect Jira and GitHub](CONNECT-JIRA-GITHUB.md) to sign in, grant read-only permissions, load a board, organisation Project, or repository set, and troubleshoot connection errors.
- **Offline Jira CSV file:** Follow [Import a Jira CSV](JIRA-CSV-IMPORT.md) to export a Snapshot or Status Transition CSV file and resolve date or header checks.
- **Local artificial intelligence (AI) coding logs:** Follow [Set up local Claude Code, Codex and Antigravity usage](LOCAL-USAGE-SETUP.md) to build your local usage file, optionally recover exact Claude Code output counts, and match usage to GitHub pull requests.
- **Understand the figures and privacy model:** Read [Metrics and forecast walkthrough](METRICS-WALKTHROUGH.md) for worked examples, [Metric definitions](METRICS.md#metric-definitions) for clocks and availability gates, and [Privacy and terms](PRIVACY.md) for what stays on your device.
