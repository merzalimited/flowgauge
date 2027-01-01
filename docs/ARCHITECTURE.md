---
description: Flowgauge's architecture, trust boundaries, deployable containers, runtime flows, desktop connectors, and key design trade-offs.
---

# Architecture

Flowgauge computes delivery flow metrics, Monte Carlo forecasts, and local artificial intelligence (AI) coding Usage and Equivalent cost directly on the user's device. This explanation covers its architectural goals, system context, deployable containers, runtime scenarios, desktop connectors, trust perimeter, and key design trade-offs.

## Goals and constraints

Five guarantees constrain the system:

- **Single-file deterministic web artifact.** The web deliverable is `index.html` alone: directly openable from disk or a static host, inlining Chart.js, PapaParse, `chartjs-adapter-date-fns`, Dexie, and webfonts via deterministic byte concatenation from ordered slices with no bundler.
- **Offline and zero-egress default.** A fresh load makes zero outbound requests and loads no remote subresources. The hosted demo (`app.flowgauge.app`) also fetches its bundled sample board and sample AI usage from its own origin and takes no CSV. Only the hosted demo sends allowlisted, no-data action names (plus an optional allowlisted link label) to an events Worker on feature use; local files and desktop builds emit no analytics.
- **Honest degradation over silent fabrication.** Every metric enforces availability gates. Missing, unreadable, or contradictory inputs show an unavailable state with cause and remedy — never silent Lead Time substitution for Cycle Time, zero-floored durations, or suppressed warnings. Advisories collapse into the header bell rather than disappearing.
- **Desktop native isolation and credential custody.** Neither `index.html`, the repository, nor URLs carry credentials. Desktop transports, credential custody, and log scanning run in Rust outside the webview; a stateless relay holds Atlassian's confidential client secret off-device.
- **Vendor integrity, strict Content Security Policy (CSP), and local-only usage.** Inlined libraries and fonts are hash-pinned and mechanically regenerated. Desktop CSP forbids remote subresources and widens `connect-src` only for local Inter-Process Communication (IPC). Usage scanning first starts when the reader opens Usage and never uploads logs, paths, or counts.

## System context

Flowgauge runs on the user's device in a browser or inside the Tauri desktop shell.

```mermaid
flowchart LR
    Analyst["Analyst"]
    Flowgauge["Flowgauge on device (Web or Desktop)"]
    Jira["Jira Cloud / Atlassian"]
    GitHub["GitHub"]
    Relay["Jira sign-in relay (Hosted or self-hosted)"]
    AI["User-selected AI provider (Anthropic, OpenAI, custom, Local)"]
    Events["Hosted demo events Worker (app.flowgauge.app)"]

    Analyst -->|"CSV upload and controls"| Flowgauge
    Flowgauge -->|"Charts, forecasts, advisories, usage"| Analyst
    Flowgauge <-->|"Desktop: direct board reads"| Jira
    Flowgauge <-->|"Desktop: OAuth 3LO grants"| Relay
    Relay <-->|"Confidential token exchange only"| Jira
    Flowgauge <-->|"Desktop: device auth, Project, repo, PR reads"| GitHub
    Flowgauge <-->|"Desktop opt-in: Coach findings, questions, tools"| AI
    Flowgauge -->|"Hosted demo only: allowlisted action"| Events
```

**System context relationships:**

1. **Analyst and Flowgauge:** Uploads Jira Comma-Separated Values (CSV) exports (in Desktop or a locally opened file) or operates controls, Snapshots, and desktop connectors; receives flow metrics, forecasts, advisories, Coach findings, and Usage Equivalent cost.
2. **Flowgauge and Jira Cloud (desktop):** Reads accounts, fields, boards, issues, and changelogs directly from Atlassian; board data never touches a Flowgauge server.
3. **Flowgauge, Jira sign-in relay, and Atlassian (desktop):** Sends only the 3-Legged OAuth (3LO) authorization code or refresh token to the configured relay (hosted or self-hosted), which injects the confidential client secret to exchange grants with Atlassian.
4. **Flowgauge and GitHub (desktop):** Runs OAuth device flow directly with `github.com` and reads Projects, repositories, issues, pull requests, reviews, deployments, and Continuous Integration (CI) verdicts from `api.github.com`.
5. **Flowgauge and AI provider (desktop, opt-in):** Sends Coach findings, guides, questions, and bounded tool results directly to Anthropic, OpenAI, or a custom compatible endpoint under the user's key, or to a Local model server on this computer (key optional). A Local session is sent the cards for its findings only, and a guide only when the coach looks it up.
6. **Flowgauge and hosted demo events Worker (hosted web only):** On `app.flowgauge.app` only, sends a fixed no-data event name and optional allowlisted link label.

## Containers and subsystems

Flowgauge comprises two on-device containers — the web dashboard and the Tauri Rust desktop backend — plus two runtime Cloudflare Workers.

