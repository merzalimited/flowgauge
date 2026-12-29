// The date a row is "anchored" to for date-window membership: a COMPLETED item by
// its completion date (Resolved, else Status Category Changed — the same rule as
// getCompletionDate), every other item (in-flight, or abandoned-without-a-resolution)
// by Created. Shared by the global date filter (filterRow), the per-chart windows
// (withinChartWindow), and the preset anchor (datasetMaxEventDate) so the three can't
// drift. Critically: a Done item with a blank Resolved but a populated Status Category
// Changed is windowed by WHEN IT FINISHED (SCC), not when it was filed — otherwise it
// silently drops out of a date-scoped chart that throughput / Monte Carlo nonetheless
// count it in (getCompleted buckets on the same getCompletionDate). Both Resolved AND the
// SCC fallback are gated on isCompleted: a REOPENED row can carry a stale Resolved
// from a prior resolution while currently not-completed, and a WIP row's statusCategoryChanged
// is just its last category MOVE, not a completion — either way, still anchors on Created.
/**
 * @param {NormalizedIssue} row
 * @returns {Date|null}
 */
function getDateWindowAnchor(row) {
  // A completed row anchors on getCompletionDate, the date throughput / Monte Carlo bucket
  // on, so a date-scoped chart can't drop a row they count. The isCompleted gate keeps
  // everything else (in-flight, abandoned) on Created: an abandoned timeline row's
  // flow.completedMs is the Resolved/SCC fallback, never a first-Done date.
  return (isCompleted(row) ? getCompletionDate(row) : null) || row.created || null;
}

