---
description: The contracts for Flowgauge's single-file dashboard, input data, rendering, usage measurement and security boundaries.
---

# Product rules

Flowgauge turns work-item data into flow metrics and forecasts. These rules govern the artifact, the data it
accepts, and the boundaries it maintains. See [Metrics](METRICS.md) for the definitions and
[the glossary](../GLOSSARY.md) for the product terms.

## Single-file artifact

The deliverable is `index.html` alone. It opens directly, uses only the libraries pinned in the
vendor lockfile, `vendor/vendor.lock.json`, and is
reproduced by deterministic concatenation from
`src/`. The
offline self-contained test, `tests/offline-self-contained.spec.ts`,
pins the zero-subresource, zero-egress load.

## Unavailable data

Every chart and card explains why data is unavailable and gives the next action. The
[Cycle Time and Aging Work In Progress rules](METRICS.md#metric-definitions) define when Cycle Time becomes
unavailable and the corresponding Aging reference bands disappear.

## Jira exports

A standard Jira “Export Excel CSV (all fields)” yields a useful dashboard. The
[metric definitions](METRICS.md#metric-definitions) describe the optional enrichment from `[CHART] Time in Status`.
The [Jira export reference](FIXTURES.md#1-jira-export-formats-what-we-ingest) describes the source fields.

## Usage measurement

Only the hosted app measures Flowgauge's own funnel. It sends a fixed event name plus, from a fixed allowlist,
the name of the Flowgauge link the visit arrived through. These fields describe the funnel. Any measurement that
stores or reads anything on the device requires a published way to object before it ships.

The measurement source, `src/script/02b-analytics.js`,
owns the gates and allowlist. The [privacy reference](PRIVACY.md) describes what a hosted visit sends.

## Architecture seams

### Shared resolvers

Each caller uses the shared implementation for its input without copying or bypassing it. The
[architecture reference](ARCHITECTURE.md#containers-and-subsystems)
summarises the subsystems and boundaries.

| Responsibility | Shared implementation |
|---|---|
| Completion date | `getCompletionDate(row)` |
| Completion date with Updated fallback | `getCompletionDateOrUpdated(row)` |
| Effective status category | `effectiveStatusCategory(row)` |
| Workflow stage order | Ordered `state.workflowDefinition` |
| Creating or updating a chart | `upsertChart(name, ctx, config)` |
| Import format and normalisation | `detectInputFormat` and `normalizeRows` |
| Notification state and advisories | `isNotifCollapsed(id)` and `getActiveAdvisories()` |

### State and rendering

`state` is the only mutable store. `refresh()` re-renders the dashboard. A render on its own through
`renderKPIs()` is safe for the canvas-free headline row.

Each chart keeps its render payload in `chartRenderPayload[name]`. An empty state destroys its chart. During a
chart morph, a parent render leaves the canvas holder in place. See the
[chart architecture](ARCHITECTURE.md#charts-and-interaction).

## Trust perimeter

The standing guarantees follow the order of blast radius. The
[privacy policy](PRIVACY.md) describes what
Flowgauge handles on the device and what its connections send.

### Zero egress

The built artifact makes zero external requests. The hosted app's host-gated action beacons are the only exception.
[Usage measurement](#usage-measurement) specifies their scope.

### Credential custody

The artifact, repository and URLs carry no `client_secret`, token or credential. The Jira OAuth relay is a
confidential client and keeps custody out of the browser. See the
[Jira relay guide](../workers/README.md) and the [desktop sign-in boundary](desktop-shell.md#jira-oauth-sign-in-src-taurisrcjiraoauthrs).

### Vendor integrity, content security and offline operation

The vendor lockfile, `vendor/vendor.lock.json`,
integrity-pins the libraries. The shell's two generated pieces come from the build inputs and are never edited by hand. The desktop
[Content Security Policy contract](desktop-shell.md#csp-inside-the-webview-the-silent-break-traps)
forbids widening the policy. The
vendor integrity test, `tests/vendor-integrity.spec.ts`,
and the offline self-contained test, `tests/offline-self-contained.spec.ts`,
enforce the vendor and offline invariants.

### Markup injection

All user-controlled strings that reach markup, including CSV fields, go through the `html` tagged template, whose
internal escaper is `escapeHtml`; new code never calls `escapeHtml` by hand. The
SafeHtml source, `src/script/00-safe-html.js`,
implements the boundary. Use the escaping contract for text and quoted attribute values. Values that enter URL,
style or script positions need the validation for that position.
