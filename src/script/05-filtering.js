// ============================================================================
// FILTERING
// ============================================================================
/**
 * @typedef {'type'|'status'|'statusCategory'|'resolution'|'priority'|'assignee'|'project'} SingleFilterKey
 * @typedef {'labels'|'components'|'sprints'} MultiFilterKey
 * @typedef {{key: SingleFilterKey, multi?: false, label: string, values: string[]} |
 *   {key: MultiFilterKey, multi: true, label: string, values: string[]}} FilterColumn
 */

// The workflow configuration as the dashboard holds it: the six values the shared row rules read to
// classify a work item. Each rule takes it as an optional input and reads this when none is handed in.
/** @returns {MetricWorkflowConfig} */
function dashboardWorkflowConfig() {
  return {
    completionRule: state.completionRule,
    abandonedRule: state.abandonedRule,
    inputFormat: state.inputFormat,
    statusCategoriesById: state.statusCategoriesById,
    statusCategoriesKeyedByName: state.statusCategoriesKeyedByName,
    inferredCategoryBaseline: state.inferredCategoryBaseline,
  };
}

// Preserve the public options/default signature while the checked resolver owns the rule.
/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] */
function effectiveStatusCategory(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  return effectiveStatusCategoryWithConfig(row, workflowConfig);
}

// The one predicate for "this import is a numeric-id TiS snapshot, so the stage editor
// is category-LIMITED": row.status (a name) isn't a key in the numeric-id-keyed category
// map, so effectiveStatusCategory (above) can't reach its current-status WIP/CFD/Done and
// falls back to Jira's raw Status Category column. The override panel's "cat limit" note
// and the workflow-config advisory's "how to fix" copy both gate on exactly this state —
// kept single-source here so the two can't drift apart.
function isTisSnapshotCatLimited() {
  return state.inputFormat === 'snapshot' && !state.statusCategoriesKeyedByName;
}

// "Completed" = counts as throughput. Excludes everything that reached a terminal
// cancelled state: isCancelled IS the abandoned/discarded union (classifyCancelled is
// total once a row is classifiable — a cancelled row is abandoned XOR discarded), so this
// reads byte-identically for a Jira row.
/** @overload @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {boolean|''} */
/** @overload @param {NormalizedIssue} row @param {number} index @returns {boolean|''} */
/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {boolean|''} */
function isCompleted(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (isCancelled(row)) return false;
  // GITHUB: delivered = a usable completion date (the first move into a Done column,
  // else the issue's close date) on an issue closed as COMPLETED, or on an OPEN issue whose
  // card sits in a Done column — the board's declared done point, as on the Jira path. Any
  // other close reason (REOPENED, one we could not read) and an unreadable state
  // are not delivery, whatever column the card sits in. The cancellation gate above
  // excludes native duplicate closures and the approved CLOSED-only label overrides.
  // state.completionRule picks between Jira's resolution and Status Category columns,
  // neither of which a Project card has, so it is not consulted here.
  if (isGithubRow(row)) {
    const { state: s, stateReason } = row.github;
    return getCompletionDate(row) !== null
        && ((s === 'OPEN' && effectiveStatusCategory(row, { workflowConfig }) === 'done') || (s === 'CLOSED' && stateReason === 'COMPLETED'));
  }
  switch (workflowConfig.completionRule) {
    case 'resolutionDone':
      return row.resolution && row.resolution.toLowerCase() === 'done';
    case 'statusCategory':
      return effectiveStatusCategory(row, { workflowConfig }) === 'done';
    case 'resolution':
      return row.resolution && row.resolution.trim() !== '';
    case 'both':
      return effectiveStatusCategory(row, { workflowConfig }) === 'done'
          && row.resolution && row.resolution.trim() !== '';
    default:
      return row.resolved !== null;
  }
}

// Abandoned vs. Discarded is decided by the COMMITMENT POINT, not the resolution
// name. An item that exits without delivery is ABANDONED (downstream waste / flow
// leak) if it crossed commitment — ever occupied an active/wait category — and
// DISCARDED (healthy options filtering, neutral) if it never did. This corrects the
// old pure-name split, which mislabeled a "Won't Do" closed straight from To-Do as
// abandoned waste (punishing good triage) and a "Rejected" killed mid-flight as
// discarded (hiding a real leak).