function computeTransitionFlow() {
  // Transition format: compute the per-issue flow result NOW — after the final
  // category map (incl. user overrides) is in place — and stash it on each row as
  // row.flow. getCycleTime / getActiveTime / getCommitmentAge prefer row.flow when set
  // (precedence: transition timeline > [CHART] > degrade), so Cycle / Wait /
  // Active / Flow-Efficiency all derive from the real timeline. catOf resolves a
  // status NAME via the category map (transition statuses are keyed by name); the
  // engine defaults unknown names to 'active'. Recomputed on every normalizeRows,
  // so a status-category override re-categorises the timeline on the next refresh.
  if (state.inputFormat === 'transitions') {
    const now = Date.now();
    // statusCategoriesById holds only flow categories; a null status looks up the key "null".
    /** @type {FlowCategoryOf} */
    const catOf = name => /** @type {FlowCategory|undefined} */ (state.statusCategoriesById[/** @type {string} */ (name)]) || 'active';
    state.rows.forEach(r => {
      // mapTransitionRows (02h-normalized-issues.js) gives every row of a transitions dataset its timeline.
      const transitions = /** @type {NonNullable<typeof r.transitions>} */ (r.transitions);
      // `end` (= resolution timestamp) must be null for in-flight items, else the
      // engine treats them as resolved. An item is "done" when it has a resolution
      // OR its current status sits in the Done category. Category is read through
      // catOf (the override-aware map), NOT the raw `r.statusCategory` column: a
      // status the user re-categorises away from Done (a board-misconfigured "Done"
      // that's really a review/wait state) must NOT be treated as resolved here, or
      // the flow engine would diverge from isWIP / the CFD departure pool / the
      // missing-data banner (all of which read effectiveStatusCategory). catOf seeds
      // from the same raw column pre-override (categorizeStatusForFallback maps
      // "Done"→'done'), so dropping the raw clause is behaviour-preserving until the
      // user actually overrides. (Don't reintroduce raw row.statusCategory
      // comparisons for current-status category decisions.)
      const isDone = !!(r.resolution && String(r.resolution).trim())
        || catOf(r.status) === 'done';
      // Completion DATE: the FIRST entry into a Done-category status from the
      // timeline (ActionableAgile / JiraMetrics canon), which OVERRIDES Resolved/SCC —
      // Resolved can lag the real Done-entry and the SCC rescue below is the LAST
      // transition (mis-dates a board with several Done statuses or a post-done edit).
      // null when the item never reached Done in its history (e.g. abandoned, or a
      // status the workflow def doesn't map Done) → fall back to Resolved, then the
      // rescue. Fed into the flow `end` so Cycle Time ends at the same moment
      // getCompletionDate reports (it reads row.flow.completedMs = this).
      // Abandoned items keep their Resolved/SCC completion semantics (like the rescue
      // below): they're never in the completed cohort, so a first-Done date would only
      // perturb the abandonment cluster's bucketing — and an abandoned item can sit in a
      // Done status (resolution 'Won't Do'), which firstDoneEntryMs would otherwise pick up.
      // A cancelled GitHub row, not yet splittable here, keeps its close date the same way.
      const opening = transitions[0];
      const createdMs = r.created?.getTime();
      const preIssueDone = isGithubRow(r) && !isCancelled(r)
        && ((r.github.state === 'OPEN' && catOf(r.status) === 'done')
          || (r.github.state === 'CLOSED' && r.github.stateReason === 'COMPLETED'))
        && createdMs != null && opening && !opening.from && catOf(opening.to) === 'done'
        && opening.at < createdMs;
      // A draft can join Done before its repository issue exists. Only a recorded later
      // non-Done -> Done move dates delivery; firstDoneEntryMs on a truncated timeline
      // could instead invent Created from a first move whose previous status is Done.
      const firstDoneMs = preIssueDone
        ? (transitions.find(t => t.at >= createdMs && t.from && catOf(t.from) !== 'done' && catOf(t.to) === 'done')?.at ?? null)
        : (isDone && !isAbandoned(r) && !(isGithubRow(r) && isCancelled(r)))
          ? firstDoneEntryMs(transitions, r.created, catOf) : null;
      // Defensive fallback for an incomplete export: a Done item carrying NEITHER
      // a Resolved date NOR a Status Category Changed date (the user didn't tick
      // the SCC column, and there's no resolution date) has no end-date signal.
      // Without help it silently drops out of the completed cohort — getCompleted()
      // gates on getCompletionDate, and a null end makes computeFlowFromTransitions
      // report resolved=false → no Cycle Time. We synthesise the done-time from the
      // FIRST entry into Done (firstDoneMs; the move that completed it), falling back to
      // the last transition only when no Done entry is on the timeline, and write it to
      // the cohort-visible field (NOT just a local `end`), so the item joins the completed
      // cohort — Cycle Time, Lead Time, and the Delivered count.
      // SCOPE/CAVEATS:
      //   • Excluded for abandoned items (!isAbandoned): they're never in the
      //     completed cohort, so synthesising their end-date would only perturb the
      //     abandonment cluster's event-date bucketing — out of this fallback's remit.
      //   • Only rescues items isCompleted under the user's completionRule (a
      //     category-only Done with empty Resolution still won't count under the
      //     default 'resolutionDone' rule — by design).
      //   • Zero transitions → no timestamp to borrow, so it honestly stays null
      //     rather than fabricating a done-date.
      //   • Throughput + Monte Carlo key off getCompletionDate too, so a rescued item —
      //     like ANY SCC-only completion — appears in the Throughput chart / KPI /
      //     forecast as well as Delivered.
      // r.flow is assigned below and rows are rebuilt on every pass, so getCompletionDate
      // here reads Resolved, then Status Category Changed.
      if (isDone && !isAbandoned(r) && !getCompletionDate(r) && transitions.length && !isGithubRow(r)) {
        r.statusCategoryChanged = new Date(firstDoneMs != null ? firstDoneMs : transitions[transitions.length - 1].at);
      }
      const fallbackEnd = preIssueDone
        ? (r.github.state === 'CLOSED' && r.github.stateReason === 'COMPLETED'
          && r.resolved && +r.resolved >= createdMs ? r.resolved : null)
        : getCompletionDate(r);
      const end = isDone
        ? (firstDoneMs != null ? new Date(firstDoneMs) : fallbackEnd)
        : null;
      r.flow = computeFlowFromTransitions(transitions, {
        created: r.created,
        end,
        now,
        catOf,
        currentStatus: isGithubRow(r) && transitions.length === 0 ? null : (r.status || null),
      });
      if (isGithubRow(r)) r.flow.firstDoneMs = firstDoneMs;
      if (preIssueDone && !end) r.flow.completionUnavailableReason = 'pre-issue-done';
      // Reopened (Done -> non-Done) count, read from the UNCAPPED raw timeline (the flow
      // intervals above are capped at first-Done, so they can't see post-Done reopens). Additive
      // on row.flow with no existing consumer, so the existing transition-path metrics stay
      // byte-identical; snapshot rows have no r.transitions/row.flow, so no snapshot estimate is
      // even possible. catOf is the same override/localization-aware resolver used for the flow.
      r.flow.reopenCount = countReopensFromDone(transitions, catOf);
      r.flow.reopened = r.flow.reopenCount > 0;
      // Refresh leadTime against the flow-aware completion: getCompletionDate reads
      // row.flow.completedMs (the first-Done-entry override), so leadTime computed at build
      // time (before row.flow existed) would be stale for a row whose completion moved.
      if (isDone) computeLeadTime(r);
      // Mirror the engine's per-status time in status onto the row's canonical timeInStatus
      // store (status-NAME keyed, the same key space state.statusCategoriesById /
      // statusIdNames use on the transition path). The flow precedence in
      // getCycleTime/getActiveTime/getCommitmentAge already reads row.flow directly, but
      // the OTHER timeInStatus consumers — hasTimeInStatusInCategories (the Cycle card's
      // exclude-unworked toggle), the getCycleTimeSeries `hasAnyTis` no-To-Do guard,
      // and the item-detail "Time in status" breakdown — read row.timeInStatus and
      // would otherwise see {} for every transition row (silent empty UI / a toggle
      // that blanks the chart). Populating it HERE (after detection + the flow build,
      // never before — the status-ID aggregation at the top of normalizeRows keys off
      // an EMPTY timeInStatus to take the name-fallback detection path) makes them all
      // work with no per-consumer special-case. The live tick is already folded into
      // the engine's open final interval, so the item-detail synthetic "live" row is
      // suppressed for flow-backed rows (see renderItemDetail) to avoid double-count.
      r.timeInStatus = r.flow.timeInStatus;
    });
  }
}

