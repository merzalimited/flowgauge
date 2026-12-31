---
description: Free, open-source desktop app for team delivery flow metrics, Monte Carlo forecasts, and local Claude Code, Codex and Antigravity Equivalent cost.
---

# Flowgauge™

**Flowgauge Desktop** is a free, open-source desktop app created by **Zain Gulel** for analysing how
software teams deliver work. Connect a live Jira Cloud board, a GitHub organisation Project, one or
more GitHub repositories, or a Jira comma-separated values (CSV) export to measure Throughput, Lead
Time, Cycle Time, Wait Time, and Work Item Age where the source supports them, while calculating the
[Equivalent cost](docs/METRICS.md#usage-figures) of local Claude Code, Codex and Antigravity usage. Seeing
delivery flow alongside local artificial intelligence (AI) coding Usage lets you check whether shorter Cycle Time or higher
Throughput came with rising Equivalent cost per repository, branch, or merged pull request.

To explore the dashboard in your browser with a sample team board, open the hosted
[web demo](https://app.flowgauge.app) — no account needed. Your own Jira CSV exports, live Jira Cloud
boards, GitHub Projects and repositories, offline board copies, Coach conversations, and local Usage are
in Flowgauge Desktop. [Report a bug or share feedback](mailto:support@flowgauge.app?subject=Flowgauge%20feedback).

## Download and availability

Public Flowgauge Desktop installer downloads are not yet published. The first public release will
ship for **Linux** (`.deb` and `.AppImage` packages, free for personal and commercial use), ahead of
macOS and Windows installers; verified download links and checksums will be added here once the
first release publishes.

You can build Flowgauge Desktop from source today on **Linux**, **macOS**, or **Windows**:
[Build Flowgauge from source](docs/BUILD-FROM-SOURCE.md) gives the prerequisites, the build
commands, how to install an unsigned local build, and troubleshooting.

## Inside Flowgauge Desktop

Every screenshot below is reproducible and was captured from the bundled synthetic sample board
(`fixtures/jira_demo_showcase.csv`) and the stubbed desktop Usage fixture
(`fixtures/usage-view/runtimes.jsonl`).

### Start screen

Connect a live Jira Cloud board, GitHub organisation Project, or GitHub repositories under
**Connect a source**, or start immediately with **Load sample data** or **Upload a Jira CSV**.

![Flowgauge Desktop start screen showing Load sample data, Upload a Jira CSV, and Connect a source for Jira and GitHub](docs/images/desktop-start.png)

### Now

See how work is flowing right now: **Service Level Expectation (SLE)**, **Lead Time**,
**Wait Time**, **Cycle Time**, **Delivered items**, **Work in Progress (WIP)**, weekly
**Throughput**, quality signals, and the cumulative flow diagram.

![Flowgauge Desktop Now view showing Service Level Expectation (SLE), Lead Time, Wait Time, Cycle Time, Delivered items, Work in Progress (WIP), and the weekly Throughput chart](docs/images/desktop-now.png)

### Risk

Spot where flow is stalling: **Aging Work in Progress** plotted against 50th, 85th, and 95th
Cycle Time percentile bands, **Currently blocked** items grouped by cause, and **Abandoned** work
over time.

![Flowgauge Desktop Risk view showing the Aging Work in Progress scatter chart with 50th, 85th, and 95th percentile bands, Currently blocked items, and Abandoned over time](docs/images/desktop-risk.png)

### Forecast

Run **Monte Carlo forecasts** from your historical daily Throughput to see how many work items may
finish by a date and when a set number of work items may finish, grouped into **Safe bet** (95%),
**Likely** (85%), and **Stretch** (70%) confidence bands.

![Flowgauge Desktop Forecast view showing Monte Carlo forecasts for how many items finish by a date and when a set number of items finish, with Safe bet, Likely, and Stretch confidence bands](docs/images/desktop-forecast.png)

### Coach

Read deterministic **Findings** about your board — each with severity, evidence, plain-language
meaning, and its usual first move — alongside the **Guides** library for every metric. On desktop
you can also open an optional **Coach conversation** with your own model key or a model server on
this computer; see [Coach conversation privacy](docs/PRIVACY.md#coach-conversation-desktop-app-optional).

![Flowgauge Desktop Coach view showing deterministic Findings with usual first moves, the Guides tab, and the optional Coach conversation button](docs/images/desktop-coach.png)

### Usage

Track local Claude Code, Codex and Antigravity **Equivalent cost**, tokens processed and **Turns** in the
**Usage** tab once a board is loaded. Filter by repository, branch, range and tool. Use **Compare** to see how
cost changed between two periods.

**Overview** shows Token flow and daily trends. **Delivery & PRs** plots the Equivalent cost of merged pull
requests by merge date and Cycle Time. Pick a point or a table row to inspect a pull request. **Activity & Details**
shows activity by weekday and hour, cost by model and your largest sessions. Open **Pricing & data** from any
sub-view for price sources, tracking settings, exports and deletion.

![Flowgauge Desktop Usage tab on its Overview sub-view, showing the repository, range and tool filters, the Overview, Delivery & PRs and Activity & Details switch, and the top figures for local coding tools](docs/images/desktop-usage.png)

## Get started

Follow [First run with Flowgauge Desktop](docs/DESKTOP-FIRST-RUN.md) to go from installation or a
source build to a useful first dashboard.

When you are ready to load your own data, use the matching guide:

- [Connect Jira and GitHub](docs/CONNECT-JIRA-GITHUB.md) — sign in to a live Jira Cloud board
  ([Connect to Jira](docs/CONNECT-JIRA-GITHUB.md#connect-to-jira)) or load a GitHub organisation
  Project or repository set ([Connect to GitHub](docs/CONNECT-JIRA-GITHUB.md#connect-to-github)).
- [Import a Jira CSV](docs/JIRA-CSV-IMPORT.md) — prepare and load a Snapshot import or Transition
  import from Jira.
- [Set up local AI usage](docs/LOCAL-USAGE-SETUP.md) — parse local Claude Code, Codex and Antigravity logs into
  a content-free usage file on your device.

## Privacy

Flowgauge is local-first: no Flowgauge server receives your board data, Snapshots, or Usage.
[Privacy and terms](docs/PRIVACY.md) says, feature by feature, what Flowgauge reads, what it
stores locally, what leaves your device and where it goes, and how to clear it.

## Find an answer

| Reader question | Read |
|---|---|
| **Getting started** | |
| How do I go from install or source build to a first dashboard? | [First run with Flowgauge Desktop](docs/DESKTOP-FIRST-RUN.md) |
| What leaves my device, what stays on it, and how do I clear it? | [Privacy and terms](docs/PRIVACY.md) |
| **Guides** | |
| How do I connect a live Jira board, GitHub Project, or repositories? | [Connect Jira and GitHub](docs/CONNECT-JIRA-GITHUB.md) |
| How do I export and import a Jira CSV? | [Import a Jira CSV](docs/JIRA-CSV-IMPORT.md) |
| How do I set up local Claude Code, Codex and Antigravity usage? | [Set up local AI usage](docs/LOCAL-USAGE-SETUP.md) |
| How do I attach original history to a copied GitHub Project? | [Continue a copied GitHub Project](docs/GITHUB-CONTINUATION.md) |
| How do I build Flowgauge Desktop from source? | [Build from source](docs/BUILD-FROM-SOURCE.md) |
| How do I self-host the Jira sign-in relay? | [Self-host the Jira sign-in relay](docs/SELF-HOSTED-JIRA-RELAY.md) |
| **Metrics and walkthrough** | |
| How do the clocks, forecasts, and companion signals work in an example? | [Metrics and forecast walkthrough](docs/METRICS-WALKTHROUGH.md) |
| What does a figure mean and when is it available? | [Metrics reference](docs/METRICS.md) and the [glossary](GLOSSARY.md) |
| **Architecture** | |
| What runs where, how do the boundaries work, and why? | [Architecture](docs/ARCHITECTURE.md) |

## License

Flowgauge is created by Zain Gulel.

Copyright (C) 2026 Zain El-Abidin Abo Gulel

Flowgauge™ is licensed under the Apache License, Version 2.0 (`Apache-2.0`).

Flowgauge is free of charge and you may use it at work.

The licence covers the code, not the Flowgauge™ name, which remains Zain El-Abidin Abo Gulel's
trademark.

See the [Terms of use](docs/PRIVACY.md#terms-of-use) and the copy of `LICENSE` and `NOTICE`
that accompanies the code. Bundled third-party libraries keep their own licences.