// The legacy name patterns, kept as named helpers. They do not DECIDE the split —
// they only (a) form the fixed "not delivered" union below and (b) serve as the
// no-history degrade chooser (state.abandonedRule === 'name').
/** @param {NormalizedIssue} row @returns {boolean} */
function abandonedByName(row) {
  const s = (row.status || '').toLowerCase();
  const r = (row.resolution || '').toLowerCase();
  if (isCancelledStatusName(s)) return true;
  if (r === "won't do" || r === 'wont do' || r === 'cancelled' || r === 'canceled') return true;
  return false;
}
/** @param {NormalizedIssue} row @returns {boolean} */
function discardedByName(row) {
  const s = (row.status || '').toLowerCase();
  return s.includes('discard') || s.includes('rejected');
}

// GitHub close reasons take precedence over the fixed CLOSED-only label overrides.
// NOT_PLANNED preserves its existing recognition even when the state is not CLOSED.
const GITHUB_CANCELLATION_CAUSES = Object.freeze({
  notPlanned: 'GitHub close reason: not planned',
  duplicate: 'GitHub close reason: duplicate',
  wontfix: 'GitHub label: wontfix',
  invalid: 'GitHub label: invalid',
});
/** @param {NormalizedIssue} row @returns {string|null} */
function githubCancellationReason(row) {
  if (!isGithubRow(row)) return null;
  if (row.github.stateReason === 'NOT_PLANNED') return GITHUB_CANCELLATION_CAUSES.notPlanned;
  if (row.github.state !== 'CLOSED') return null;
  if (row.github.stateReason === 'DUPLICATE') return GITHUB_CANCELLATION_CAUSES.duplicate;
  const labels = row.labels.map(label => label.toLowerCase());
  if (labels.includes('wontfix')) return GITHUB_CANCELLATION_CAUSES.wontfix;
  if (labels.includes('invalid')) return GITHUB_CANCELLATION_CAUSES.invalid;
  return null;
}

// The fixed not-delivered union: source close reasons/labels on GitHub, legacy names on Jira.
// The commitment-aware split below decides abandoned versus discarded independently.
/** @param {NormalizedIssue} row @returns {boolean} */
function isCancelled(row) {
  if (isGithubRow(row)) return githubCancellationReason(row) !== null;
  return abandonedByName(row) || discardedByName(row);
}

// Did the item ever cross the commitment point — occupy an active/wait category
// (_POST_COMMITMENT)? 3-rung degrade ladder:
//   1. transition/API timeline (row.flow): the engine's enteredActive flag. NOT
//      row.flow.committed — that's "first leave of To-Do", which counts a
//      To-Do→Done(cancelled) jump as committed, i.e. exactly the discard case.
//   2. snapshot + [CHART] Time in Status: any active/wait time in status recorded.
//   3. no history at all (plain snapshot, no TiS): unknowable → null; the caller
//      falls back to the name chooser (state.abandonedRule).
/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {boolean|null} */
function crossedCommitment(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (row.flow) return row.flow.enteredActive === true;
  if (row.timeInStatus && Object.keys(row.timeInStatus).length > 0) return hasPostCommitmentTimeInStatus(row, { workflowConfig });
  return null;
}

// The snapshot-no-history degrade picker, consulted ONLY when crossedCommitment is null
// and isCancelled is true. It decides the split by ABANDONED-ness alone — a cancelled
// row that isn't abandoned IS discarded, so classifyCancelled takes the complement and a
// separate discarded picker would be dead code. 'name' (default) reproduces the legacy
// split exactly; 'discarded' makes no waste claim without proof; 'abandoned' treats every
// untraceable cancellation as waste.
/** @param {NormalizedIssue} row @param {{workflowConfig: MetricWorkflowConfig}} options @returns {boolean} */
function abandonedForRule(row, { workflowConfig }) {
  switch (workflowConfig.abandonedRule) {
    case 'discarded': return false;
    case 'abandoned': return true;
    default:          return abandonedByName(row);
  }
}