/** @param {DurationIssue} row @param {string} category @param {DurationResolverOptions} [options] @returns {TimeInStatusDefect|null} */
function timeInStatusDefect(row, category, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  return timeInStatusDefectWithConfig(row, category, workflowConfig);
}

/** @param {MetricWorkflowOptions} [options] @returns {boolean} */
function hasTodoCategorisedStatus({ workflowConfig = dashboardWorkflowConfig() } = {}) {
  return hasTodoCategorisedStatusWithConfig(workflowConfig);
}

/** @overload @param {DurationIssue} row @param {DurationResolverOptions} [options] @returns {number|null} */
/** @overload @param {DurationIssue} row @param {number} index @returns {number|null} */
/** @param {DurationIssue} row @param {DurationResolverOptions} [options] @returns {number|null} */
function getCycleTime(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  return getCycleTimeWithConfig(row, workflowConfig);
}

/** @param {DurationIssue & Partial<Pick<NormalizedIssue, 'github'|'status'|'transitions'>>} row @param {DurationResolverOptions} [options] @returns {number|null} */
function getActiveTime(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (isGithubAddedClosed(row)) return null;
  return getActiveTimeWithConfig(row, workflowConfig);
}

// Common predicate: does the row have > 0 ms recorded in any of the listed
// status categories? Requires TiS data — rows without TiS return false
// because we cannot tell whether they were worked or not from absence of
// data alone. hasActiveTime and hasPostCommitmentTimeInStatus both delegate here
// with different category sets.
/** @param {NormalizedIssue} row @param {ReadonlySet<unknown>} categories @param {MetricWorkflowOptions} [options] @returns {boolean} */
function hasTimeInStatusInCategories(row, categories, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (!row.timeInStatus) return false;
  for (const [id, ms] of Object.entries(row.timeInStatus)) {
    if (ms > 0 && categories.has(workflowConfig.statusCategoriesById[id])) return true;
  }
  return false;
}