```mermaid
flowchart TB
    subgraph DeviceWeb["Trust boundary: Browser or Tauri Webview"]
        UI["Single-file dashboard (index.html)"]
        LS["localStorage (CSV cache, preferences, workflows)"]
        IDB["IndexedDB snapshotsDB (Snapshots, cause tags, continuations)"]
        UI <-->|"Sync cache and settings"| LS
        UI <-->|"Async persistence (Dexie)"| IDB
    end

    subgraph DeviceNative["Trust boundary: Desktop Rust Backend (Tauri)"]
        Lock["Single-instance OS lock"]
        Transports["Native HTTP transports (Jira, GitHub, AI guards)"]
        Keychain["OS secure credential store"]
        AppData["App data folder (usage.sqlite3, caches, restore blocks)"]
        OTLP["Loopback OTLP listener (127.0.0.1:14318)"]
        Lock -->|"Fences startup"| Transports
        Transports <-->|"Verified saves and fenced deletes"| Keychain
        Transports <-->|"Caches, usage, zero-byte blocks"| AppData
        OTLP -->|"Spool requestId + outputTokens"| AppData
    end

    subgraph Workers["Trust boundary: Out-of-band Cloudflare Workers"]
        OAuthRelay["oauth-relay (stateless Jira 3LO broker)"]
        EventsRelay["events-relay (hosted demo action sink)"]
    end

    Jira["Jira Cloud"]
    GitHub["GitHub"]
    AI["AI Provider"]

    UI <-->|"Tauri IPC (typed results, no secrets)"| Transports
    UI -->|"Hosted demo only"| EventsRelay
    Transports <-->|"Code and refresh grants"| OAuthRelay
    OAuthRelay <-->|"Client secret + grant"| Jira
    Transports <-->|"Direct board reads"| Jira
    Transports <-->|"Direct Project, repo, PR reads"| GitHub
    Transports <-->|"Direct Coach completions"| AI
```

**Container and store relationships:**