// classifyCancelled is the SINGLE terminal-waste split decision, so a cancelled row
// gets exactly ONE class — abandoned XOR discarded — and can never be tallied in BOTH
// Waste tiles. The crossed!==null arm is complementary by construction (crossed vs
// !crossed). In the no-history name-chooser arm the legacy name predicates OVERLAP —
// abandonedByName (resolution Won't Do / Cancelled) and discardedByName (status contains
// 'rejected'/'discard') can BOTH match one row (e.g. status 'Rejected' + resolution
// 'Cancelled' under the default 'name' rule) — so we resolve it ONCE with abandoned-wins
// precedence: an item that looks like a flow leak is the conservative, flow-honest call
// over silently filing it as healthy triage. Don't reintroduce two independent split
// predicates — that double-counted the overlap.
/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {'abandoned'|'discarded'|'unclassified'|null} */
function classifyCancelled(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (!isCancelled(row)) return null;
  const crossed = crossedCommitment(row, { workflowConfig });
  if (crossed !== null) return crossed ? 'abandoned' : 'discarded';
  // GITHUB: every loaded Project row carries row.flow, so it splits above. This arm is
  // reached only before row.flow exists (the isAbandoned call inside computeTransitionFlow):
  // 'unclassified' means not yet classifiable and is never rendered. state.abandonedRule is
  // the Jira-snapshot degrade chooser and is never consulted for a GitHub card.
  if (isGithubRow(row)) return 'unclassified';
  return abandonedForRule(row, { workflowConfig }) ? 'abandoned' : 'discarded';
}

/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {boolean} */
function isAbandoned(row, { workflowConfig = dashboardWorkflowConfig() } = {}) { return classifyCancelled(row, { workflowConfig }) === 'abandoned'; }

/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {boolean} */
function isDiscarded(row, { workflowConfig = dashboardWorkflowConfig() } = {}) { return classifyCancelled(row, { workflowConfig }) === 'discarded'; }

// WIP = committed, started, not yet finished, not abandoned. In-flight = the
// active OR wait categories (a 'wait'/queue status — e.g. an overridden
// "ready 4 testing" — is still in-flight WIP, not done). Reads the effective
// category so a status-category override flows here, not just to the flow engine.
/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {boolean} */
function isWIP(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (isCompleted(row, { workflowConfig })) return false;
  if (isCancelled(row)) return false;
  // GITHUB: a CLOSED issue can never still be live work, whatever column it was left
  // in — closed without delivery (or an unreadable outcome) leaves BOTH cohorts. An
  // OPEN card is then decided by its mapped column exactly as a Jira row is, deliberately:
  // a Done-mapped column is no more evidence of live work than it is of delivery, and a card
  // with no column is evidence of neither. Don't "fix" this into a GitHub-only rule — the
  // same board state would then answer differently depending on which source it came from.
  if (isGithubRow(row) && row.github.state !== 'OPEN') return false;
  const cat = effectiveStatusCategory(row, { workflowConfig });
  return cat === 'active' || cat === 'wait';
}

// A GitHub card with no record of reaching its current Status: not aged, not in the CFD.
/** @param {NormalizedIssue} row @returns {unknown} */
function isStatusUnrecorded(row) {
  return isGithubRow(row) && row.github.unrecordedStatus;
}

// Parked work needs an actual work-start history; snapshot totals cannot prove a return.
/** @param {NormalizedIssue} row @returns {boolean} */
function isParkedAgingItem(row) {
  if (isCompleted(row) || isCancelled(row)) return false;
  if (isGithubRow(row) && row.github.state !== 'OPEN') return false;
  return effectiveStatusCategory(row) === 'todo' && row.flow?.enteredActive === true
    && row.flow.ageDays != null;
}

// Started and unfinished work: one cohort for all six aging sites (the aging chart, the SLE
// beyond-limit signal, the coach's three aging reads and the item-detail talking points). A
// GitHub card with no record of reaching its current Status has no work start to age
// from, and calendar age would stand in for one, so it counts as WIP but is not aged.
/** @param {NormalizedIssue} row @returns {boolean|null} */
function inAgingCohort(row) {
  return (isWIP(row) || isParkedAgingItem(row)) && row.created && !isStatusUnrecorded(row);
}

// Currently blocked: GitHub uses OPEN issues, including backlog and unplaced issues; Jira uses WIP.
// shared by the blocker clusters/KPI (13-blocker-clusters.js, 13b-headline-figures.js) and the item-detail
// blocked panel (24-item-detail.js), so the predicate can't drift between them.
/** @param {readonly NormalizedIssue[]} rows @param {MetricWorkflowOptions} [options] @returns {NormalizedIssue[]} */
function flaggedWipRows(rows, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  return rows.filter(r => r.flagged && (isGithubRow(r) ? r.github.state === 'OPEN' : isWIP(r, { workflowConfig })));
}