const _ACTIVE_ONLY = new Set(['active']);
const _POST_COMMITMENT = new Set(['active', 'wait']);

// Returns true if the row has > 0 ms recorded in any active-category status.
// Exposed for the test suite (dashboard.spec.ts) — called via page scope, so it
// reads as "unused" to ESLint (which only lints index.html). Keep it.
/** @param {NormalizedIssue} row */
// eslint-disable-next-line no-unused-vars
function hasActiveTime(row) {
  return hasTimeInStatusInCategories(row, _ACTIVE_ONLY);
}

// Returns true if the row has > 0 ms recorded in any post-commitment category
// (active OR wait). Used by the Cycle Time card's exclude-unworked toggle —
// "unworked" should mean "no recorded time in status anywhere downstream of To Do",
// which is broader than "no active time in status" for workflows that route work
// through wait-category statuses like 'In Review' or 'Awaiting QA' before
// resolution. A row that spent two days in 'In Review' and resolved without
// touching 'In Progress' should NOT be classified as unworked here even
// though it has no active time in status.
/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {boolean} */
function hasPostCommitmentTimeInStatus(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  return hasTimeInStatusInCategories(row, _POST_COMMITMENT, { workflowConfig });
}

// Does this row carry a per-STATUS transition timeline (vs. only per-CATEGORY snapshot
// data)? Single source for the "counts as per-status timing" predicate — timeInCurrentStageDays
// (below), the blocker cluster's precision label, and the blocked-items panel badge all read it,
// so the definition can't silently diverge across the three.
/** @param {NormalizedIssue} row */
function hasPerStatusTiming(row) {
  return !!(row.flow && row.flow.intervals && row.flow.intervals.length);
}
// Time in current stage (KU time-in-process). Prefers the per-status entry from the
// transition timeline (flow.intervals: current status = last matching interval start);
// falls back to statusCategoryChanged (per-CATEGORY entry) on a snapshot. Extracted from
// currentStatusDwellDays (13-blocker-clusters) so cluster + panel can't drift; a negative
// result (skew: interval start / statusCategoryChanged ahead of now) degrades to null —
// not-computable — matching getCommitmentAge, so the badge never shows a fabricated "-Nd"
// (the old inline calc relied on a downstream d>=0 filter the panel badge didn't share).
/** @param {NormalizedIssue} row @param {Date} [now] */
function timeInCurrentStageDays(row, now = new Date()) {
  if (hasPerStatusTiming(row)) {
    const intervals = /** @type {NonNullable<typeof row.flow>} */ (row.flow).intervals; // hasPerStatusTiming proved row.flow
    const iv = [...intervals].reverse().find(i => i.status === row.status) || intervals[intervals.length - 1];
    const days = (+now - iv.start) / MS_PER_DAY;
    return days >= 0 ? days : null;
  }
  if (!row.statusCategoryChanged) return null;
  const days = (+now - +row.statusCategoryChanged) / MS_PER_DAY;
  return days >= 0 ? days : null;
}