1. **Dashboard user interface (UI) ↔ `localStorage`:** Synchronously reads and writes the cached CSV, display preferences, and saved workflow definitions inside the browser or webview.
2. **Dashboard UI ↔ IndexedDB (`snapshotsDB`):** Asynchronously persists desktop Snapshots, blocked-episode cause tags, and GitHub Project continuations via Dexie.
3. **Dashboard UI ↔ Native HTTP transports (desktop):** Exchanges typed board payloads, usage data, and bounded Coach tool results over Tauri IPC; raw secrets never cross this boundary.
4. **Dashboard UI → `events-relay` (hosted demo only):** Sends allowlisted, no-data action names and optional link labels from `https://app.flowgauge.app` without storing caller Internet Protocol (IP) addresses.
5. **Single-instance OS lock → Native HTTP transports:** Acquires the operating system (OS) account lock before credential access or webview creation so a second launch activates the existing window instead of racing over rotating tokens.
6. **Native HTTP transports ↔ OS secure credential store:** Performs verified saves with exact readback and epoch-fenced deletes in macOS Keychain, Windows Credential Manager, or Linux Secret Service.
7. **Native HTTP transports ↔ App data folder:** Reads and writes `usage.sqlite3` (with `-wal` and `-shm`) and `usage-migrated.json`, writes an empty `usage-deleted` delete marker and checks for anything at that path; a successful Regenerate renames the empty marker `usage-delete-ended`, reads `usage.jsonl` and `usage-index.json` only to migrate them, and reads and writes `desktop.sqlite3` (with `-wal` and `-shm`) for the GitHub caches, reads `github-ci-cache.json` and `github-usage-pull-request-list.json` only to import them, and reads and writes zero-byte restore-block files.
8. **Loopback OTLP listener (`127.0.0.1:14318`) → App data folder:** Accepts local Claude Code OpenTelemetry Protocol (OTLP) logs while the usage store is ready, Recording is On and no delete is in force, and spools only `requestId` and `outputTokens` into `usage-telemetry.jsonl`, stripping identity attributes before disk write.
9. **Native HTTP transports ↔ `oauth-relay` → Jira Cloud:** Sends only 3LO authorization codes and refresh tokens to `oauth-relay` (stateless, no storage bindings, per-IP and shared upstream rate limits), which attaches `ATLASSIAN_CLIENT_SECRET` to exchange grants with Atlassian.
10. **Native HTTP transports ↔ Jira Cloud:** Reads accounts, fields, boards, issues, and changelogs directly (redirects off); board data never passes through `oauth-relay`.
11. **Native HTTP transports ↔ GitHub:** Runs OAuth device flow and reads Projects, repositories, issues, pull requests, reviews, deployments, and CI verdicts directly; raw pull request (PR) bodies and actors stay in Rust.
12. **Native HTTP transports ↔ AI Provider:** Forwards opt-in Coach conversation turns directly to Anthropic, OpenAI, or a user-typed compatible endpoint (Local's on this computer only) under a session-only key, if any, with redirects off and provider web tools blocked.

### Frontend subsystem map

Inside `index.html`, seven subsystems interact through explicit seams without a UI framework:

- **State and single render entry:** One plain global `state` object holds the active dataset, filters, ordered workflow definition, live charts, and session flags. Full redraws enter through `refresh()`; the canvas-free headline strip can redraw independently via `renderKPIs()`.
- **Unified ingest and workflow normalization:** One chokepoint detects snapshot versus transition format, resolves slash-date order, normalizes all five input sources into one work-item model, scopes workflow stage order to the workflow signature, and computes transition timelines. Shared resolvers own completion dates, effective status categories, and delivery predicates (`isCompleted`, `isWIP`, `isAbandoned`, `isDiscarded`) across every chart, Coach tool, and export.
- **Metrics and Monte Carlo engine:** Pure deterministic calculations for Lead Time, Cycle Time, Active and Wait Time, Flow Efficiency, Throughput, Work In Progress (WIP) aging, quality/engineering signals, and Monte Carlo "How many" and "When" forecasts, excluding defective inputs explicitly rather than approximating.
- **Advisories and the notifications bell:** One ordered registry drives inline banners and the header bell. Tier-1 advisories flag data-integrity hazards (missing columns, multi-project exports, bulk migrations, partial transitions, left-censored histories, date/status-time defects, partial live pulls); Tier-2 advisories note configuration choices where figures remain valid. Only board-setup disclosure starts inline; all other active advisories start tucked in the bell with a live count.
- **Coach (Findings, Guides, and desktop Coach conversation):** Deterministic Findings detectors and a static Guides library run in every build. On desktop only, a floating Coach conversation answers questions by calling Flowgauge's metric engine as bounded tools. The hosted demo shows a short written sample conversation in its place; no AI runs there.
- **Live Connect and Usage tab:** Desktop-only surfaces, excluded from the web build except for the Usage tab on the hosted demo, for live Jira/GitHub connections, board switching, offline copies, and local Claude Code, Codex and Antigravity Equivalent cost analysis. The hosted demo shows the Usage tab with made-up figures from one static file, `fixtures/demo_usage_summary.json`, and none of its Desktop controls.
- **Client-side export:** Exports filtered rows as enriched CSV (with computed metrics, formula-prefix escaping, and UTF-8 byte-order mark), downloads or copies active charts and key performance indicator (KPI) summaries as PNGs composited onto a fixed standard surface colour, and prints PDF reports directly from live state.

### Charts and interaction

Every Chart.js visualization mounts through one seam (`upsertChart`). Before mounting, each renderer writes per-pass annotation data (percentile lines, aging bands, scatter labels, Monte Carlo markers, or Coach highlight rings) into `chartRenderPayload`, which inline draw plugins read at paint time.

When an incoming config matches the live chart's canvas, type, dataset count, and dataset types, `upsertChart` updates datasets, labels, and options in place and morphs via `chart.update()` (disabled under reduced motion). When incompatible — first build, breakdown split change, or replaced canvas — it destroys the old instance, mounts fresh with entrance animation off, and arms morphing for later updates.

- **Empty collapse and canvas preservation:** Empty cohorts destroy the live chart, hide its canvas holder, and display an explanatory message while keeping the canvas node so the next non-empty pass restores cleanly. Parent renderers build canvas shells once and update surrounding text in place so sibling scatter and histogram charts morph smoothly. The sole exception is an unavailable Cycle Time state, which replaces the card body whole so no stale chart remains.
- **Controls and responsive layout:** The headline KPI strip spans one horizontal scrolling region led by Predictability and its Service Level Expectation (SLE), preserving scroll offset and focus across `renderKPIs()` passes and linking to full details on the Coach tab. Filtering uses a non-modal left slide-in drawer below sticky chrome; workflow stage editing uses a top-level modal dialog with a shared focus trap. On phone widths, expanded Tier-1 advisories sit above the headline strip and Tier-2 advisories below it.

## Runtime scenarios

### Unified ingest-to-render pipeline

All five input sources converge through one normalization chokepoint into one store and one render pass.

```mermaid
flowchart LR
    CsvSnap["Jira Snapshot CSV"]
    CsvTrans["Jira Transition CSV"]
    LiveJira["Live Jira (Desktop)"]
    GhProj["GitHub Project (Desktop)"]
    GhRepo["GitHub Repo (Desktop)"]

    Normalize["Unified Ingest Chokepoint (format, dates, workflow)"]
    State["Mutable Store (state)"]
    Refresh["Render Pass (refresh)"]
    Resolvers["Shared Resolvers (completion, category, predicates)"]
    Kpis["Headline KPIs"]
    Charts["Chart Morph Seam (upsertChart)"]
    Coach["Coach Findings"]
    Bell["Advisories and Bell (collapse only)"]

    CsvSnap -->|"Snapshot rows"| Normalize
    CsvTrans -->|"Transition rows"| Normalize
    LiveJira -->|"Adapted issues + changelog"| Normalize
    GhProj -->|"Adapted cards + Status history"| Normalize
    GhRepo -->|"Adapted repository issues"| Normalize
    Normalize -->|"Normalized rows + workflow"| State
    State -->|"Triggers redraw"| Refresh
    Refresh -->|"Queries cohort & predicates"| Resolvers
    Resolvers -->|"Headline figures"| Kpis
    Resolvers -->|"Chart payloads"| Charts
    Resolvers -->|"Board evidence"| Coach
    Resolvers -->|"Active hazards"| Bell
```

**Pipeline steps in order:**

1. **Source convergence:** The analyst loads a Jira Snapshot or Transition CSV, or pulls a live Jira board, GitHub Project, or GitHub repository set on desktop; desktop adapters map native responses into the shared raw-row and transition contract.
2. **Unified normalization:** The chokepoint detects snapshot versus transition format, resolves slash-date order, maps shared fields, restores or infers ordered workflow stages, and builds transition timelines where history exists.
3. **Store and render:** Normalized rows commit to `state` and invoke `refresh()`, where every consumer calls the shared completion, status-category, and filtering resolvers.
4. **Synchronized outputs:** Headline tiles update in place, compatible charts morph via `upsertChart` with fresh `chartRenderPayload` data (empty series collapse cleanly), Coach runs deterministic Findings once per pass, and the advisory registry updates banners and the header bell count.

### Desktop sign-in, live sync, and Coach conversation boundary

Rust mediates both credential custody and AI provider traffic so secrets never enter webview JavaScript, board data bypasses the sign-in relay, and Coach conversation answers stay grounded in deterministic calculations.

```mermaid
sequenceDiagram
    participant User as Analyst
    participant Web as Webview (JS)
    participant Rust as Desktop Backend (Rust)
    participant Relay as Jira Relay
    participant Jira as Jira Cloud
    participant AI as AI Provider

    Note over User,Jira: Phase 1 — Jira 3LO sign-in and direct board sync
    User->>Web: Click "Connect with Jira"
    Web->>Rust: Begin OAuth sign-in
    Rust->>Rust: Bind 127.0.0.1:8117 + CSRF state
    Rust->>Jira: Open browser to authorize URL
    User->>Jira: Approve read-only + offline_access
    Jira->>Rust: GET /callback?code&state on 127.0.0.1:8117
    Rust->>Rust: Verify CSRF state and attempt
    Rust->>Relay: POST authorization_code + redirect_uri
    Relay->>Jira: Exchange code + client_secret
    Jira-->>Relay: Access + rotating refresh tokens
    Relay-->>Rust: Token pair (no relay storage)
    Rust->>Rust: Save refresh token in OS secure credential store
    Rust->>Jira: Direct board, issue, and changelog reads
    Jira-->>Rust: Board data (bypasses relay)
    Rust-->>Web: Typed board payload (no tokens)

    Note over User,AI: Phase 2 — Opt-in Coach conversation tool-call loop
    User->>Web: Ask question in Coach conversation
    Web->>Rust: Prompt, findings, and page-defined tools
    Rust->>Rust: Enforce tool allowlist (block web tools)
    Rust->>AI: Forward under session-only key (redirects off)
    AI-->>Rust: Request Flowgauge tool call
    Rust-->>Web: Tool parameters
    Web->>Web: Run metric engine (field allowlist, 20-item cap)
    Web->>Rust: Bounded JSON tool result
    Rust->>AI: Forward tool result
    AI-->>Rust: Final answer
    Rust-->>Web: Answer text
    Web->>Web: Figure-grounding check (unverified/outdated)
    Web-->>User: Render escaped answer + "Computed:" citations
```

**Sequence steps in order:**

1. **Initiate OAuth:** The analyst clicks "Connect with Jira" in the webview, which invokes Rust to begin OAuth sign-in; Rust binds `127.0.0.1:8117`, generates Cross-Site Request Forgery (CSRF) `state`, and opens Atlassian's authorize URL for read-only Jira scopes plus `offline_access`.
2. **Approve, callback, and relay exchange:** The analyst approves on Atlassian, which redirects `GET /callback?code&state` to `127.0.0.1:8117`. Rust verifies `state` and attempt identity, posts only the code and loopback redirect URI to the relay, and receives the access and rotating refresh token pair after the relay attaches `client_secret` (without storing tokens).
3. **Custody, direct board read, and webview handoff:** Rust saves the rotating refresh token in the OS secure credential store with exact readback, holds the access token in native memory only, reads boards, issues, and changelogs directly from Jira Cloud (bypassing the relay), and returns a typed board payload with no tokens to the webview.
4. **Coach conversation request and guard:** The analyst asks a question in the Coach conversation; the webview sends the prompt, fired findings, and page-defined tools to Rust, which enforces its tool allowlist (blocking provider web search/fetch tools) and forwards the request to the AI provider or Local server under the session-only key, if any, with redirects off.
5. **Deterministic tool calls and figure grounding:** When the provider requests a Flowgauge tool call (up to eight per turn), Rust passes the parameters to the webview, which runs the metric engine under per-tool field allowlists and a 20-item cap and returns bounded JSON through Rust to the provider. When the final answer returns to the webview, Flowgauge runs figure grounding (labelling unverified numbers and flagging figures from superseded filter or date-range scopes) and renders the escaped answer with `Computed:` citations; a Local session's guide lookups are shown as `Read guide:`, never as `Computed:`.

## Live connect and desktop

An OS-level lock file enforces single-instance desktop ownership before credential access or webview creation: reopening activates the existing window without reloading, and a second process that cannot acquire the lock exits rather than racing over rotating refresh tokens. After each successful Jira board, GitHub Project, or GitHub repository load, Flowgauge keeps an account-tagged local offline copy (never holding credentials) so unreachable sources show marked as offline with their load timestamp while retrying in the background; Disconnect deletes all copies for that source, and switching accounts clears earlier accounts' copies.

### Credentials and the authentication epoch

Both Jira sign-in modes keep credentials inside Rust and out of JavaScript state, browser storage, Snapshots, and logs:

- **Manual email and application programming interface (API) token:** The token crosses IPC once, clears from the form immediately, and saves with site and email in the OS secure credential store after Jira verifies it.
- **Connect with Jira (OAuth 2.0 3LO):** Requests `read:jira-work read:jira-user offline_access` so Atlassian issues a short-lived access token (Rust memory only) and a rotating refresh token saved with the Jira site and site ID in the secure credential store. The relay URL and public client ID are build settings: a build with neither refuses this sign-in and has no fallback relay. Only the official pair uses the original store entry and restore-block path; every other build scopes both, by its pair or as `unconfigured`. AI provider keys remain strictly session-only in Rust memory.

One mutex pairs the active session slot with a monotonic **authentication epoch**. Login attempts stamp the epoch before verification and commit only if it has not moved; every install and Disconnect advances it, fencing stale callbacks, superseded logins, in-flight renewals, and cleanup tasks. Proactive OAuth renewal runs before Atlassian's expiry (the smaller of 60 seconds or one tenth of lifetime) even when idle, and a Jira `401` permits one renewal and replay under a single-flight persistence gate that reads back the rotated refresh token before publishing the new access token. Canceling a pull never aborts an active rotation, while Disconnect or a newer sign-in immediately retires the renewal owner.

A durable **zero-byte** restore-block file (no account or secret) in the app data folder synchronizes before every save or delete so keychain faults fail closed:

- A save counts as remembered only after exact readback from the secure credential store, which clears the restore block. On save failure, the new session runs for this launch while the block stops startup restore and Rust retires the stale record.
- Disconnect clears memory and advances the epoch immediately even while an OS prompt is pending. While deletion remains unverified, the block stays active and the Jira connect panel offers **"Retry clearing saved sign-in"** when disconnected, or **"Disconnect and retry clearing saved sign-in"** while connected. If both block creation and deletion fail, Flowgauge warns that an older sign-in may return on restart until cleanup succeeds.
- When Jira rejects a saved sign-in or returns forbidden, the panel offers "Forget saved sign-in" (plus "Connect with Jira" for rejected OAuth grants). Local removal never revokes Atlassian-side permissions.

### GitHub connection

GitHub sign-in uses GitHub's OAuth device flow directly with `github.com` and `api.github.com` — no client secret and no Flowgauge server. Approving the one-time code on GitHub grants a read-only eight-hour access token (Rust memory only) and a rotating refresh token saved in the OS secure credential store (`github.user.v1`) with exact readback.

A zero-byte `github-restore-blocked` marker guards writes and deletes so unverified deletions block startup restore and retry on later launches. Startup automatically checks and renews saved GitHub sign-ins; active reads renew in the background when 30 minutes or less remain under a single-flight gate that saves the rotated refresh token before adopting the new access token. Commits pass through the shared authentication epoch so Cancel, Disconnect, or newer sign-ins supersede stale waits. Disconnect clears memory and saved copies, tries to clear the GitHub rows in `desktop.sqlite3` and any legacy JSON cache files, and reports what it could not; revoking the authorization stays in GitHub Settings. Startup tries to import valid legacy JSON caches into `desktop.sqlite3` once, skipping a bad file; if it cannot open the database, a later open, such as the saved pull request lookup, completes the import. Disconnect never imports. A sign-in also tries to clear every cache saved under another login; if it cannot, the page says so and they stay hidden while that sign-in is connected.

### The desktop GitHub Project read

A GitHub Project load reads an organization Project directly from GitHub in four staged phases so flow charts render once card timelines finish while secondary evidence loads behind them:

1. **Core cards and timelines:** Validates the Project, Status options, and full item inventory (archived cards included), then fetches issue Status history, own-Project add/remove events (dropping and counting foreign-Project moves), label history without actors, and linked closing PRs. Rust reduces closing PR bodies transiently to typed `Review:` evidence (raw bodies never reach JavaScript (JS) or Snapshots). Mid-read count drift or post-start Status contradictions fail closed.
2. **Merged PRs and reverts:** Consumes the epoch-fenced pending list in Rust, checks installation permissions (Checks, Actions, Commit statuses, Deployments), and reduces revert references in Rust to revert identity and merge timestamp only.
3. **Repository PR reviews and deployments:** Across every repository holding a Project issue or PR, runs the bounded review and deployment read (shared 300-request cap, 50-request/point reserve) covering the newest 200 PRs for review timing and newest 300 deployments, production statuses, and closed PRs. Rust drops bots, self-reviews, all account names, and free text on arrival.
4. **CI verdicts:** Judges eligible merged closing PRs from workflow runs, check runs, and commit statuses, dropping actors and outputs in Rust and caching final verdicts in `desktop.sqlite3` under the GitHub login (Disconnect tries to clear it). If hourly budget exhausts during a Project load, Flowgauge automatically retries unfinished CI subjects after reset until Disconnect or a new load.

Project and repository reads share one CI window. Rust fixes the merged read instant to the second and admits merge timestamps from 30 days earlier through that instant, inclusive, before routing or cache lookup. Retries retain that selection. Other merges carry `outsidewindow` and the read instant, preserving review and revert evidence. The dashboard applies the selected dates separately. Its Engineering flow and Production delivery actions move the existing evidence and charts into the detail panel and restore them on close.

The adapter feeds the unified transition contract so shared resolvers govern delivery (first valid Done move or completed close date) and cancellation (`NOT_PLANNED`, `DUPLICATE`, or closed `wontfix`/`invalid` labels); issues added after closing carry no commitment or Cycle Time. For copied boards, owners can attach verified pre-copy history per [Continue a copied GitHub Project](GITHUB-CONTINUATION.md), governed by [copied Project history privacy](PRIVACY.md#copied-project-history). Confirmed continuation revisions live append-only in IndexedDB (`githubContinuations`), stripping copy-setup moves through the fixed boundary before replaying original and later moves.

### The desktop GitHub repository read

Users can list granted installations and select up to 100 repositories (private and archived included; duplicate installation picks and issues-disabled repos rejected):

- **Preflight, budget, and fail-closed replacement:** Rust checks GitHub's rate-status endpoint first. Combined reads stop at 100 requests with a 50-request/point reserve; all selected issue inventories finish before remaining budget runs linked PR checks. Any failed, capped, or incomplete issue inventory names the affected repository and keeps the previous dataset.
- **Transient reduction and merged inventory:** Linked PR bodies reduce transiently in Rust to typed review evidence (never crossing to JS). A merged PR inventory reads up to ten pages of 100 (newest-created first, no bodies), keeping only coverage and counts of PRs without a visible closing issue.
- **Reviews, deployments, CI cache, and scope:** A follow-on read (up to 300 more requests, keeping the 50 reserve) collects review timing (newest 200 PRs) and deployment evidence (newest 300 deployments and closed PRs), stripping people and free text in Rust. CI verdicts reuse `desktop.sqlite3` without automatic retry. Repository reads carry no Project placement, stage history, or label history.

### The usage file

The desktop Usage scanner maintains a local, content-free ledger of Claude Code, Codex and Antigravity turns in a SQLite store (`usage.sqlite3`) in the app data folder, which also holds the incremental cursors of log sizes, modification times and Turn IDs. An earlier version's `usage.jsonl` is migrated into the store once, checked row by row before it is trusted, and kept untouched as a backup beside a `usage-migrated.json` marker; `usage-index.json` is read once during that move and never written. The first read starts when the reader opens Usage with a board loaded, never at launch, on a board load or on a restored tab; a delete writes an empty `usage-deleted` file before it removes anything, and while anything is at that path no launch or opening of Usage reads a log and the listener stays closed, even when a usage file could not be removed. A successful Regenerate renames it `usage-delete-ended`; it moves or replaces only an empty regular file, and fails with the delete still in force if anything else is at either name. While anything is at `usage-deleted`, or an empty file is at `usage-delete-ended`, only Regenerate migrates a restored `usage.jsonl` or reads with no store. Each later launch refreshes incrementally while Recording is On and no delete is in force. Recording is a setting in the store: Paused stops launch refreshes, Regenerate and the listener, and leaves the Usage view and Export working.

- **Discovery, attribution, and merge:** Scans Claude Code transcripts under `projects/` (override, `CLAUDE_CONFIG_DIR`, or `~/.claude`, ignoring backups) and Codex `rollout-*.jsonl` logs under `sessions/` and `archived_sessions/` (override, `CODEX_HOME`, or `~/.codex`), and Antigravity planner responses under `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl` (fixed path, no override), admitting only turn metadata, token counts, optional session start type, and Codex weekly allowance readings — never prompts, replies, or tool payloads. Antigravity's `conversation_summaries.db` gives each conversation's folder, thread and branch: it is read into memory, never written, through three columns only, and every Antigravity file is opened without following links. Rust attributes repositories by walking up from each turn's working directory (bounded at home, following worktree `.git` pointers) to read git `origin` config directly without spawning `git`, stripping credentials and normalizing to `host/owner/name` (a deleted folder is read from its nearest existing folder below home, never above a Codex worktree or a `worktrees/<project>/` job folder; where that folder is in no repository, a Codex Turn falls back to the remote its rollout recorded for that checkout, and otherwise the longest existing attributed folder containing it, then a unique checkout name, decides; an ambiguous match stays unattributed and a home-directory repository never decides). Replayed turns merge deterministically by `(runtime, turnId)` and survive log deletion.
- **Codex work item evidence.** The startup remote identifies the recorded checkout. A Turn with a matching working directory can use a checkout ending in `/jobs/<number>`, `/.claude/worktrees/job-<number>` or `/worktrees/issue-<number>`, with a canonical positive number. The first observed Turn can also use the startup branch. A conflicting directory in the Turn contexts or in a completed execution for that thread and Turn with exit code zero vetoes attribution. A recorded decision stays independent of the display repository and branch. A replay can retain a prior decision when its response ID, recorded session ID, timestamp, model, and token counts match the stored Turn. Rust validates the recorded decision whenever it reads the store. See [Privacy](PRIVACY.md#your-claude-code-codex-and-antigravity-usage-desktop-app) for what the ledger retains.
- **Loopback OTLP recovery (`127.0.0.1:14318`):** While the usage store is ready, Recording is On and no delete is in force, Rust runs a loopback-only HTTP listener at `127.0.0.1:14318` accepting only `POST /v1/logs` with strict `Host` (`127.0.0.1:14318` or `localhost:14318`), `application/json`, `Content-Length` (max 4 MiB), no Cross-Origin Resource Sharing (CORS) headers, and a 5-second deadline. For `claude_code.api_request` records, it spools only `requestId` and `outputTokens` into `usage-telemetry.jsonl` and strips all identity attributes (`user.email`, account/org IDs, session IDs, workspace paths) before disk write. Regenerate holds the spool lock only to read the spool and, after saving the store, to compact it, so a post during a refresh no longer waits out its 5-second deadline on that lock; compaction keeps the records posted in between and leaves a spool deleted or replaced meanwhile untouched, and the join recovers placeholder output counts. Pausing Recording, a delete or having no ready store stops the listener, and only **Delete usage data** deletes the spool; when Flowgauge is not listening, any other local program on port 14318 receives those reports instead (disclosed in [Privacy](PRIVACY.md)).

### The usage view

The desktop Usage tab shares Repository, Branch, Compare, Range and Tool across Overview, Delivery & PRs and Activity & Details. Switching sub-views reads nothing. Opening Usage asks Rust for the store's extent (`usage_extent`) and then the selected figures (`usage_summary`). Both commands use fixed paths. They and `usage_page` each answer from the last committed store, so a launch or background refresh that is still reading logs never holds them up: SQLite's write-ahead log (WAL) lets reads run beside the one writer. The extent is read in one transaction. The summary and its pages read each range in one pass over date slices, one read-only connection per worker held to the same revision, and merge the slices in order; if a sum is not exact the range is read again from first Turn to last, and a worker that finds the store saved since the read began answers `usage-changed`. This stores no totals and needs no index of its own. Regenerate, export, the Recording commands and delete run one at a time under a writer lock. A delete and a migration also exclude reads: a delete answers `busy` while a read runs, a migration waits for the read to end, and a read that meets either answers `busy`. With no ready store, a read also answers `busy` while a writer runs, so a new machine keeps its loading state until the first scan commits. Rust refuses a corrupt or newer-schema store, prices each Turn and groups figures by tool, repository, branch and session start type alongside Codex weekly allowance readings. On the hosted demo, `01j-usage-sample.js` answers the same two commands from the static file, through the same decoder and views.

Rust returns **All tools**, **Antigravity**, **Claude Code** and **Codex** together, even for tools with no Turns in the selection. The page keeps one bundle and uses it from the first tool switch. It asks for a new summary if the tool is missing from the bundle, another part of the query changes (including the date) or a new pull request read replaces the previous one. A selection changed while an earlier one is still being read stops that read, so the two never share the processor for long. A spinner accompanies the status while an extent, summary or pull request read is pending, and while a refresh runs behind shown figures, which stay usable. It stays still under reduced motion.

The extent carries the store's `revision`, which rises in the saving transaction only when a stored figure changed. `usage_summary`, `usage_page` and `usage_export_turns` send it back, and a store at another revision answers `usage-changed`, so one view never mixes two states of the store. An open refused this way reads again at once, then pauses 2 seconds before each later try. When a refresh finishes over shown figures, the page reads the extent again and, if the revision moved, the summary, then replaces both together. Long lists return to their first page. The reader's filters, scroll position, open disclosures and focus stay; a control named from a figure carries `data-usage-place`, which says what it measures, so focus finds it again.

Leaving Usage clears the extent, summaries and detail pages. It keeps the filters and the chosen repository's GitHub-confirmed list. Loading a dataset or returning to the start screen also clears that list and resets the repository, tool and branch filters while keeping the range. Local usage never enters `localStorage` or leaves the device.

Branch searches the loaded names when the list is complete and asks the store otherwise. Only selecting an option changes the filter. Compare labels the previous period with its length and dates, or shows the custom comparison dates (A) alongside the selected range (B).

Pricing & data, mounted outside the replaceable results, holds tracking settings, repository paths, data quality, pricing, exports, telemetry and deletion. A missing usage file leaves regeneration and deletion available.

Long detail lists (branches, repository paths, a day's sessions and a session's Turns) arrive 100 at a time with their total. `usage_page` reads further pages from the ledger in the same order. Switching tools resets the pages, and so does a refresh that changed the figures. Both paging and filtered export use the displayed tool's query.

The price catalogue is the strict-JSON `USAGE_PRICE_CATALOGUE` literal in `src/script/01d-usage-prices.js`, the one dated source of rates and long-context rules. The desktop crate embeds the literal at compile time and prices each Turn from its token counts and local calendar date at query time (`src-tauri/src/usage/prices.rs`), storing no cost; the page prices nothing. `fixtures/usage_price_conformance.json` holds the Rust prices to the test reference engine's (`tests/_usage-reference-engine.js`).

**Refresh pull requests** and the inline **Refresh pull requests now** actions use the same read-only GitHub sign-in to refresh directly from GitHub. For a selected GitHub repository, the single **Refresh pull requests automatically when Usage opens** checkbox controls that read on opening. Only the exact value `on` in `flowDash.usagePrAutoRefresh` permits it.

Only an automatic refresh keeps the same repository's confirmed online figures visible while GitHub checks access. Leaving Usage or regenerating during that check preserves the still-valid confirmed list. Explicit cancellation, a sign-in change, refused access, a repository or installation mismatch or multiple matching installations withdraw it. After restart or on manual refresh, the signed-in view shows a saved list as updating only after GitHub confirms the same repository and installation under the same login. [Privacy](PRIVACY.md#your-claude-code-codex-and-antigravity-usage-desktop-app) covers offline access and Disconnect.

Rust saves repository metadata and pull request identities, titles, states, dates and head branches under the GitHub login in `desktop.sqlite3`. The [GitHub connection commands](desktop-shell.md#github-connection-commands-src-taurisrcgithubcommandsrs) reuse that list for incremental refreshes. A refresh reads the whole list when the last full read is at least 24 hours old or the saved data and latest changes cannot establish a complete list.

One pass matches Turns to pull requests by canonical GitHub repository and case-sensitive branch. It separates default-branch work, reused branches, forks and unmatched branches so every token reconciles to the repository total.

Delivery & PRs uses `usagePrFacts` for the merged table, inspector and plots. The table and inspector include pull requests merged in the selected range with matched usage up to the merge, including earlier Turns. The plots use only the priced subset. Both position the buttons and tool halos at the rendered Chart.js centres on every draw. Searching and sorting change only the table.

## Trust perimeter

Five ordered boundaries define Flowgauge's security and privacy posture:

1. **Zero-egress web and offline default.** `index.html` makes zero outbound requests on load, except that the hosted demo fetches its bundled sample board and sample AI usage from its own origin; only the hosted demo emits allowlisted, no-data action labels to `events-relay`.
2. **Credential custody and native isolation.** Rust isolates transports, OS secure credential store access, and single-instance locking from webview JavaScript. Access tokens and AI keys stay in native memory; rotating refresh tokens and manual Jira credentials live in the OS secure store fenced by monotonic authentication epochs and zero-byte restore-block files, while the relay keeps `client_secret` off devices and never sees board data.
3. **Vendor integrity and strict CSP.** Libraries and fonts are hash-pinned and inlined; desktop CSP blocks remote subresources and widens `connect-src` only for local IPC. Native clients disable redirects, and custom AI endpoints require HTTPS outside loopback addresses (which bypass proxies), while Local accepts loopback addresses only.
4. **Untrusted-input escaping boundary.** All external and user-controlled strings reaching Document Object Model (DOM) markup pass through centralized HTML escaping (`escapeHtml`) with context-specific validation for URLs and attributes, and CSV exports escape formula-leading cells.
5. **Coach conversation, PR-body, and usage data minimization.** Coach conversation sends no raw export rows, enforces field allowlists and 20-item caps, blocks provider web tools in Rust, and grounds figures client-side. GitHub connectors strip PR bodies, actors, commit messages, and check outputs in Rust; Usage scanning and loopback OTLP discard conversation text and identity attributes before disk write.

**Accepted residual risk — no Proof Key for Code Exchange (PKCE) on Atlassian 3LO:** Atlassian 3LO does not yet support PKCE, so the Jira sign-in relay redeems any valid loopback authorization code presented to it. Malicious local code winning the race to intercept the loopback code on `127.0.0.1:8117` could exchange it for a rotating `offline_access` refresh token, and a relay request-path compromise could observe transiting refresh tokens. Flowgauge mitigates this by pre-binding `127.0.0.1`, ignoring unrelated loopback requests, enforcing CSRF `state`, redeeming codes immediately, keeping board data off the relay, and supporting self-hosted relay builds, and will adopt PKCE once Atlassian ships it.

## Key architectural decisions

| Decision | Rationale | Accepted trade-off |
|---|---|---|
| **Single-file concatenation (`index.html`)** | Offline air-gapped use, zero content delivery network (CDN) calls, deterministic builds. | Numbered load-order discipline and one shared script scope. |
| **Single store, render entry, and morph seam** | No framework overhead; flicker-free interactive Chart.js morphs. | Parent renderers must preserve canvas holders manually. |
| **Unified ingest chokepoint and resolvers** | All five input sources share identical metric and completion rules. | Adapters must map source semantics without inventing dates. |
| **Honesty-by-construction** | Explicit unavailable states, defect exclusions, and collapse-only bell prevent false figures. | Defective exports surface visible notes and withheld metrics. |
| **Confidential OAuth relay + self-hosted option** | Keeps Atlassian's `client_secret` off binaries while board data stays direct. | Adds a stateless Worker and temporary no-PKCE residual risk. |
| **Rust custody, auth epoch, and restore blocks** | Isolates secrets from JS, fences auth races, and fails closed on keychain faults. | Higher native state-machine complexity and cleanup retry flows. |
| **Tool-backed Coach conversation + figure grounding** | Grounds answers in Flowgauge math, blocks web tools in Rust, flags unverified figures. | Multi-turn tool calls (max eight) and narrow calculator limits. |
| **Local content-free Usage + loopback OTLP** | Private Equivalent cost attribution without uploads or git subprocesses. | Disclosed port-14318 gap when closed; local file management. |

## Where to go next

- [Metrics](METRICS.md) — exact definitions, clocks, cohorts, defect exclusions, and availability gates for every metric.
- [Metrics walkthrough](METRICS-WALKTHROUGH.md) — worked end-to-end examples showing how raw work-item histories produce dashboard figures and forecasts.
- [Privacy](PRIVACY.md) — complete disclosure of local storage, optional connections, and how to clear or revoke data.
- [Build from source](BUILD-FROM-SOURCE.md) — how to build the web artifact and the desktop app yourself, install an unsigned local build, and troubleshoot it.
- [Self-hosted Jira relay](SELF-HOSTED-JIRA-RELAY.md) — how to deploy your own Cloudflare Worker and Atlassian 3LO app for a self-hosted desktop build.
- [Copied GitHub Project history](GITHUB-CONTINUATION.md) — attachment format, provenance rules, and recovery steps for continuing a copied GitHub Project.
- [Flowgauge glossary](../GLOSSARY.md) — canonical definitions for Flowgauge's flow, work-item, and coding-usage terms.