// Bug detection, case-insensitive and blind to the row's source: a name either tool gives the
// `defect` level counts on any row, so a GitHub row typed Incident is still a bug.
const BUG_TYPE_NAMES = new Set([...WORK_ITEM_TYPES.jira, ...WORK_ITEM_TYPES.github]
  .filter(type => type.level === 'defect')
  .map(type => type.name.toLowerCase()));

/** @param {NormalizedIssue} row @returns {boolean} */
function isBug(row) {
  return BUG_TYPE_NAMES.has((row.type || '').toLowerCase());
}

/** @returns {void} */
function applyFilters() {
  // Per-refresh cohort memo lifecycle: drop it here (state.filtered is about to become
  // a new array, which also invalidates it by identity) and reset the per-refresh call
  // counters the memo's test hooks read. See state.cohortMemo near getCompleted().
  state.cohortMemo = null;
  state._getCompletedGlobalCalls = 0;
  state._getCompletedComputes = 0;
  state._getCycleSeriesComputes = 0;
  // Same per-refresh lifecycle for the other filter memos, co-located so the
  // "computed once per refresh, invalidated at the single chokepoint" invariant is obvious:
  //  • _filteredRowsMemo — the type-skipping filtered-row sets the Quality cluster reuses
  //    (getFilteredRowsExcept/IgnoringDate); within a refresh state.rows/filters/dateRange
  //    are fixed, so a wipe here is the same explicit-reset mechanism state.cohortMemo relies on.
  //  • _throughputExtendBuilds — counts the priciest throughput grid builds (test hook).
  _filteredRowsMemo.rows = null;
  _filteredRowsMemo.map = new Map();
  state._filteredRowsComputes = 0;
  state._throughputExtendBuilds = 0;
  // Basis for per-chart date windows: everything the global filter does
  // EXCEPT the date range (filterRow skipDate=true). A chart with its own window
  // starts from this set and applies its window instead of the global one.
  state.filteredNoDate = state.rows.filter(row => filterRow(row, null, true));
  // state.filtered = filteredNoDate narrowed by the date window — the ONLY clause
  // skipDate bypasses (see filterRow). Deriving it avoids re-running the whole
  // column-filter inner loop a second time per row; .slice() keeps it a distinct
  // array (the memo above invalidates on identity) when no window is set.
  const { from, to } = state.dateRange;
  state.filtered = (from || to)
    ? state.filteredNoDate.filter(row => {
        const d = getDateWindowAnchor(row);
        return !!d && (!from || d >= from) && (!to || d <= to);
      })
    : state.filteredNoDate.slice();
}

// Per-refresh memo for the type-skipping filtered-row sets. The Quality cluster recomputes
// getFilteredRowsExcept('type') and getFilteredRowsIgnoringDate('type')
// twice each per Now refresh (renderQualityKPIs + renderBugChart; getOpenBugs +
// getClosedBugs) — identical full state.rows scans. Keyed on `${skipKey}|${skipDate}` so
// any key/window combination caches independently; invalidated in applyFilters() — the
// single chokepoint every filter/date/dataset change routes through (refresh()'s first
// act) — the same explicit-reset mechanism state.cohortMemo relies on, since within one refresh
// state.rows / state.filters / state.dateRange are fixed. The cached array is Object.frozen:
// multiple consumers now share ONE array, and every one immediately .filter()s it into a
// fresh array (never mutating the raw return), so freezing just enforces that contract.
/** @type {{rows: readonly NormalizedIssue[]|null, map: Map<string, readonly NormalizedIssue[]>}} */
const _filteredRowsMemo = { rows: null, map: new Map() };
/** @param {string|null} [skipKey] @param {boolean} [skipDate] @returns {readonly NormalizedIssue[]} */
function memoFilteredRows(skipKey, skipDate) {
  // TWO invalidation mechanisms, both needed:
  //  • applyFilters() wipes the map every refresh — catches filter / date-window changes
  //    (state.rows identity is unchanged across those), the normal product path.
  //  • the state.rows IDENTITY guard here — catches a direct state.rows swap that skips
  //    applyFilters (a new dataset assigned straight onto state, as several specs do);
  //    without it we'd serve the previous dataset's rows. This mirrors the house pattern
  //    of _coverageMemo, which keys on state.rows identity. (The advisory memos
  //    _missingDataMemo / _cfdAdvisoryMemo / _bulkMigrationMemo key on a COMPOSITE of rows
  //    AND statusCategoriesById — bulk-migration also state.completionRule — so a stage
  //    edit that re-derives categories without swapping rows busts them too.)
  if (_filteredRowsMemo.rows !== state.rows) {
    _filteredRowsMemo.rows = state.rows;
    _filteredRowsMemo.map = new Map();
  }
  const key = `${skipKey == null ? '' : skipKey}|${skipDate ? 1 : 0}`;
  const hit = _filteredRowsMemo.map.get(key);
  if (hit) return hit;
  // filterRow(row, skipKey, false) ≡ filterRow(row, skipKey) — both falsy skipDate apply
  // the date window — so this is byte-identical to the previous inline filters.
  const result = Object.freeze(state.rows.filter(row => filterRow(row, skipKey, skipDate)));
  _filteredRowsMemo.map.set(key, result);
  state._filteredRowsComputes = (state._filteredRowsComputes || 0) + 1;
  return result;
}