// Begin a new dataset: detect this dataset's filterable columns AND reset every
// per-dataset session field (filters, date windows, advisory deviations, MC scenario)
// plus tear down the chart runtime + open overlays, so nothing bleeds from the previous
// dataset. Run by every ingest path (CSV upload, snapshot restore, live pull, sample).
function beginNewDataset() {
  closeBreakdownMenu();
  closeToolsPanel();
  usageDeactivate(true);
  state.filterableCols = [];
  state.filters = {};
  // Drop per-chart date windows: they hold concrete dates anchored to the
  // PREVIOUS dataset, which would silently match zero rows (blank chart) here.
  state.chartDateRanges = {};
  state.qualityMode = 'weekly';
  // Drop the last rendered blocked-episodes clustering: its clusters hold the PREVIOUS
  // dataset's rows, and the cluster-row click delegate must never open them here.
  state.blockerClustering = null;
  // Drop the previous dataset's cause tags and their store key; the live path and the
  // snapshot restore set the new dataset's immediately after this call. A CSV has none.
  state.causeTags = {};
  state.causeTagsKey = null;
  state.causeTagsReadIssue = null;
  // Drop the breakdown type-selection: its keys (issue types / labels) belong to
  // the previous dataset and would hide unrelated groups in the new one.
  /** @type {Set<unknown>} */ (state.breakdownHidden).clear();
  // Drop both advisory deviation sets: a new CSV has its own caveats; a stale
  // 'board-disclosure' dismissal must not pre-hide the new file's setup review, and a stale
  // 'missing-data' expansion must not pre-open the new file's banner (honesty) — every
  // advisory returns to its fresh-load default (startsInline inline, every other in the bell).
  state.dismissedNotifs.clear();
  state.expandedNotifs.clear();
  // Clear any prior pull's partial-load caveat. This runs for EVERY dataset (CSV / snapshot /
  // sample-data / live), so it stays null on every non-live path; the live path re-sets it
  // immediately after calling beginNewDataset when a pull was partial.
  state.livePartial = null;
  // A re-rendered dashboard rebuilds the (closed) drawer markup; keep the flag in sync.
  state.filtersDrawerOpen = false;
  // Drop the what-if pace multiplier: a scenario tuned for the previous dataset
  // must not silently scale the new one's forecast (the rebuilt control shows 1).
  resetMCScale();
  // ...and the split-rate range, for the same reason (the rebuilt control shows 1).
  resetMCSplit();
  // Drop the MC sampling-window brush: it holds concrete dates anchored to the
  // PREVIOUS dataset, which would silently narrow (or blank) the new one's pool.
  clearMCSamplingWindow();
  // In-viewport-first builds: a new dataset starts the user at the top, so
  // every chart re-defers until scrolled into view (or built on idle).
  // Disconnect any pending observers, then drop the whole per-chart runtime map
  // (built/observer/idleRebuild) so the new render re-defers from scratch.
  // Every key of chartRuntime holds a record.
  /** @type {ChartRuntime[]} */ (Object.values(state.chartRuntime)).forEach(rt => { if (rt.observer) { try { rt.observer.disconnect(); } catch (e) {} } });
  state.chartRuntime = {};
  // Destroy every Chart.js instance too, not just the observers: renderDashboard's
  // innerHTML rewrite detaches every canvas, so an off-tab chart from the PREVIOUS
  // dataset would otherwise stay alive (stale points, ResizeObservers, listeners)
  // until its tab is next opened. destroyAllCharts is the shared teardown (17b-chart-mount.js),
  // also called by liveReturnToEmpty.
  destroyAllCharts();
  state.kpiHasRisen = false;
  // Release the previous dataset's cached MC samples (see resetMCResultMemo).
  resetMCResultMemo();
  state.parentForecastMemo.clear();
  // Drop the previous dataset's "loaded snapshot" tag: its only other clear is an
  // exact-id match in deleteSnapshot, so a new CSV/sample/live pull would otherwise
  // keep the old snapshot row badged CURRENT over an unrelated dataset.
  state.currentSnapshotId = null;
  // Close details and clear the Epic Inspector's scenario and child filter. renderDashboard only
  // rewrites #dashboardContent, so either top-level overlay survives a new load and
  // would keep showing the PREVIOUS dataset over the newly loaded dashboard. Mirrors
  // loadSnapshot's stage-editor close (23b-snapshot-exchange.js) for the same reason — both
  // are no-op-safe when nothing is open.
  closeItemDetail();
  closeStageEditorModal();

  initializeDatasetFilters();
}
