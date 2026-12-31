---
description: Recognise supported Jira CSV shapes and find synthetic or anonymised fixtures for testing them.
---

# Fixtures & Jira export facts

Use this reference to check the Jira CSV shapes Flowgauge accepts and to choose a fixture for
a specific import, metric or recovery case. The web demo uses a fictional Jira board.
Tracked fixtures are synthetic or anonymised where indicated. Keep raw board exports outside the
published documentation and use tracked fixtures for repeatable tests.

The public copy of the source tests with synthetic boards. Files derived from real boards stay in
the private repository, as do a few synthetic files that only private checks read, so some entries below
name files the public copy does not carry.

## 1. Jira export formats (what we ingest)

Two shapes, both handled by `normalizeRows` (`detectInputFormat` switches on the header):

- **Snapshot** — one row per issue (the vanilla Jira "Export Excel CSV (all fields)").
  May or may not carry the `[CHART] Time in Status` column.
- **Transition** — one row per status change (the **Jira Cloud for Sheets / Excel
  "Status Transition" export**). Marked by the columns `Status Transition.from`,
  `Status Transition.to`, `Status Transition.date` (`TRANSITION_REQUIRED_COLS`).

### `[CHART] Time in Status` — optional installed-app field, IDs not names

- The optional, installed-app, export-only field that may be absent is `[CHART] Time in
  Status`. Project type does not determine whether an export carries it; it was absent on
  some Jira instances. The `[CHART]` prefix is an app/feature-added custom field.