// Returns rows matching all current filters, optionally skipping one filter key.
// Used by the bug tracker to ignore the Issue Type filter (so setting Type=Story
// in the main filters doesn't hide the bug cluster below).
/** @param {string|null} [skipKey] @returns {readonly NormalizedIssue[]} */
function getFilteredRowsExcept(skipKey) {
  return memoFilteredRows(skipKey, false);
}

// Like getFilteredRowsExcept but also ignores the global date window. Used by
// present-moment inventory views (the open-bug backlog snapshot) where "what's
// open right now" is a stock the date filter must not hide. See filterRow's
// skipDate flag and renderBugStatusChart.
/** @param {string|null} [skipKey] @returns {readonly NormalizedIssue[]} */
function getFilteredRowsIgnoringDate(skipKey) {
  return memoFilteredRows(skipKey, true);
}

// ── Per-chart date windows ─────────────────────────────────
// A chart may OVERRIDE the global date range with its own window while still
// inheriting every other global filter (type, assignee, …). Charts with no
// override render from state.filtered exactly as before — zero behaviour change.

// Latest event date in the dataset (a completed item's completion date, else
// Created — via getDateWindowAnchor). Presets anchor here rather than the wall
// clock, so "Last 90 days" means the most recent 90 days of ACTIVITY — meaningful
// even for an old historical export whose data ended months ago. Returns null on an
// empty dataset.
/** @returns {Date|null} */
function datasetMaxEventDate() {
  // NOT the same thing as datasetCoverageEnd() in 05b-throughput-pool.js — do not merge. This one is the
  // latest flow EVENT (anchors presets, uncapped); that one is evidence REACH (capped
  // at now, includes Updated/transition timestamps) for the throughput bucketing.
  let max = null;
  for (const r of state.rows) {
    const d = getDateWindowAnchor(r);
    if (d && (!max || d > max)) max = d;
  }
  return max;
}

// Single source for the per-chart date presets: the popover buttons RENDER from this
// (so labels aren't duplicated in markup), presetWindow() reads the range math, and
// chartDateLabel() reads the label. Adding/renaming a preset is a one-line edit here —
// no markup/presetWindow/chartDateLabel lockstep. Windows anchor on the dataset's latest
// activity (max), matching the global date filter.
/** @type {{key: string, label: string, range: (max: Date) => ForecastDateWindow|null}[]} */
const CHART_DATE_PRESETS = [
  // N days = anchor day + (N-1) prior days, so the inclusive
  // [from, to] window spans exactly N distinct days (matches the MC sampling
  // preset walk-back in 18b-mc-sampling.js) — not N full days back from the anchor,
  // which double-counts the anchor day into an (N+1)-day span.
  { key: '30d', label: 'Last 30 days', range: (max) => {
      const f = new Date(max); f.setDate(f.getDate() - (30 - 1));
      const end = new Date(max); end.setHours(23, 59, 59, 999);
      return { from: startOfDay(f), to: end };
    } },
  { key: '90d', label: 'Last 90 days', range: (max) => {
      const f = new Date(max); f.setDate(f.getDate() - (90 - 1));
      const end = new Date(max); end.setHours(23, 59, 59, 999);
      return { from: startOfDay(f), to: end };
    } },
  { key: 'quarter', label: 'This quarter', range: (max) => {
      const q = Math.floor(max.getMonth() / 3);                  // 0..3
      const from = new Date(max.getFullYear(), q * 3, 1);
      const to = new Date(max.getFullYear(), q * 3 + 3, 0); to.setHours(23, 59, 59, 999);
      return { from, to };
    } },
  { key: 'all', label: 'All time', range: () => null },
];

// Resolve a preset key to a concrete { from, to } window anchored on the
// dataset's latest activity. Returns null for 'all' / unknown / empty dataset.
/** @param {string} key @returns {ForecastDateWindow|null} */
function presetWindow(key) {
  const max = datasetMaxEventDate();
  if (!max || key === 'all') return null;
  const p = CHART_DATE_PRESETS.find(p => p.key === key);
  return p ? p.range(max) : null;
}

// The effective window for a chart, or null = "follow the global filter". An
// entry exists ONLY for an active override — including the bound-less 'all'
// override ("show everything, ignore the global date"). "Reset to global"
// deletes the entry; its absence means follow-global.
/** @param {string} chartId @returns {(ForecastDateWindow & {preset?: string|null})|null} */
function chartWindow(chartId) {
  return state.chartDateRanges[chartId] || null;
}

// Same anchor rule as the global date filter (filterRow): a completed item matches
// on its completion date (Resolved, else Status Category Changed), every other item
// on Created — via the shared getDateWindowAnchor.
/**
 * @param {NormalizedIssue} row
 * @param {ForecastDateWindow} win
 * @returns {boolean}
 */
function withinChartWindow(row, win) {
  const d = getDateWindowAnchor(row);
  if (!d) return false;
  if (win.from && d < win.from) return false;
  if (win.to && d > win.to) return false;
  return true;
}

// Rows a given chart should draw from. No override → state.filtered (byte-for-byte
// the legacy behaviour). Override → the global non-date filter set narrowed to the
// chart's own window. Feed this into getCompleted()/series builders in place of
// the implicit global set.
/** @param {string} chartId @returns {NormalizedIssue[]} */
function getChartRows(chartId) {
  const win = chartWindow(chartId);
  if (!win) return state.filtered;
  return state.filteredNoDate.filter(r => withinChartWindow(r, win));
}

// Parent items group work rather than deliver it. Each source names them by type at the `parent`
// level; a GitHub issue is also one when it carries sub-issues, whatever its type.
/** @param {NormalizedIssue} row @returns {boolean} */
function isContainerRow(row) {
  return workItemTypeLevel(workItemTypeSource(row), row.type) === 'parent'
    || (isGithubRow(row) && Number(row.github.subIssueCount) > 0);
}

// The one parent-item gate: filterRow and the Usage view's delivered cohort both ask it.
/** @param {NormalizedIssue} row @returns {unknown} */
function isExcludedContainer(row) {
  return state.excludeContainers && isContainerRow(row);
}

// What state.childSplitExclusion may hold: `by-level` leaves out a row whose type is a child split
// in its own source, `none` leaves nothing out, and `tasks-by-name` is the rule of a Snapshot
// saved while the setting was an on/off switch, which only restoring such a Snapshot sets.
/** @type {readonly unknown[]} */
const CHILD_SPLIT_EXCLUSIONS = ['by-level', 'none', 'tasks-by-name'];

// The names the on/off switch left out, matched lower-cased, untrimmed and whatever the source.
// A frozen record of saved Snapshots: it never follows WORK_ITEM_TYPES.
const TASKS_BY_NAME_TYPES = new Set(['task', 'sub-task', 'subtask']);

// The one sub-task gate. A child split is a piece of a work item that is already counted, so
// counting it too inflates throughput.
/** @param {NormalizedIssue} row @returns {boolean} */
function isExcludedChildSplit(row) {
  if (state.childSplitExclusion === 'none') return false;
  if (state.childSplitExclusion === 'tasks-by-name') return TASKS_BY_NAME_TYPES.has((row.type || '').toLowerCase());
  return workItemTypeLevel(workItemTypeSource(row), row.type) === 'child-split';
}