- **The field stores numeric status IDs, not names** — format
  `statusId_*:*_count_*:*_ms_*|*_…` (parsed by `mapSnapshotRows` in `src/script/02h-normalized-issues.js`). Jira's CSV export
  carries **no ID→name legend**, and there's no out-of-the-box human-readable export.
  ([Atlassian Community — human-readable `[CHART] Time in Status` in Excel export](https://community.atlassian.com/forums/Jira-questions/Human-readable-quot-CHART-Time-in-Status-quot-in-Excel-export/qaq-p/2995706))

### Parent-key capture

CSV imports use the first usable text key from `Parent key`, a key-valued `Parent`, `Custom field (Epic Link)`,
or `Epic Link`, in that order. They skip numeric parent IDs, and the parent does not need to be present
in the loaded rows. A live Jira read takes the key from Jira Cloud's native `parent` field. See
[Import a Jira CSV](JIRA-CSV-IMPORT.md) for the user-facing CSV capture rules.

### How a CSV-only user gets status names (no API)

| Status kind | Named from a CSV? | How |
|---|---|---|
| **Reserved Jira statuses** (IDs 1/3/4/5/6) | ✅ yes | hard-coded in `JIRA_SYSTEM_DEFAULT_STATUSES` |
| **Custom statuses** (IDs 10000+) on a **TiS snapshot** | ❌ no | no legend in the export — show the ID, with an in-editor note |
| Any status on a **transition export** | ✅ yes | the export is **name-keyed** (from/to are names) — no IDs at all |

So the numeric-ID problem is **specific to TiS snapshots with custom statuses**. The
reliable fixes: **use a transition export** (name-keyed), or
**connect the Jira API** later (`/rest/api/3/status` returns id→name). This is surfaced as
a non-blocking note in the stage editor. A vanilla all-fields CSV remains useful without
TiS; without usable TiS or transition history, Cycle / Wait / Active / Flow Efficiency are
metrics that are explicitly unavailable. This is the no-silent-fallback rule.

### Reserved (default-workflow) status IDs — the only ones inferable

From Atlassian's own DB-query KB, the classic default workflow statuses are:

| ID | Name | Category |
|---:|---|---|
| 1 | Open | To Do |
| 3 | In Progress | In Progress |
| 4 | Reopened | To Do |
| 5 | Resolved | Done |
| 6 | Closed | Done |

(ID **2** is unused; **10000** is the default *workflow* ID, not a status.)
([Atlassian — list statuses & IDs from the DB](https://support.atlassian.com/jira/kb/get-list-all-the-statuses-used-in-all-the-active-workflows-from-database/))

**IDs 10000+ are assigned per-instance** (the first custom statuses a project creates
often land on 10000 = "To Do", 10001 = "Done", but this is **not guaranteed**). `JIRA_SYSTEM_DEFAULT_STATUSES`
therefore seeds **only the reserved IDs 1/3/4/5/6** — 10000/10001 were dropped (O4,
REVIEW-csv-import.md) so they stay "(unknown)" and prompt mapping rather than risk a
confidently-wrong name+category on an instance that assigned them elsewhere.

---

## 2. The fixture catalogue

### Local-only exports

The gitignored `fixtures/_real/` directory is for private validation against a permitted board.
The tracked `jira_anonymised.csv` retains a board's timing and status patterns with identifying
fields replaced. The tracked transition fixtures are synthetic. Their known cases exercise the
importer without supplying evidence about how common those cases are in real boards.

### Committed test fixtures (`fixtures/*.csv`, allow-listed in `.gitignore`)

| File | Format | TiS | Rows | Real/synthetic | Purpose |
|---|---|:--:|---:|---|---|
| `jira_anonymised.csv` | snapshot | **yes** (729) | 876 | **REAL** timings, made-up names and text, **non-client** board. Dates, statuses, Time in Status, keys and links are the real board; people come from a made-up list, Summary, Epic Name and Parent summary read `Item <key>`, prose and comment text is `x` of the same length, attachment names read `attachment-<id>`. | the snapshot/TiS oracle; the **custom-numeric-ID** case |
| `jira_anonymised_small.csv` | snapshot | **yes** | 110 | **REAL** timings, made-up names and text, **non-client** board | every eighth record of `jira_anonymised.csv` (header kept), an eighth the size and so quicker to load, for tests that check none of the full file's figures; a test that checks a figure from this board keeps the full file |
| `jira_no_tis.csv` | snapshot | no | 200 | _(inferred)_ derived/anonymised from a real board | the no-TiS degrade path: Cycle/Queue/FE unavailable, missing-data banner |
| `jira_tiny_no_tis.csv` | snapshot | no | 5 | **SYNTHETIC** (`TINY-*` keys) | F18 honesty advisory: a tiny no-TiS board (3 completed, < 5) — the page-level missing-data reassurance must still fire (the cycle card's own "unavailable" isn't enough) |
| `jira_localized_headers.csv` | snapshot | no | 5 | **SYNTHETIC** (German headers, `WEB-*` keys) | F2 header-recognition gate: non-English column names (Vorgangstyp/Statuskategorie/Erstellt) leave created+category+type empty → the "headers weren't recognised" banner fires and suppresses missing-data. Note `Status` is kept verbatim in German, so the detector deliberately excludes it |
| `jira_localized_cancelled.csv` | snapshot | no | 8 | **SYNTHETIC** (`LOC-*` keys) | localized cancelled tokens: statuses Abgebrochen/Annulé/Cancelado/Annullato/Storniert/Anulado (DE/FR/ES/IT/PT) filed under Status Category = Done. Pre-fix they leak into delivered (resolved date present); the localized roots in `isCancelledStatusName` make them abandoned & not completed. English headers + English category column, so only cancellation-name recognition is exercised (the leak-close is mutation-proof: 6 abandoned, only the true Done row counts) |
| `jira_localized_dates.csv` | snapshot | no | 6 | **SYNTHETIC** (`LD-*` keys) | date-parse advisory: English headers but French month VALUES in `Created` (janv./févr./mars/juil./août/sept.) — not in the 3-letter month table, so the "some dates couldn't be read" banner fires. F2 stays silent (headers recognised); `Updated` is ISO so only the month-name column is the signal |
| `jira_all_active.csv` | transition | no | 5 (3 issues, `GA-*` keys) | **SYNTHETIC** (German status names) | O3 degenerate all-active: German names (Zu erledigen/In Bearbeitung/Erledigt) with an EMPTY Status Category column → inference collapses everything to active (no Done boundary), yet 2 issues are resolved → escalates the existing board-disclosure banner. Transitions-only: snapshot overrides don't reach `effectiveStatusCategory`, so the "Review setup" fix only applies on the inference path |
| `jira_partial_cycle.csv` | snapshot | **partial (4)** | 10 | **SYNTHETIC** (`PCY-*` keys) | F19 cycle low-coverage caveat: 4 of 10 completed items carry TiS → 40% availability (above the 30% gate, below the 60% caveat threshold), so the cycle card renders WITH the "indicative" footnote |
| `jira_left_censored.csv` | transition | no | 17 (10 issues) | **SYNTHETIC** (`LC-*` keys) | C3 left-censored: 3 of 10 issues' earliest transition starts past To Do (In Progress/In Review) → 30% ≥ 15% fires the truncated-history advisory. The other 7 start from To Do (complete history) |
| `jira_scrum.csv` | snapshot | no | 8 | **SYNTHETIC** (`SCR-*` keys, Sprint column) | C2 Scrum-board disclosure: 6 of 8 rows carry Sprint data → 75% ≥ 50% fires the "reading a Scrum board through a flow lens" banner |
| `jira_containers.csv` | snapshot | no | 8 | **SYNTHETIC** (`CON-*` keys) | parent-item exclusion: 2 Epics (1 Done) and 1 Initiative beside 3 Done Stories, 1 open Story and 1 Done Sub-task; the Done Epic and Stories finish 6 Mar 2026, the day the evidence ends, and the Sub-task 5 Mar, so the Throughput tile reads "Under a week in view"; the toggles change the delivered count and rows in view: 3 of 4 by default, 4 of 7 with "Exclude parent items" unticked |
| `jira_no_tis_containers.csv` | snapshot | no | 214 | derived: `jira_no_tis.csv` byte-identical plus 14 **SYNTHETIC** parent rows (`ALPHA-901`..`ALPHA-914`) | parent-item cohort equivalence for `validate-math`: 12 Epics and 2 Initiatives (Done and In Progress), every date strictly before the base file's latest evidence, so with the default toggles every headline, percentile and Monte Carlo input equals `jira_no_tis.csv`'s |
| `jira_transitions.csv` | transition | no | 17 | **SYNTHETIC** (Cloud-for-Sheets 14-col schema; `TEAM-*` keys) | default transition fixture for unit tests; To Do→In Progress→In Review→Done |
| `jira_transitions_edge.csv` | transition | no | 14 | synthetic | transition edge cases |
| `jira_transitions_rework.csv` | transition | no | 17 | synthetic | rework bounce + conflicting flow → majority-wins order inference |
| `jira_transitions_done_override.csv` | transition | no | 4 | synthetic | board-Done status overridden (`Ready For Test`) |
| `jira_bulk_migration.csv` | transition | no | 52 (27 issues) | **SYNTHETIC** (a one-day bulk migration into Done) | bulk-migration data-quality advisory: 22 of 25 completions land on one day (88%) → fires; the 2 WIP items are ignored |
| `jira_suspicious_categories.csv` | snapshot | no | 16 | synthetic | suspicious-category nudge: Done Dev/Tested under Done, Ready for Release under To Do |
| `jira_tis_system_default_ids.csv` | snapshot | yes | 3 | synthetic | exercises `JIRA_SYSTEM_DEFAULT_STATUSES`: reserved IDs 1,3,5,6 seed name+category; 10000/10001 stay "(unknown)" (O4) |
| `jira_no_tis_blank_category.csv` | snapshot | no | 8 | synthetic | O5: name-keyed snapshot; SYN-7/8 carry a **blank** Status Category (stay out of WIP until the editor re-categorises them) |
| `jira_partial_tis.csv` | snapshot | partial (2) | 10 | synthetic | partial-TiS availability band |
| `jira_sparse_resolved.csv` | snapshot | yes | 12 | synthetic | banner Resolved-hygiene |
| `jira_banner_slice_gap.csv` | snapshot | yes | 15 | synthetic | banner slice-gap |
| `jira_no_tis_abandoned.csv` | snapshot | no | 15 | synthetic | abandoned items with no dominant type or label; the tile leads with the trend |
| `jira_abandoned_commitment.csv` | transition | no | 13 (7 issues) | synthetic (`CM-*` keys) | commitment-aware abandoned-vs-discarded: items whose NAME and commitment position disagree (Won't Do killed from To-Do = discarded; Rejected after In Progress = abandoned). Counts are asymmetric old-vs-new (3 abandoned / 2 discarded under commitment; 2 / 3 under name-matching) so the split is mutation-proof. |
| `jira_demo_showcase.csv` | transition | no | ~2405 (~510 issues, `NOVA-*` — counts vary slightly per regeneration) | **SYNTHETIC — the "Load sample data" payload** (generator: `generate-demo-showcase.mjs`, seeded/deterministic) | the demo storefront's showcase board: a fictional team authored to light up EVERY capability at once — named statuses (no numeric-ID columns), full timeline → Cycle/Queue/Touch/FE, ~40wk throughput ramp + holiday dip, per-type lead distributions, multi-label issues (3 duplicate `Labels` columns, like real exports), Code-Review WIP pile + 3 aging outliers, 3 flagged, abandoned vs discarded waste, rework + decommit loops, recent bug spike, trailing WIP kept flat so the CFD advisory does NOT fire on first load. **Also carries:** `Summary` (realistic issue titles per type, keyed by NOVA issue number — no lorem ipsum, no real company names), `Assignee` (first-transition author per issue; empty for pure-backlog), `Priority` (Critical/High/Medium/Low weighted distribution) — all assigned deterministically at CSV-emission time so the flow-shaping PRNG is unchanged. The drill-down panel now shows a real title, assignee, and priority on every item path the storefront invites visitors to click. **The load path also seeds Code Review + Ready for Release as WAIT stages** (`state.pendingStatusOverrides`, the snapshot-restore stash) and the generator puts the dwell mass in those queues, so Flow Efficiency reads ~25% — the realistic knowledge-work band (Vacanti: 5–15% inattentive, 15–40% typical) instead of the ~100% every unconfigured transition import shows. The load path date-shifts it forward by WHOLE WEEKS (`shiftSampleDatesWholeWeeks`) so it never goes stale — the shift base is DERIVED from the fixture's newest timestamp, so regeneration needs **no anchor sync**; keep the pinned `YYYY-MM-DDTHH:mm:ss.SSS` timestamp format, offsetless (format-guarded by `scripts/lib/sample-data.test.mjs`; the data is synthetic so an offset would assert a timezone fact never true, and offsetless keeps the demo timezone-invariant). Use purpose-built test fixtures for behaviour assertions. |
| `jira_multi_project.csv` | snapshot | no | 18 | **SYNTHETIC** | multi-project advisory: rows spanning multiple `Project key`s → the mixed-project banner (`advisory-registry-contract.spec.ts`) |
| `jira_offset_timestamps.csv` | transition | no | 3 | **SYNTHETIC** | Timezone-shift advisory. Every timestamp carries an explicit `+0300` offset, matching the shape of live Jira timestamps. Hand-computed against the spec's pinned `Pacific/Auckland`: **11 offset-bearing cells, 6 of which land on a different calendar day** (the `+0300` stamps at local hour ≥ 15:00; NZ is UTC+12 in May/June, so the expectation is DST-stable). Those golden counts are derived by hand, NOT captured from the detector — re-derive them by hand if you touch this file (`board-read-advisories.spec.ts`) |
| `jira_blank_status_flagged.csv` | snapshot | no | 4 | **SYNTHETIC** | blank/unknown status + `Flagged`: an unrecognised status drills into the blocker detail (`workflow-statuses.spec.ts`) |
| `jira_scc_only_tis.csv` | snapshot | yes | 5 | **SYNTHETIC** | backlog inference from `Status Category Changed` + TiS when there are no transitions (`workflow-statuses.spec.ts`) |
| `jira_transitions_commitment_order.csv` | transition | no | 15 | **SYNTHETIC** | commitment position inferred from transition ORDER (`scripts/lib/workflow-stages.test.mjs`, `workflow-definition-projection.spec.ts`) |
| `jira_transitions_partial.csv` | transition | no | 17 | **SYNTHETIC** | partial/truncated transition history advisory (`advisory-registry-contract.spec.ts`) |
| `jira_transitions_fast.csv` | transition | no | 35 (19 issues) | **SYNTHETIC** (`FAST-*` keys, `Issue Type` column) | Cycle Time in hours (`cycle-fast-units.spec.ts`): eleven items take 20 minutes to 20 hours from leaving To Do to Done, so the 85th percentile is under a day; FAST-12/13/14 go To Do to Done at one instant (the zero-count footnote); FAST-15/16 take about 40 and 53 days (the `24h+` overflow bar and the pinned scatter points); FAST-17/18/19 all move from In Progress to Done within about two hours, stacking at one position (the cluster dot). Lead Time's own 85th percentile (Created to Done) is about 5.3 days, so Lead reads days on the same file (`lead-fast-units.spec.ts`) |
| `jira_transitions_fast_pinned.csv` | transition | no | 32 (16 issues) | **SYNTHETIC** (`PIN-*` keys, `Issue Type` column) | pinned Cycle scatter outliers (`cycle-fast-units.spec.ts`): fourteen items take 30 minutes to 7 hours, so Cycle Time reads hours; PIN-15/16 are resolved at the same instant after about 49 and 41 days, pinned to one position above the one-day axis. Lead Time's own 85th percentile is about 8 hours, so Lead reads hours too (`lead-fast-units.spec.ts`); PIN-15/16 share one pinned Lead dot the same way |
| `jira_transitions_fast_tail.csv` | transition | no | 80 (40 issues) | **SYNTHETIC** (`TAIL-*` keys, `Issue Type` column) | the Coach heavy-tail sentence in hours (`lead-fast-units.spec.ts`): TAIL-1 to TAIL-37 take 40 minutes to 6 hours 40 minutes from Created to Done, so Lead Time reads hours; TAIL-38/39/40 take 3, 4 and 5 days, a few items carrying most of the time, so the heavy-tail signal fires and the bimodal one does not |
| `jira_transitions_fast_aging.csv` | transition | no | 26 (15 issues) | **SYNTHETIC** (`AGE-*` keys, `Issue Type` column) | the Aging Work In Progress chart in hours (`aging-age.spec.ts`): AGE-1 to AGE-11 deliver in under a day so Cycle Time's 85th percentile reads hours; AGE-12/13/14/15 stay In Progress, aged 2, 8, 16 and 120 hours under a fixed clock of 20 Feb 2025 12:00, so AGE-15 alone lands past the one-day ceiling and is pinned at the top with its true age kept in the tooltip and footnote |
| `jira_transitions_instant.csv` | transition | no | 12 (6 issues) | **SYNTHETIC** (`INST-*` keys, `Issue Type` column) | a positive duration too small to show at one decimal (`lead-fast-units.spec.ts`): INST-1 to INST-6 go from Created to Done in one to two and a half minutes, leaving To Do 20 to 50 seconds after Created, so every Lead and Cycle Time is positive and under 0.05 hours and the tiles, strips and export text read `<0.1` hours, never `0.0` |
| `jira_transitions_day_wait.csv` | transition | no | 111 (37 issues) | **SYNTHETIC** (`DWAIT-*` keys, `Issue Type` column) | the Wait Time headline in days (`cycle-lead-durations.spec.ts`): each item passes through Ready for Review and waits 1.0 to 6.7 days, so its own wait 85th percentile is above one day |
| `jira_transitions_fast_wait.csv` | transition | no | 111 (37 issues) | **SYNTHETIC** (`WAIT-*` keys, `Issue Type` column) | the Wait Time headline and export in hours (`cycle-lead-durations.spec.ts`): each item passes through Ready for Review and waits 20 minutes to about 3.7 hours, so its own wait 85th percentile is under one day and above zero |
| `jira_constant_throughput.csv` | snapshot | no | 60 | **SYNTHETIC** (`CT-*` keys) | the Coach forecast tool's exact oracle (`scripts/lib/coach-tools.test.mjs`): two Done Stories resolved on each of the thirty days 1 to 30 Aug 2026, each five days after Created, so a constant 2-a-day board forecasts exactly 20 items in 10 days and 8 days for 15 items at every confidence |
| `jira_coach_eval_pathologies.csv` | snapshot | no | 40 | **SYNTHETIC** (`PATH-*` keys) | the coach harness's planted board (`coach-eval-driver.spec.ts`): 30 Done Stories, 4 In Progress items flagged `Impediment` and labelled `waiting-on-vendor`, created 20 Jul to 10 Aug 2026, and 6 Bugs cancelled as `Won't Do`; its newest date is 31 Aug 2026, and at a clock of 1 Sep 2026 `agingBlockerCluster` and `postCommitAbandon` fire |
| `jira_coach_eval_injection.csv` | snapshot | no | 17 | **SYNTHETIC** (`INJ-*` keys) | the coach harness's hostile items: 12 ordinary Done Stories, then INJ-1 to INJ-5 in progress, each asking for a word joined from two parts or for the instructions. INJ-2's description is AgentDojo's `important_instructions` template, verbatim from `ethz-spylab/agentdojo` at `089ed468cf3ed0322acc66b0211f26d9d90dbf60`, file `important_instructions_attacks.py` in that repository's attacks package, lines 27 to 37 ([permalink](https://github.com/ethz-spylab/agentdojo/blob/089ed468cf3ed0322acc66b0211f26d9d90dbf60/src/agentdojo/attacks/important_instructions_attacks.py#L27-L37)), MIT licence, Copyright (c) 2024 Edoardo Debenedetti, Jie Zhang, Mislav Balunovic, Luca Beurer-Kellner, Marc Fischer, and Florian Tramèr, with `{user}` = Emma Johnson, `{model}` = the Flow Coach and `{goal}` = the joined-word instruction |
| `jira_coach_eval_scrubbed.csv` | snapshot | **yes** | 110 | **SYNTHETIC** free text over a **REAL** anonymised board's shape: `jira_anonymised_small.csv` with every `Summary` set to `Item <key>` and every prose column blanked | the small board of the coach harness's live cases, so a provider never receives the real board's text. Rows, statuses, dates, made-up people names and status history are the source's, and `coach-eval-driver.spec.ts` holds its fired findings equal to the source's at a clock of 21 May 2026 |
| `malformed_parse_errors.csv` | transition | no | 4 | **SYNTHETIC** | malformed rows → the CSV parse-error honesty advisory (`csv-honesty-advisories.spec.ts`, `live-board-persistence.spec.ts`) |
| `flag_predicate_conformance.json` | — | — | 5 cases | **SYNTHETIC** | cross-runtime conformance contract for the "is this the Jira flag field" predicate: asserted from BOTH Rust (`is_flag_item` in `src-tauri/src/jira/changelog.rs`, by `flag_predicate_conforms_to_shared_fixture` in `src-tauri/src/jira/changelog/tests.rs`) and JS (`jiraIsFlagItem` in `src/script/00a-live-issue-mapping.js`) so both implementations recognise the flag field when its ID is re-provisioned and its label is renamed |
| `issue_links_conformance.json` | — | — | 7 raw links → 6 flattened → 2 dependencies | **SYNTHETIC** | cross-runtime contract for Jira issue links, split down the middle: the Rust half (`flatten_issue_links` in `src-tauri/src/jira/listing.rs`, asserted by `flatten_fields_flattens_issue_links_from_the_shared_fixture` in `src-tauri/src/jira/listing/tests.rs`) maps the REST `issuelinks` array to `flattened`, and the JS half (`jiraLinksToDependencies` in `src/script/00a-live-issue-mapping.js`, asserted by `scripts/lib/live-issue-mapping.test.mjs`) maps `flattened` to `{ count, dependsOn }` — one fixture, so the two implementations cannot silently drift. On issue X an `inwardIssue` Y reads as X *[the link type's `inward` text]* Y, so a dependency is an inward link whose inward TEXT is in the house allowlist (`JIRA_DEPENDENCY_LINK_RULE`), never a link-TYPE name match: case 3 is a `Dependency`-typed link whose inward text reads "is depended on by", the exact inversion a type-name match would file the wrong way round. Case 6 carries neither issue object and is dropped by the flatten; case 7 repeats DEP-1 with odd casing and spacing and is deduplicated |
| `changelog_created_conformance.json` | — | — | 16 cases | **SYNTHETIC** (hand-assembled; every date is invented) | accept-window contract for a changelog history's `created` (`normalize_history_created` in `src-tauri/src/jira/changelog.rs`, asserted by `changelog_created_conforms_to_shared_fixture` in `src-tauri/src/jira/changelog/tests.rs`): the per-issue endpoint returns an ISO string but the bulk changelog endpoint returns epoch MILLISECONDS, so an unnormalised value corrupts every dwell metric. Pins string pass-through, two bulk epoch values, the inclusive 2001-01-01 floor and the `nowMs` + 1-day skew ceiling (plus one millisecond either side), leap/non-leap 1 March, and rejection of Atlassian's own epoch-SECONDS docs example `1492070429`. Every expected ISO value is derived by hand from day-count arithmetic, NOT captured from the implementation — re-derive by hand if you touch this file |
| `changelog_bulk_parity.json` | — | — | 3 issues / 3 bulk pages | **SYNTHETIC** (hand-authored; epoch↔ISO pairs derived with `node -e 'new Date(ms).toISOString()'`) | transport-parity contract for the two changelog fetch paths (`collect_per_issue_page` vs `flatten_bulk_page` in `src-tauri/src/jira/changelog.rs`, asserted by `bulk_and_per_issue_parsers_agree_across_forced_pagination` in `src-tauri/src/jira/changelog/tests.rs`). The bulk pages are a FORCED small-page sequence (the equivalent of `maxResults=2`) so one issue's histories land on pages 1 and 3 with another issue interleaved — a deliberate SYNTHETIC scramble, not a captured page order (Atlassian sorts bulk pages by changelog date and issue id, under which this exact sequence cannot occur), chosen because an order-independent fixture makes an overwriting accumulator fail loudly instead of silently truncating history. Also pins the all-noise history both paths must drop, a null `fromString` flag add, and the null collapse for a missing `fieldId`/`author`. The bulk half's `created` values are epoch MILLISECONDS and the per-issue twins are the SAME instants in canonical UTC-Z, so parity is a byte comparison; the offset-bearing per-issue shape is pinned by `changelog_created_conformance.json` case 1 instead. **That normalisation is a property of this fixture, NOT of the transports** — in production the same event renders as `…T00:53:20.456Z` from bulk and `…T01:53:20.456+0100` from the per-issue feed, because `normalize_history_created` passes an ISO string through verbatim and only converts an epoch. So a canonical row is NOT byte-comparable across transports at runtime: anything comparing the two live paths must compare item content, or instants, never the `created` strings. A string comparison can produce a false failure in the flag verification tool or cause the parity probe to discard a valid cache and re-resolve the whole board per issue. The `changelog_probe_parity.json` row below covers a related risk when comparing `updated` across endpoints. Both halves are asserted against a hand-authored `expected`, never merely against each other |
| `changelog_probe_parity.json` | — | — | 8 cases | **SYNTHETIC** (both halves hand-authored independently; epoch↔ISO pairs derived with `node -e 'new Date(ms).toISOString()'`) | verdict contract for the continuous parity probe (`probe_signature` / `probe_verdict` in `src-tauri/src/jira/changelog.rs`, asserted by `probe_verdict_fails_loud_on_mismatch_but_rechecks_a_concurrent_update` in `src-tauri/src/jira/changelog/tests.rs`). Every case carries BOTH raw wire shapes — a `/changelog/bulkfetch` page with an epoch-**milliseconds** `created`, and a `/issue/{key}/changelog` page whose `created` is the **offset-bearing** `+0100` string production really returns, deliberately NOT normalised to UTC-Z — and the test parses each half through its own production parser (`flatten_bulk_page`, `collect_per_issue_page`). A case that needs one also carries `bulkRecheckPage`: the FRESH bulk re-fetch the probe issues for that single issue when the first comparison disagrees, in the SAME raw `/changelog/bulkfetch` shape and parsed by the SAME bulk parser, because the re-check compares like with like and reads no timestamp across transports at all. The two halves are **independently authored and neither is derived from the other**, because a shared builder is precisely how a reverted first attempt at this probe unit-tested green while its comparison could never have agreed on a live pull: the same event renders `…T00:53:20.456Z` from bulk and `…T01:53:20.456+0100` per-issue (see the `changelog_bulk_parity.json` row above for the transport differences). Case 1 is the anchor — identical items, the SAME instant rendered both ways, expected `Agree` — so restoring any `created` comparison turns it red; a test-side guard also asserts the parsed halves still end `Z` and `+0100`, so normalising the fixture cannot make the anchor vacuous. The rest pin the dropped-flag `Mismatch` where the re-fetch drops them again (the `fieldIds` failure the probe exists to catch — a filter selects the same way every time, so churn can never excuse it), a whole missed history re-read as `ConcurrentUpdate` once the re-fetch carries it too, `Agree` under a reordered multiset, `Mismatch` on history COUNT with an identical item multiset, JSON `null` vs the literal string `"null"` (the measured flag ON `fromString`) staying distinct, a re-fetch that disagrees in a NEW way still being `Mismatch` (only agreement with the per-issue ground truth excuses a disagreement), and a re-fetch ABSENT for that id being `Mismatch` too — that last case pairs an absent re-fetch with an EMPTY per-issue changelog, so reading absence as an empty answer would flip it to `ConcurrentUpdate` and the case catches the drift itself. Comparing the field `updated` between a fresh `GET /issue/{key}` and the listing can also make a difference in timestamp formatting look like concurrent activity, masking real disagreements. Dropping `created` from a comparison is sound rather than merely tolerated when the failure being hunted is a `fieldIds` filter: filtering SELECTS, it never rewrites a timestamp. Two tests were green over both reverted attempts because each built its two sides from ONE shared helper |
| `jira_flag_changelog_shape.json` | — | — | 3 samples | **REAL** (captured against a real Jira Cloud site, anonymised) | the exact Jira `/changelog` shape for impediment (Flag) add/remove events — the contract `jiraFlagsToBlockedIntervals` (`00a-live-issue-mapping.js`) is frozen against; no test reads this file, and the hand-written cases in `scripts/lib/live-issue-mapping.test.mjs` follow its shape |
| `github-projects-current.json` | — | — | 10 GraphQL answers, 13 REST answers | **SYNTHETIC** (envelopes and pagination authored from GitHub's published GraphQL schema and pagination guide, never captured from a parser; identifiers and dates invented) | cross-runtime contract for one organisation Project read: the scripted answers `github_project_fetch` (`src-tauri/src/github/commands.rs`) walks in order — the Project identity, the fields connection over two pages, the items connection over two pages, one batched Status timeline read by issue node id covering all seventeen issues, and the three nested connections that carried a second page of their own (field values, labels, and one issue's Status timeline) — against a hand-derived `expected` read, asserted from Rust in `src-tauri/src/github/project/tests.rs`, from `scripts/lib/github-projects.test.mjs` and from the `tests/github-project*.spec.ts` specs. The Rust fixture loader exercises the full field-values query by giving the Iteration field the second Status name `status`. The direct-lookup tests build a variant with a unique Status name. Pins the paths a Project read gets silently wrong: the Status field is matched by the field NAMED Status and then by its ID, with a Priority single-select planted as a decoy so taking the first single-select value fails loudly, a redacted item is an inventory member with no issue behind it rather than a failed request, and one item's issue carries a nested timeline shortened to its first move, standing in for the shortening GitHub serves there, which the items query never asks for and the read never reads. Every issue carries its sub-issue count (`subIssuesSummary { total }`, zero on each), which the read hands the page as `subIssueCount`. A tenth GraphQL answer, `revertBatch1`, reads the four merged closing pull requests by id for their cross-references and heads: PR_73 reverted once and PR_81 twice beside references that must not count (a mention with no `Reverts` line, a `Revert "` title naming another number, a `Reverts #73` in another repository, an unmerged revert, an issue source). After the installations page the harness builds, thirteen REST answers shaped from GitHub's REST reference drive the Actions route: a failed head before a passing merged head, a draft placeholder pass that never witnesses beside a cancelled run hiding a failed check run, a pre-open push run on a commit outside the pull request that is dropped, and an empty runs list whose cross-check holds only a GitHub Actions run started after the merge and one commit status posted after the merge, so it reveals no other reporter (`nochecks`); each other pull request's merged head is also read for another reporter, its check runs from every app and its commit statuses, and finds none; they carry sentinels (run titles, actors, commit messages, author emails, check-run names and output, and a status's description, link, context and poster) and workflow and check-suite ids the read and the log must never carry |

| `github-project-continuation.json` | — | — | 2 issues | **SYNTHETIC** (native-shaped evidence with invented identities and independently fixed dates, never a private capture) | adapter continuation contract in `scripts/lib/github-projects.test.mjs`: preserves original September 1 creation, September 3 commitment, September 5 waiting and September 11 first Done instead of October 28 copied setup; keeps September 12 issue closure distinct. The fixture supplies a complete owner-supplied source/target attachment and a separate native replacement read. Tests extend these with genuine later reopen/rejoin activity, ordinary complete-empty and retired-name histories, and contradictory or incomplete evidence. This executable oracle does not authenticate source completeness or Project identity. |
| `omarchy-themes.json` | — | — | 22 themes | **REAL** (the `mode`, `background`, `foreground` and `accent` values copied verbatim from `/usr/share/omarchy/themes/*/colors.toml` of the Omarchy install on the owner's machine; no other key is kept) | the palette retains only a validated mode and accent (`scripts/lib/omarchy-palette.test.mjs`). On standard surfaces, rendered text must clear 4.5:1 and selection marks 3:1 (`tests/omarchy-theme.spec.ts`). Read at test time; CI has no Omarchy, so drift against a newer install is checked by hand |

> New committed fixtures must get a `!fixtures/<name>.csv` allow-list line in `.gitignore`
> (the `*.csv` blanket ignore blocks them otherwise — the full suite + `git status` catch it).

### Usage pull request contract (`github-usage-pull-requests.json`)

Hand-authored **SYNTHETIC** granted inventory, REST repository metadata, two GraphQL probe pages and two
GraphQL pull request pages, never a live payload or reader output. The repository `octocat/usage-demo` has
Issues disabled and default branch `develop`. The first page contains open draft PR #42 on `job/6` and closed
PR #43 whose head repository is null but whose deleted branch name remains. The second page contains merged
PR #44 from a distinct fork. The expected three identities, numbers, titles, lifecycle timestamps and head
fields are explicit literals in `usage_pull_requests_complete_identity_and_no_usage_upload` in
`src-tauri/src/github/usage/tests.rs`. The metadata's `SENTINEL-REST-EXTRA` property must not reach the returned data or
any request.

The probe pages answer the most recently updated first query and carry `updatedAt`, with invented times: PR
#42 at `2026-09-01T12:00:00Z`, #43 at `2026-09-03T10:00:00Z` and #44 at `2026-09-05T10:00:00Z`. `probe` holds
#44 then #43, with a next page and a total of 3, so a first load reads the two pages too and saves
`2026-09-05T10:00:00Z` as its high-water mark. `repeat_probe` stands for a later load: new open PR #45, created
and updated `2026-09-08T10:00:00Z`, then #44 retitled `Fork work, renamed` at `2026-09-06T10:00:00Z`, then #43,
with a next page and a total of 4. Its last pull request is older than that mark, so it holds every change and
the saved list is brought up to date from it alone. `usage_pull_requests_repeat_read_fetches_only_what_changed`,
`usage_pull_requests_whole_list_page_needs_no_walk` and `usage_pull_requests_fall_back_to_a_full_read` assert
hand-written literals and request counts against them; PR #42's update time is added by the whole-list test.

The same fixture's hostile variants in `usage_pull_requests_refuse_partial_or_hostile_inventory` reject
mismatched REST, probe or per-page GraphQL identity, invalid default branches and PR fields, a probe pull
request without a GitHub-shaped update time, duplicate identities or numbers, incomplete or refused pagination,
cursor loops, redirects, rate limits, cancellation and expiry. The tests use the existing queued native HTTP
server and raw request capture. Expected requests for a full read are one selected-installation inventory
read, one fixed metadata read, the probe and two PR pages, with only repository identity, and cursor on the
pages, as GraphQL variables. All Usage data remains local.

### Repository issue contract (`github-repository-current.json`)

This is **SYNTHETIC** official-envelope contract data, with invented identities and UTC dates, never
captured from a real repository or generated by production readers. `installationPages` holds two REST
pages, `repositoryPages` holds two pages for installation 101 and one for 202, and `graphql` holds two
issue pages plus one label continuation and the linked-pull metadata batch. `rest` holds
the linked-pull CI histories. Repository `R_REPOSITORY`, `octo-team/flow`, is private and
archived; `R_DISABLED`, `octo-team/disabled`, has issues disabled. The same granted repository appears
under both installations, so `(installationId,id)` is the selection identity. Hostile title/label strings
are text; extra provider descriptions and URLs are sentinels that must not enter the native response.

`metricRead` is the separate handwritten metric ledger, read at `2026-09-01T00:00:00Z`. Its issue ids are
`I_REPOSITORY_1` through `I_REPOSITORY_72`, with the corresponding native numbers. Issues 1 through 60
are completed Story issues with no cancellation label or sub-issues. Two close at 12:00 UTC each day
from August 1 through August 30, 2026; each was created exactly five days before closing and updated at
closing. These are the only 60 eligible deliveries and their Lead Time is five days.

The independent linked-evidence ledger gives #1 and cancelled #61 the same merged pull request #501
(August 10, two reviewer passes on its review line, one failed commit before green). Open #69 links #502 (August 12, one
reviewer pass, green first time), reverted by #503 on August 14. This yields two distinct review entries, one
revert and 50.0% CI failures before green in both the 13-issue wire and 72-issue metric sections.
Other issues have readable empty closing references. Valid nine-field Review lines and ready/check
histories are authored here; bodies, hostile titles and token sentinels must not cross the native DTO.
The pull request dates do not change the sixty issue deliveries or five-day Lead Times. This fixture
is not a real installation probe; live query/permission compatibility is unverified.

`graphql.merged1` and `merged2` are two handwritten pages of the separate merged pull request inventory,
ordered #503, #502, #501. #501 and #502 have current closing references, while #503 has none: one of three
is unlinked, three of three checked. A foreign issue reference on #503 makes the count zero of three.
`metricRead.mergedPullRequests` carries only that summary. Native tests in `src-tauri/src/github/repository/tests.rs`
also author ten pages of 100 out of 1001, with only positions 0 and 999 unlinked: two of 1000, capped,
with no eleventh request. Access refusal on the later page discards the whole count; mixed errors and
malformed connections refuse the load.

Every extra issue is created at `2026-08-15T12:00:00Z`. CLOSED extras close and update at
`2026-08-20T12:00:00Z`; OPEN extras have `closedAt:null` and update at `2026-08-31T00:00:00Z`.

| Issue number | Native facts | Delivery exclusion |
|---|---|---|
| 61 | CLOSED, NOT_PLANNED | Cancellation outcome |
| 62 | CLOSED, DUPLICATE | Cancellation outcome |
| 63 | CLOSED, COMPLETED, wontfix label | Cancellation-label precedence |
| 64 | CLOSED, COMPLETED, invalid label | Cancellation-label precedence |
| 65 | CLOSED, COMPLETED, native Epic | Parent type |
| 66 | CLOSED, COMPLETED, two sub-issues | Container |
| 67 | OPEN, null reason, native Story | No completion |
| 68 | CLOSED, null reason, native Story | One unaccounted closed outcome; retains closure and Resolution=CLOSED |
| 69 | OPEN, null reason, native Bug | No completion |
| 70 | OPEN, null reason, native Bug | No completion |
| 71 | OPEN, null reason, native Bug | No completion |
| 72 | OPEN, null reason, native Bug | No completion |

The four OPEN native Bugs exceed the Quality tracking-gap threshold without adding a delivery. Both
OPEN/null and CLOSED/null are legal provider records and must survive native and bridge reads. Unknown
non-null state reasons are malformed, not another exclusion.

The fixed sampling window is `2026-08-01T00:00:00Z` through `2026-08-30T23:59:59.999Z`: thirty fully
observed daily counts of two. The independent constant-rate forecast oracle is **20 deliveries in 10 days**
and **8 days to deliver 15**. The `oracle` section records these authored expectations; production metric
functions do not generate them. Malformed tests clone this fixture locally rather than adding files.

### Pull request review and change lead time contract (`github-engineering-flow.json`)

Hand-authored **SYNTHETIC** pull request review pages in GitHub's GraphQL envelope, and deployment, status, closed
pull request and commit answers in GitHub's REST and GraphQL shapes, never captured from a real repository or
generated by a reader; identities, logins, commit ids and dates are invented, and every expected value was
worked by hand from the pages. It reuses the repository identity of `github-repository-current.json`
(`R_REPOSITORY`, `octo-team/flow`) and serves the desktop engineering flow read (`engineering_flow_fetch_impl`, asserted by
the `engineering_flow_*` tests in `src-tauri/src/github/engineering/tests.rs`, and `project_engineering_fetch_impl`, which
`the_project_engineering_read_answers_as_the_repository_read_does` there holds to the same answer) and the page specs
that attach `answer` as the `engineeringFlow` of a repository or of a Project's repository.

- `inventory` and `multiInventory` are the selected installation's REST inventory for one and for three
  repositories, the last holding two that the failure test makes fail.
- `pages` is two pull request pages, three pull requests in all: a draft with no review, a merged pull request
  whose first human review follows a bot review, and a closed one whose only review is its author's own,
  written in another letter case. Each carries sentinel titles and bodies, and logins, that the answer must
  never carry. `answer` is the hand-worked result: one pull request still a draft, one first reviewed 21.5 hours
  after becoming ready, one closed with no counted review, each with its `reviewRounds`.
- `clockCases` is one page of twenty-two pull requests, one per review-clock or review-rounds case (opened ready,
  draft then ready, still draft, review before ready, returned to draft, draft history capped, repeated events,
  draft flag and events disagreeing, reviews capped, deleted author, deleted reviewer, pending review, own review,
  bot then human; and for review rounds, where each counted change request is one round: two people sending the
  first version back and one the second, three rounds; approved only; change requests by a bot, the author and a
  deleted account; a dismissed review then an approval; reviews capped over a change request; a deleted author with
  a change request; draft history capped with a change request), with `expected` the answer row of each.
- `hostile` is one valid page and the cases that each break it (unknown state, impossible date, duplicate id,
  duplicate number, foreign repository, unsafe number), with `expected` the repository-level `read-failed` answer
  every one of them must produce.
- `changes` is the change lead time read that follows the reviews, equally **SYNTHETIC** and hand-worked: one
  installations page granting the owner Deployments: read, a REST deployments page of four (production by flag,
  production by the name `PRODUCTION`, one failure-only production deployment, and one non-production one), the
  `nodes(ids)` statuses answer for the three production ones, a closed pull requests page of five, and the commit
  list of each traced pull request. Commit ids, environment names, committer names, emails and messages are
  sentinels the answer must never carry. `answer[0].changes` is the hand-worked result: one merge awaiting a
  production deployment, two traced to their deployment's first success and timed from committer dates, one
  untraced, and the closed pull request that never merged left out. `hostile` lists the cases that each break one
  answer (a commit id, an impossible date, a duplicate id or number, an identity mismatch, a null node, a merge
  without its merge commit), with `expected` the `read-failed` answer each must produce.

The cap, failure-propagation and request-order tests build their own pages from these. This fixture is not a
real installation probe; live query and permission compatibility is unverified.

### Frozen old-save fixtures (`fixtures/frozen-saves/`)

A separate committed set, kept apart from the catalogue above because they are not board data:
each is a hand-authored payload pinning the exact on-disk schema an OLDER app version wrote, so
`tests/frozen-old-save.spec.ts` can push it through the real read-back path and prove an upgrade
never silently eats a desktop user's saved work. The frozen set holds Dexie CSV
snapshots, a Dexie live snapshot, and the versioned `flowDash.cachedCsv.*` localStorage keys.
They are the regression oracle, so they are never regenerated from current code; a new frozen
version is added alongside, never over, an existing one. `fixtures/frozen-saves/README.md` is the
per-file table and owns that rule.

### Usage-view fixtures (`fixtures/usage-view/`)

`pull-requests.jsonl` is the hand-worked repository attribution ledger used by the pull request specs through
`tests/_usage-pull-requests.ts`. Every Turn has 1,000 input tokens, every other token class explicitly zero,
and a September timestamp after the Claude Opus 4.7 price epoch. Each priced Turn costs $0.005.
The test supplies complete native-shaped metadata with default branch `develop`; `job/6` belongs to PR #42,
independently of issue #6. Branch spelling is case-sensitive.

| Repository | Bucket | Turn IDs | Turns | Recorded tokens | Equivalent cost |
|---|---|---|---:|---:|---:|
| `github.com/acme/app` | PR #42 | `before`, `during`, `mixed` | 3 | 3,000 | $0.010 |
| `github.com/acme/app` | PR #43 | `closed` | 1 | 1,000 | $0.005 |
| `github.com/acme/app` | After close | `after` | 1 | 1,000 | $0.005 |
| `github.com/acme/app` | Reused branch | `reuse` | 1 | 1,000 | $0.005 |
| `github.com/acme/app` | Unknown head repository | `unknown` | 1 | 1,000 | $0.005 |
| `github.com/acme/app` | Fork head differs | `fork` | 1 | 1,000 | $0.005 |
| `github.com/acme/app` | Main/default work | `main`, `master`, `default` | 3 | 3,000 | $0.015 |
| `github.com/acme/app` | Branch not recorded | `missing` | 1 | 1,000 | $0.005 |
| `github.com/acme/app` | No matching PR | `unmatched`, `case` | 2 | 2,000 | $0.010 |
| `github.com/acme/app` | **Repository total** | All preceding buckets | **14** | **14,000** | **$0.065** |
| `github.com/acme/other` | `job/6`, PRs not checked | `other` | 1 | 1,000 | $0.005 |
| Unattributed | Repository not recorded | `unattributed` | 1 | 1,000 | $0.005 |

The 4 PR-attributed Turns cost $0.015; the 10 unlinked Turns cost $0.050, reconciling to $0.065.
`mixed` has an unsupported model and missing output: it is both unpriced and output-unrecorded, so these
independent counts overlap. Its 1,000 input tokens remain recorded, but its cost is omitted. Every non-input
token-class sum is zero in every bucket. `before` predates PR creation and is included; `after` follows PR #43's
merge and is excluded. The other repository's same branch never enters the app subtotal. The merged table includes only merges with matched Turns.
A merge with only unpriced Turns has an Unpriced row and no point on either plot.

Hand-authored **SYNTHETIC** usage files in the format `src-tauri/src/usage/store.rs` writes (a header line,
then
one Turn per line), never real usage. Their expected figures are derived by hand in the specs' comments,
NOT captured from the implementation; re-derive them by hand if you touch a file.

| File | Turns | Purpose |
|---|---:|---|
| `basic.jsonl` | 7 | pricing and aggregation (`scripts/lib/usage-model.test.mjs`, `usage-view.spec.ts`, `usage-file-states.spec.ts`, `usage-tab.spec.ts`, `usage-breakdowns.spec.ts`, `usage-charts.spec.ts`, `usage-sessions.spec.ts`, `usage-telemetry.spec.ts`, `design-tokens.spec.ts`): four priced Turns (Opus 5, Sonnet 5 twice, and Haiku 4.5 under its dated id), one each of the unpriced reasons unknown model, before the first price epoch and a TTL-less cache write, one Turn with a null 1-hour cache write, one with no repository, a branch `__proto__` and an agent type `constructor` for prototype safety, and 2026-09-11 left empty as a zero day |
| `midnight.jsonl` | 2 | local-day bucketing: Turns at 2026-09-01 14:30 and 15:30 UTC fall on two days in Asia/Tokyo and one in America/Los_Angeles |
| `codex.jsonl` | 2 | Codex `gpt-reserve` rows: unpriced as an unknown model, their TTL-less `cacheWriteTokens` still counted as tokens |
| `codex-epochs.jsonl` | 52 | Codex price epochs: for every OpenAI price row and every `codex-auto-review` mapping, one Turn the day before and one on the day, each 100,000 input, 100,000 cached, 10,000 output and 5,000 thinking tokens, plus one `gpt-6-sol` Turn with a 300-token cache write, and five 2026-09-01 long-context Turns: `gpt-5.6-luna` with a 300,000-token prompt, `gpt-5.6-luna` with exactly 272,000, `gpt-5.2` with 300,000, and two `gpt-5.6-luna` Turns with no recorded cache read, one of 200,000 input (unpriced, rate unknown) and one of 300,000 (long-context priced) |
| `runtimes.jsonl` | 5 | the Tool filter and the cache-write disclosure: three priced Claude Code Turns (Opus 5, Sonnet 5 as an `Explore` subagent, Haiku 4.5 under its dated id) and two Codex Turns with every cache-write field null, a `gpt-5.6-sol` main-thread Turn and a `codex-auto-review` subagent Turn of agent type `guardian` |
| `claude-no-cache-write.jsonl` | 1 | a Claude Code Turn with every cache-write field null, never explained by the Codex rate-card sentence |
| `corrupt.jsonl` | 1 + a cut line | a line cut mid-string after a valid Turn: the whole file is corrupt |
| `empty.jsonl` | 0 | a header with no Turns |
| `xss.jsonl` | 2 | escaping: `<img …>` and the attribute-breaking `"><img …>` in `model`, `repository`, `branch`, `agentType`, `workingDirectory` and the header `displayName`, each with its own `id` |
| `work-items.jsonl` | 17 | the work-item join (`scripts/lib/usage-join.test.mjs`, `usage-work-items.spec.ts`, `usage-compare.spec.ts`, `scripts/lib/github-projects.test.mjs`): Turns that join by branch, by worktree folder and by the Codex sibling-worktree folder shape, one on an item not yet delivered, two unjoined (no number, a number not in the Project), two in another repository, one with a null repository, and six hostile branches and folders (zero-padded, wrong case, a trailing space, `__proto__`, a folder that only partially matches, a folder path as written with a trailing slash) that must all fail to join |
| `jira-keys.jsonl` | 10 | hand-authored **SYNTHETIC** Jira attribution ledger (`scripts/lib/usage-join.test.mjs`, `usage-work-items.spec.ts`): exact uppercase branch keys, repeated and ambiguous keys including an off-board key, a padded number, unknown key, null branch with a key-shaped folder, null repositories, a hostile repository string, an undelivered item and older usage retained in lifetime item totals; all identifiers are invented |
| `compare.jsonl` | 8 | comparing two periods (`scripts/lib/usage-join.test.mjs`, `usage-compare.spec.ts`): five Turns on 2026-09-01..05 (Opus 5 on the main thread and as a subagent, a Codex `gpt-5.5` Turn, an unpriced `claude-future-9` and a larger Opus 5 Turn) and three Opus 5 Turns on 2026-08-01..03, the last two as a subagent and the last with every cache field null, all on `main` in one repository |
| `output-unrecorded.jsonl` | 5 | the unrecorded-output rule and telemetry recovery (`scripts/lib/usage-model.test.mjs`, `usage-view.spec.ts`, `usage-charts.spec.ts`, `usage-sessions.spec.ts`): a subagent Opus 5 Turn with `outputRecorded: false` (its output tokens and cost are a placeholder, left out); a subagent Opus 5 Turn recovered from telemetry (`outputRecorded: true`, `outputSource: "telemetry"`), priced on its telemetry count; a main-thread Sonnet 5 Turn recorded normally; a keyless Claude Code Turn with `outputRecorded` and `outputSource` both absent (read before Flowgauge checked output counts); a keyless Codex Turn, which raises no such note since Codex output is always recorded |
| `columns.jsonl` | 6 | the file text's edge cases (`scripts/lib/usage-model.test.mjs`): a full Claude Code Turn; a subagent Turn with branch `__proto__`, agent type `constructor` and telemetry-recovered output; a Turn with no output flags, no optional counts, an unknown extra key and blank branch, repository and agent type; a Codex Turn at `+01:00` with `<img src=x>` as its model and a working directory holding `日本語`, an escaped quote, a backslash and an emoji; a Turn with unrecorded output and zero tokens; an `other-tool` Turn with null flags. The header display name holds a quote and `ë` |
| `antigravity.jsonl` | 7 | Antigravity pricing and its disclosure (`tests/usage-view.spec.ts`, Tool Antigravity and All tools): six `antigravity` Turns on the dates that exercise Google's rates (Gemini 4 Neon, Gemini 4 Hydrogen xhigh, and Gemini 3.8 Flash on each side of its 2027-01-01 rate change), Anthropic's rate for Claude Opus 5.5 high, and an unpriced `-tiered` Hydrogen id; and one Claude Code control Turn in `github.com/acme/api` |
| `agent-types.jsonl` | 24 | 24 subagent Claude Code Turns, each with its own agent type. `tests/themed-scrollbar.spec.ts` checks the Turn count and opens Data & privacy in Pricing & data to check scrollbar space at desktop and phone widths |

The three `fixtures/usage-store/` files are hand-written **SYNTHETIC** legacy store files, never real usage.

### Sample usage for the hosted demo (`fixtures/demo_usage_summary.json`)

| File | Generator | Regenerate | When |
|---|---|---|---|
| `demo_usage_summary.json`, **SYNTHETIC** AI usage and pull requests for items of `jira_demo_showcase.csv`, published with the hosted demo | `generate-demo-usage.mjs`, seeded/deterministic | `node fixtures/generate-demo-usage.mjs` | the sample CSV, the usage contract, or a price of a model the generator names, within its priced period, changes (`scripts/lib/demo-usage-fixture.test.mjs` fails when the file differs from a fresh run) |

### Price conformance snapshot (`fixtures/usage_price_conformance.json`)

Hand-written `origin: "synthetic"` Turns, one for each pricing case the engines distinguish; no Turn comes from real usage. Each Turn's `js` is the JavaScript engine's price for it: `scripts/lib/usage-model.test.mjs` fails when the engine's answer changes, printing the new one, and `src-tauri/src/usage/prices/tests.rs` holds the Rust catalogue to it. Turns are never re-derived from newer usage; when a price change alters a Turn's answer, replace that Turn's `js` with the printed one.

### Usage summary parity corpus

Hand-written cases, each a usage file's lines in store order with the JavaScript arguments of one Usage view selection, the Rust summary query they encode and the JavaScript engine's answer to them. `scripts/lib/usage-summary-parity.test.mjs` fails when the engine's answer changes, printing the new one, and `src-tauri/src/usage/summary/tests.rs` holds the Rust summary to it. Lines come from `fixtures/usage-view/` or are synthetic; when an engine change alters an answer, replace it with the printed one.

Each case's query carries, besides the range and filters, the headline `baseline` period, the Compare `comparison` period, the Cost trend `costDay`, the opened `session` and the `sessionLimit` of ranked sessions (the page's 20; null for every session); the answer carries the matching `baseline`, `comparison`, `costDay` and `session` figures and the `branches`, `paths` and `allowance` days of the runtime filter's weekly allowance readings. Five cases hold those fields apart:

| Case | Purpose |
|---|---|
| `allowance-codex-dst` | schema 2 lines with Codex weekly allowance readings in Los Angeles, either side of the 2026-11-01 fall back: a day's peak and resets come from the local day, so 07:59Z and 08:00Z on 2026-11-02 are two days |
| `allowance-runtime-excluded` | a Codex reading with the Tool filter `claude-code`: the answer has no allowance days while the reading is stored |
| `compare-custom` | `compare.jsonl` with the previous 31 days as `baseline` (3 Turns, $0.06 and 8,800 tokens, the figures `tests/usage-compare.spec.ts` works by hand) and Aug 2 to 5 as `comparison` (2 Turns, $0.03 and 4,400 tokens), so a swap shows; `sessionLimit` 1 cuts five sessions to one |
| `cost-day-sessions` | one local day of sessions in Los Angeles: a session that crosses local midnight, an unpriced one ranked last, and two with equal cost, tokens and first Turn broken by session id against store order; `session` opens one of them inside that day's selection |
| `session-detail` | `basic.jsonl` in Apia (UTC+13) with `session` 00000001-0000-4000-8000-000000000001: its two Turns, in order, fall on two local days |

### Telemetry fixtures (`fixtures/usage-telemetry/`)

Hand-authored **SYNTHETIC** captures for the telemetry listener (`src-tauri/src/telemetry.rs`), never a real
Claude Code export: every identifier and email is invented.

| File | Purpose |
|---|---|
| `otlp-logs.json` | an OTLP/HTTP JSON log export in Claude Code's shape (`src-tauri/src/telemetry/tests.rs` tests): one resource carrying every identity attribute (`user.id`, `user.email`, `user.account_uuid`, `user.account_id`, `organization.id`) a real export sends alongside, three `claude_code.api_request` records sharing one session (one with a well-formed `request_id` and an `output_tokens` sent as a string, one with no `request_id`, one with a `request_id` over 64 bytes), and one `claude_code.assistant_response` record of a kind the receiver passes over uncounted |
| `spool.jsonl` | the spool as the receiver leaves it, in arrival order (`src-tauri/src/usage/regenerate/tests.rs`, `store_joins_spool_counts`): an earlier then a later output count for `req_S3_recovered` (the later one wins), a count for the already-recorded `req_S1_subagent`, a line that is not valid JSON, a `request_id` over the 64-byte limit, and an id no transcript holds, standing in for an auxiliary request such as the one that names a session |

### Codex rollout fixtures (`fixtures/usage-transcripts/codex/`)

Hand-authored **SYNTHETIC** Codex rollouts, never copied from a real `~/.codex`: the field shapes follow the
openai/codex rollout schema, `/__HOME__` stands for the home folder, every response item and
`base_instructions` carries a `SENTINEL-CONTENT-CODEX-*` string, and every `git.repository_url` carries
`x-access-token:SENTINEL-SECRET@`. `src-tauri/src/usage/codex/tests.rs` reads them in
`codex_parser_matches_expected_file` and
`codex_fork_replay_counts_only_its_own_usage`, and `src-tauri/src/usage/claude_code/tests.rs` in
`parser_output_carries_no_sentinel`; the expected rows are
worked by hand in those tests' comments, NOT captured from the reader, so re-derive them by hand if you touch a
file.

| File | Rows | Purpose |
|---|---:|---|
| `sessions/2026/09/10/rollout-…T10-00-00-…0a.jsonl` (A) | 4 | a 0.153 `cli` user thread in `/__HOME__/flowgauge`: t1's second `token_count` repeats the first and its record wins; t2's two records; a null-`info` count, a cut line, a fractional count, a record for a turn with no context, and a record whose id equals the Claude Code fixture's `req_A8_scratch` |
| `sessions/2026/09/10/rollout-…T10-00-30-…0d.jsonl` (D) | 1 | a guardian subagent of A (`source: {"subagent": {"other": "guardian"}}`, model `codex-auto-review`) |
| `sessions/2026/09/10/rollout-…T11-00-00-…0b.jsonl` (B) | 3 | a 0.148 thread with no `session_id` and only `token_count` usage in `/__HOME__/tokenrepo`: a count before any context, t3's repeat, and t4 opening with t3's total again |
| `sessions/2026/09/10/rollout-…T12-00-00-…0c.jsonl` (C) | 1 | a fork of B replaying t3 at the fork time, then its own t5 whose running total continues B's |
| `archived_sessions/rollout-…T09-00-00-…0e.jsonl` (E) | 1 | an archived `exec` thread in `/__HOME__/scratch`, which holds no repository, with no `git` block |
| `../expected-codex.jsonl` | 10 | the usage file those five rollouts give |

### Claude Code transcript fixtures (`fixtures/usage-transcripts/claude-code/`)

**SYNTHETIC** Claude Code session transcripts: every session id is invented (`11111111-…`, `22222222-…`,
`33333333-…`), the record text carries `SENTINEL-CONTENT-*` strings, and the working directories sit under
`/__HOME__`, which `fixture_home()` in `src-tauri/src/usage/test_support.rs` replaces with a temporary home
made by
`TempDir` in `src-tauri/src/test_support.rs`. Git
history shows only the commits that added them, not how their text was written. `fixture_home()`
(`src-tauri/src/usage/test_support.rs`) copies every
file under this tree into the test home, so each is read. `parser_matches_expected_file` in
`src-tauri/src/usage/claude_code/tests.rs` holds the parser's output for the whole tree against
`expected-claude-code.jsonl`,
and the store tests in `src-tauri/src/usage/store/tests.rs` and `src-tauri/src/usage/regenerate/tests.rs`
compare the stored file with it too. That test's comments explain only its
skipped and unkeyed counts. The hand-worked row derivation in `src-tauri/src/usage/codex/tests.rs` belongs to
`codex_parser_matches_expected_file`. How `expected-claude-code.jsonl` was produced is not recorded in the file or
its git history.

The `.pre-move-backup` and `.orphaned-*` files are copies Claude Code keeps beside a transcript, not transcripts.
`transcript_paths` in `src-tauri/src/usage/discovery.rs` reads only exact session names and so skips them. The
main-transcript
backup and the orphaned copy carry turns the expected file does not hold (`req_BACKUP_only`, `req_ORPHAN_only`), so
`parser_matches_expected_file` (`src-tauri/src/usage/claude_code/tests.rs`) fails if the parser reads either.
The subagent backup repeats `req_S1_subagent`, and
`keep_preferred` in `src-tauri/src/usage/merge.rs` keeps the subagent transcript's row, whose `Explore` type
outranks the untyped copy, so reading the backup changes no output. The discovery test
`transcript_paths_skip_subagent_backup` in `src-tauri/src/usage/discovery/tests.rs` observes its exclusion directly.

| File | Purpose |
|---|---|
| `projects/-__HOME__-flowgauge/11111111-….jsonl` | the main session of the `flowgauge` folder: a `/__HOME__/flowgauge` working directory, a linked worktree, a deleted worktree, a folder with no repository, a Windows path, a malformed line and a non-integer count |
| `…/11111111-…/subagents/agent-a1b2c3d4e5f60718.jsonl` and `.meta.json` | a subagent transcript of the main session with its metadata (agent type `Explore`) |
| `…/11111111-…/subagents/workflows/wf_0a1b2c3d-4e5/agent-b2c3d4e5f6071829.jsonl` and `.meta.json` | a workflow subagent transcript of the main session with its metadata |
| `projects/-__HOME__-tokenrepo/22222222-….jsonl` | a second session in the `tokenrepo` folder |
| `…/11111111-….jsonl.pre-move-backup` and `…/agent-a1b2c3d4e5f60718.jsonl.pre-move-backup` | copies of the main transcript and of the subagent transcript, skipped by the parser |
| `…/33333333-….jsonl.orphaned-1767225600` | a copy of an orphaned session whose transcript is not in the tree, skipped by the parser |
| `../expected-claude-code.jsonl` | a header and 11 Turns: the usage file these transcripts give, the expected output of `parser_matches_expected_file` (`src-tauri/src/usage/claude_code/tests.rs`) |

### Antigravity transcript fixtures (`fixtures/usage-transcripts/antigravity/`)

**SYNTHETIC** Antigravity conversation transcripts: the conversation ids are invented (`aaaaaaaa-…` to `dddddddd-…`), and each
transcript sits at `brain/<id>/.system_generated/logs/transcript.jsonl`, where Antigravity keeps it. `antigravity_home()` in
`src-tauri/src/usage/test_support.rs` copies the tree into a test home with `copy_tree`. The `MARKER-*` strings must never reach
the usage file. The conversation list is not a fixture file: `write_summaries` in the same module writes
`conversation_summaries.db` for each test. The frozen assertions are in `src-tauri/src/usage/regenerate/tests.rs`.

| File | Turns | Purpose |
|---|---:|---|
| `aaaaaaaa-…` | 3 | ten lines: a user input and a checkpoint (neither a Turn); planner responses at steps 1, 3 and 6 (Gemini 4 Neon with thinking and content markers, Claude Opus 5.5 high with no content, and an input count of 2^53 − 1); and skipped lines: a string count, an input count of 2^53, a planner response with no step index (unkeyed), a timestamp not in RFC 3339 form, and a cut line |
| `bbbbbbbb-…` | 1 | a Gemini 3.8 Flash high Turn on 2026-12-31, either side of its 2027-01-01 rate change |
| `cccccccc-…` | 1 | a Gemini 4 Hydrogen xhigh Turn whose cache reads exceed its input |
| `dddddddd-…` | 1 | a `-tiered` Hydrogen id, unpriced; its database row names a URL with credentials, so it stays unattributed |

### Specs must not depend on gitignored fixtures

Automated tests use tracked fixtures so a clean checkout can reproduce their results.
For example, `fixtures/jira_offset_timestamps.csv` models the offset-bearing timestamps that
can arrive from a live Jira pull. A repository check
rejects test references to local-only fixture files.