/** @param {NormalizedIssue} row @param {string|null} [skipKey] @param {boolean} [skipDate] @returns {boolean} */
function filterRow(row, skipKey, skipDate) {
  // Independent of the Issue Type filter: it applies even under the carve-out
  // (skipKey === 'type'), because it is a delivery-unit decision rather than a user filter.
  if (isExcludedChildSplit(row)) return false;
  if (isExcludedContainer(row)) return false;
  // Apply column filters
  for (const fcol of state.filterableCols) {
    if (fcol.key === skipKey) continue;
    const sel = state.filters[fcol.key];
    if (!sel) continue;
    // If user has selected nothing, exclude everything
    if (sel.size === 0) return false;
    if (fcol.multi) {
      const rowVals = row[fcol.key] || [];
      if (rowVals.length === 0) {
        if (!sel.has('(none)')) return false;
      } else {
        if (!rowVals.some(v => sel.has(v))) return false;
      }
    } else {
      const v = row[fcol.key];
      if (!v || !String(v).trim()) {
        if (!sel.has('(none)')) return false;
      } else {
        if (!sel.has(String(v).trim())) return false;
      }
    }
  }
  // Date range: a completed item is windowed by its completion date (Resolved, else
  // Status Category Changed), in-flight work by Created — via getDateWindowAnchor.
  // skipDate bypasses the window for present-moment "inventory" views (e.g. the
  // open-bug backlog snapshot): an item still open today is part of the backlog
  // regardless of when it was filed, so a historical window must not hide it.
  if (!skipDate && (state.dateRange.from || state.dateRange.to)) {
    const d = getDateWindowAnchor(row);
    if (!d) return false;
    if (state.dateRange.from && d < state.dateRange.from) return false;
    if (state.dateRange.to && d > state.dateRange.to) return false;
  }
  return true;
}

// A single-value column's filter values over the supplied rows: its trimmed distinct values sorted, then
// "(none)" when a row is blank. Type is unbounded; other fields require 1–19 named values.
/** @param {SingleFilterKey} col @param {readonly NormalizedIssue[]} [rows] @returns {string[]|null} */
function singleValueFilterValues(col, rows = state.rows) {
  const vals = new Set();
  let hasEmpty = false;
  rows.forEach(r => {
    const v = r[col];
    if (v && String(v).trim()) vals.add(String(v).trim());
    else hasEmpty = true;
  });
  if (col === 'type' ? vals.size === 0 && !hasEmpty : vals.size === 0 || vals.size >= 20) return null;
  const sorted = Array.from(vals).sort();
  // Surface empty values as a selectable "(none)" entry so users can see and control them.
  // This is what lets in-flight items (empty Resolution, unassigned, etc.) survive filtering.
  if (hasEmpty) sorted.push('(none)');
  return sorted;
}

/** @param {SingleFilterKey|MultiFilterKey} key @returns {string} */
function prettyLabel(key) {
  const map = {
    type: 'Issue Type', status: 'Status', statusCategory: 'Status Category',
    resolution: 'Resolution', priority: 'Priority', assignee: 'Assignee',
    project: 'Project', labels: 'Labels', components: 'Components', sprints: 'Sprints'
  };
  return map[key] || key;
}

/** @param {readonly NormalizedIssue[]} rows @returns {FilterColumn[]} */
function buildFilterColumns(rows) {
  /** @type {FilterColumn[]} */
  const columns = [];
  // Type exposes every raw choice; other single-value fields keep their compact bound.
  /** @type {SingleFilterKey[]} */
  const candidates = ['type', 'status', 'statusCategory', 'resolution', 'priority', 'assignee', 'project'];
  candidates.forEach(col => {
    const sorted = singleValueFilterValues(col, rows);
    if (sorted) {
      columns.push({ key: col, label: prettyLabel(col), values: sorted });
    }
  });

  // Multi-value fields: labels, components, sprints
  /** @type {MultiFilterKey[]} */
  const multiColumns = ['labels', 'components', 'sprints'];
  multiColumns.forEach(col => {
    const vals = new Set();
    let hasEmpty = false;
    rows.forEach(r => {
      const arr = r[col] || [];
      if (arr.length === 0) hasEmpty = true;
      else arr.forEach(v => vals.add(v));
    });
    if (col === 'labels' ? vals.size > 0 || hasEmpty : vals.size > 0 && vals.size < 30) {
      const sorted = Array.from(vals).sort();
      if (hasEmpty) sorted.push('(none)');
      columns.push({ key: col, label: prettyLabel(col), values: sorted, multi: true });
    }
  });
  return columns;
}

/** @returns {void} */
function initializeDatasetFilters() {
  state.filterableCols = buildFilterColumns(state.rows);
  for (const col of state.filterableCols) state.filters[col.key] = new Set(col.values);
}
