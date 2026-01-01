// Checked completed cohorts, metric series and Flow Efficiency results.

// `state.cohortMemo`: per-refresh memo for the GLOBAL completed cohort + its derived lead/cycle series.
// A single Now-tab refresh re-derives the same cohort ~9-10x (renderKPIs alone 5x,
// then each chart renderer) — identical work every time, so it's cached.
//
// Why object-identity on state.filtered is a SOUND cache key: applyFilters() — the
// first thing refresh() (the single re-render entry point) does — reassigns
// state.filtered to a BRAND-NEW array, and every cohort- or completion-semantics-
// changing edit (filter change, status-category override, delivered rule) routes
// through refresh()->applyFilters. So a stale cohort can't outlive its inputs: a new
// array => identity miss => recompute. Direct renderKPIs()-only re-renders (SLE
// confidence picker, distribution toggles) leave state.filtered untouched AND don't
// change completion semantics, so reusing the cache across them is correct. Per-chart
// date windows pass a DIFFERENT array (getChartRows narrows state.filteredNoDate),
// so they miss the cache and compute fresh — never poisoning the global slot. A call that
// hands in a workflow configuration other than the dashboard's own (isDashboardWorkflowConfig)
// is computed fresh and never stored either. The memo also records the workflow configuration it was
// built under and answers only for that one, so a configuration changed without a refresh rebuilds the cohort
// instead of serving the old one; the category maps are remembered by their entries, so an in-place edit also
// rebuilds. Also
// cleared explicitly in applyFilters() so the lifecycle is obvious. The cached cohort
// and series are now Object.frozen before they leave these functions — pre-memo each
// call returned a fresh array, but now multiple consumers in a refresh share ONE cached
// array, so a stray in-place mutation (sort/splice) would silently corrupt every later
// consumer. Freezing ENFORCES the read-only contract (a violation throws loudly instead
// of corrupting the cache) at no meaningful cost; consumers already only read (.map into
// fresh arrays, percentile copies).

// True when the workflow configuration handed in is, value for value, the dashboard's own. The per-refresh
// memo holds the dashboard's cohort, so it serves and stores only such a call; any other configuration is
// computed fresh and never stored, exactly like a per-chart window.
/** @param {MetricWorkflowConfig} workflowConfig @returns {boolean} */
function isDashboardWorkflowConfig(workflowConfig) {
  return sameWorkflowConfig(dashboardWorkflowConfig(), workflowConfig);
}

// True when every key of `a` holds the identical value in `b`.
/** @param {Readonly<Record<string, unknown>>} a @param {Readonly<Record<string, unknown>>} b @returns {boolean} */
function sameWorkflowConfig(a, b) {
  return Object.keys(a).every(key => b[key] === a[key]);
}

// The category maps a workflow configuration holds; the memo remembers and compares them by their entries.
/** @type {readonly MetricWorkflowMapKey[]} */
const WORKFLOW_CONFIG_MAPS = ['statusCategoriesById', 'inferredCategoryBaseline'];

// The configuration the memo remembers: its own copy of each map's entries, so a later in-place edit of the
// dashboard's live map cannot change what the memo remembers. A nullish map is kept as is.
/** @param {MetricWorkflowConfig} workflowConfig @returns {MetricWorkflowConfig & Readonly<Record<string, unknown>>} */
function memoWorkflowConfig(workflowConfig) {
  const config = { ...workflowConfig };
  for (const key of WORKFLOW_CONFIG_MAPS) if (config[key]) config[key] = { ...config[key] };
  return config;
}

// True when both category maps are nullish, or both hold the same keys with identical values.
/** @param {Readonly<Record<string, unknown>>|null|undefined} a @param {Readonly<Record<string, unknown>>|null|undefined} b @returns {boolean} */
function sameCategoryMapEntries(a, b) {
  if (!a || !b) return !a && !b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && b[key] === a[key]);
}

// The memo answers only for the selection and the workflow configuration it was built under: scalars by
// identity, the category maps by their entries.
/** @param {readonly NormalizedIssue[]} rows @param {MetricWorkflowConfig & Readonly<Record<string, unknown>>} workflowConfig @returns {boolean} */
function cohortMemoHolds(rows, workflowConfig) {
  if (!state.cohortMemo || state.cohortMemo.ref !== rows) return false;
  const remembered = state.cohortMemo.config;
  return Object.keys(remembered).every(key => {
    // Refine only the membership query; map values are read after that check succeeds.
    const mapKey = /** @type {MetricWorkflowMapKey} */ (key);
    return WORKFLOW_CONFIG_MAPS.includes(mapKey)
      ? sameCategoryMapEntries(remembered[mapKey], workflowConfig[mapKey])
      : workflowConfig[key] === remembered[key];
  });
}

/**
 * @param {readonly NormalizedIssue[]} [rows]
 * @param {MetricWorkflowOptions} [options]
 * @returns {readonly NormalizedIssue[]}
 */
function getCompleted(rows = state.filtered, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  // Include Done tickets whose Resolved was never set but whose Status Category Changed
  // gives us a valid end timestamp (leadTime falls back to SCC in normalizeRows).
  // `rows` defaults to the global filtered set; per-chart date windows pass
  // a chart-scoped set via getChartRows(chartId).
  /** @param {readonly NormalizedIssue[]} src */
  const computeFor = src => src.filter(r => isCompleted(r, { workflowConfig }) && r.created && getCompletionDate(r));
  if (rows === state.filtered && isDashboardWorkflowConfig(workflowConfig)) {
    state._getCompletedGlobalCalls = (state._getCompletedGlobalCalls || 0) + 1;
    if (cohortMemoHolds(rows, workflowConfig)) {
      // A successful synchronous helper guard proves the memo exists.
      const memo = /** @type {NonNullable<typeof state.cohortMemo>} */ (state.cohortMemo);
      return memo.completed;
    }
    const completed = Object.freeze(computeFor(rows));
    state.cohortMemo = { ref: rows, config: memoWorkflowConfig(workflowConfig), completed, lead: null, cycle: new Map() };
    state._getCompletedComputes = (state._getCompletedComputes || 0) + 1;
    return completed;
  }
  // Per-chart window (rows !== state.filtered): compute fresh, never cached. Frozen too
  // so the return contract is uniform regardless of whether the cache was consulted.
  return Object.freeze(computeFor(rows));
}

// Returns the Lead Time series: the full time on the calendar from Created to Resolved (or
// Status Category Changed as fallback) across completed items. Lead Time is the single canonical series;
// Active Time and Cycle Time are separate cards, not alternate views of this one.
/** @param {readonly NormalizedIssue[]} [rows] @param {MetricWorkflowOptions} [options] @returns {LeadTimeSeriesResult} */
function getLeadTimeSeries(rows = state.filtered, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  // `rows` defaults to the global filtered set. The Lead Time chart passes its
  // per-chart window via getChartRows('leadTime'); KPI + aging callers stay global.
  const global = rows === state.filtered && isDashboardWorkflowConfig(workflowConfig);
  if (global && cohortMemoHolds(rows, workflowConfig)) {
    // A successful synchronous helper guard proves the memo exists.
    const memo = /** @type {NonNullable<typeof state.cohortMemo>} */ (state.cohortMemo);
    if (memo.lead) return memo.lead;
  }
  const completed = getCompleted(rows, { workflowConfig });
  const series = completed
    .map(r => ({ row: r, value: r.leadTime }))
    .filter(/** @returns {x is MetricSample} */ x => x.value != null);
  // Freeze before caching/returning so the shared series can't be mutated in place.
  const result = Object.freeze({ series: Object.freeze(series), totalCompleted: completed.length });
  // getCompleted(rows) above (re)built state.cohortMemo for the global ref, so store-back
  // is safe; per-chart windows fall through uncached.
  if (global && cohortMemoHolds(rows, workflowConfig)) {
    // A successful synchronous helper guard proves the memo exists.
    const memo = /** @type {NonNullable<typeof state.cohortMemo>} */ (state.cohortMemo);
    memo.lead = result;
  }
  return result;
}

// Returns the Cycle Time series across completed items, plus stats the card uses
// to decide between the "rendered" and "unavailable" states.
//   series             [{row, value}] — items with a computable Cycle Time, after
//                      any opt-in exclusions have been applied
//   totalCompleted     size of the cohort the series was drawn from
//   computableCount    items with a non-null Cycle Time (pre-exclusion)
//   excludedCount      items dropped because Cycle Time is null (no TiS data)
//   unworkedExcluded   items dropped because the exclude-unworked toggle is on
//                      AND the item never had any active-category time in status
//   availability       computableCount / totalCompleted, in [0, 1]
//   available          the ONE availability gate: true when availability reaches
//                      CYCLE_TIME_AVAILABILITY_THRESHOLD (which implies at least one
//                      computable item). Readers take this field and never restate
//                      the threshold.
//   noTodoCategorised  TiS data exists on some row but no status is categorised
//                      as 'todo' — in that case getCycleTime would silently return
//                      Lead Time (no time in status to subtract). Series is forced empty so
//                      the card surfaces the categorisation gap explicitly.
// The gate is computed pre-exclusion, so the exclude-unworked toggle can't flip a
// reader into the "unavailable" state.
// opts.precomputed = {hasAnyTis, hasTodoCategorised, inputFormat}, all-or-nothing, as with
// flowEfficiencyAggregate's precomputed bundle below. Omit it and the three are the dashboard's
// own (dashboardCycleFacts). Handed in, they are used as given, and the per-refresh memo serves
// and stores only a call whose three facts and workflow configuration equal the dashboard's own.
// opts.workflowConfig is the workflow configuration the row rules read; omitted, it is the
// dashboard's own, and a call that hands in another one hands in `precomputed` too.
const CYCLE_TIME_AVAILABILITY_THRESHOLD = 0.3;
// The three dataset facts the Cycle Time series depends on beyond its rows, as the dashboard holds them.
/** @returns {CycleDatasetFacts} */
function dashboardCycleFacts() {
  return {
    hasAnyTis: state.rows.some(r => r.timeInStatus && Object.keys(r.timeInStatus).length > 0),
    hasTodoCategorised: hasTodoCategorisedStatus(),
    inputFormat: state.inputFormat,
  };
}
/** @param {CycleTimeSeriesOptions} [opts] @returns {CycleTimeSeriesResult} */
function getCycleTimeSeries(opts = {}) {
  const excludeUnworked = !!opts.excludeUnworked;
  const { workflowConfig = dashboardWorkflowConfig() } = opts;
  // opts.rows lets the Cycle Time chart pass its per-chart window; KPI + aging
  // callers omit it and stay on the global filtered set.
  const rows = opts.rows || state.filtered;
  // The memo holds the series for the dashboard's selection under the dashboard's own dataset
  // facts. Facts handed in that differ from those describe another dataset, so that call is
  // computed fresh and never stored, exactly like a per-chart window.
  let global = rows === state.filtered && isDashboardWorkflowConfig(workflowConfig);
  if (global && opts.precomputed) {
    const own = dashboardCycleFacts();
    const handed = opts.precomputed;
    global = handed.hasAnyTis === own.hasAnyTis && handed.hasTodoCategorised === own.hasTodoCategorised
      && handed.inputFormat === own.inputFormat;
  }
  // Cycle is the priciest series (getCycleTime touches timeInStatus per row); serve
  // the global, per-toggle result from the per-refresh memo once we've built it.
  if (global && cohortMemoHolds(rows, workflowConfig)) {
    // A successful synchronous helper guard proves the memo exists.
    const memo = /** @type {NonNullable<typeof state.cohortMemo>} */ (state.cohortMemo);
    if (memo.cycle.has(excludeUnworked)) {
      const cached = memo.cycle.get(excludeUnworked);
      // The same key was just found, with no intervening mutation.
      return /** @type {NonNullable<typeof cached>} */ (cached);
    }
  }
  if (global) state._getCycleSeriesComputes = (state._getCycleSeriesComputes || 0) + 1;
  const completed = getCompleted(rows, { workflowConfig });
  // Detect the silent-equality failure mode before any per-row computation:
  // on the [CHART] path, getCycleTime = (end − Created) − To-Do time in status, so if TiS
  // data exists but the user hasn't categorised any status as 'todo', it subtracts
  // zero and silently equals Lead Time. We force the series empty and tag the result
  // so renderCycleTimeCard can show a distinct "no statuses categorised" message.
  //
  // This is a property of the (end−Created)−todoTime ALGEBRA, so it's scoped to the
  // [CHART] path only. On a transition import getCycleTime returns row.flow.cycleDays,
  // computed from the COMMITMENT point (first non-todo status) — not by subtracting
  // To-Do time in status — so it's correct and meaningful even with zero 'todo' statuses
  // (commitment then sits at creation, cycle = end − created). Applying the guard
  // there would falsely blank a perfectly computable Cycle Time card.
  const facts = opts.precomputed || dashboardCycleFacts();
  const { inputFormat } = facts;
  const { noTodoCategorised, items, computable } = cycleTimeItems(completed, workflowConfig, facts, getCycleTime);
  // getCycleTime returns null for six causes: no work-start signal (no TiS, or no
  // created|completion date); an inconsistent record (a recorded To-Do time in status more
  // than the rounding allowance above the elapsed calendar time); an unreadable record (a
  // stored To-Do time in status longer than the ceiling, or a To-Do total that is not
  // finite); a negative record (a To-Do time in status below zero); and a contradictory
  // record (a stored To-Do time in status more than the allowance longer than the item's
  // own dates); and a contradictory total (stored times that each pass and together are
  // more than the allowance longer than the item's own dates, whatever category they sit
  // in).
  // All are correctly EXCLUDED from the computable set, the availability
  // numerator, and the percentile distribution — the canon EXCLUDES skew rather than
  // flooring it (this mirrors computeLeadTime giving no Lead Time to a completion before Created). We split the
  // counts so the card can disclose each with accurate copy: a [CHART]-path completed row
  // that HAS TiS + created + a completion date but still yields null is unreadable,
  // negative, contradictory or contradictoryTotal by timeInStatusDefect, else inconsistent.
  let skewExcludedCount = 0;
  let unreadableExcludedCount = 0;
  let negativeExcludedCount = 0;
  let contradictoryExcludedCount = 0;
  let contradictoryTotalExcludedCount = 0;
  if (inputFormat !== 'transitions') {
    for (const it of items) {
      // it.row is drawn from `completed` (items = completed.map(...)), whose filter
      // already requires r.created && getCompletionDate(r) — those two conjuncts are
      // true by construction here, so only the TiS check is live.
      if (it.value == null && it.row.timeInStatus && Object.keys(it.row.timeInStatus).length > 0) {
        const defect = timeInStatusDefect(it.row, 'todo', { workflowConfig });
        if (defect === 'unreadable') unreadableExcludedCount++;
        else if (defect === 'negative') negativeExcludedCount++;
        else if (defect === 'contradictory') contradictoryExcludedCount++;
        else if (defect === 'contradictoryTotal') contradictoryTotalExcludedCount++;
        else skewExcludedCount++;
      }
    }
  }
  const availability = completed.length > 0 ? computable.length / completed.length : 0;
  const series = excludeUnworked ? computable.filter(x => hasPostCommitmentTimeInStatus(x.row, { workflowConfig })) : computable;
  const unworkedExcluded = computable.length - series.length;
  // "no work-start signal" exclusions (no TiS), kept distinct from skew exclusions so
  // each gets its own honest footnote line in renderCycleTimeCard.
  const excludedCount = completed.length - computable.length - skewExcludedCount - unreadableExcludedCount - negativeExcludedCount - contradictoryExcludedCount - contradictoryTotalExcludedCount;
  // Freeze before caching/returning so the shared series can't be mutated in place
  // (when excludeUnworked is false, `series` IS the `computable` array, so a stray
  // sort/splice by any consumer would corrupt every other consumer this refresh).
  Object.freeze(series);
  const result = Object.freeze({
    noTodoCategorised,
    series,
    // The full completed cohort (frozen by getCompleted), exposed so consumers that
    // need every completed row — not just the computable `series` — reuse it instead
    // of a second getCompleted pass (the reopen caveat in renderCycleTimeCard).
    completed,
    totalCompleted: completed.length,
    computableCount: computable.length,
    excludedCount,
    skewExcludedCount,
    unreadableExcludedCount,
    negativeExcludedCount,
    contradictoryExcludedCount,
    contradictoryTotalExcludedCount,
    unworkedExcluded,
    availability,
    available: availability >= CYCLE_TIME_AVAILABILITY_THRESHOLD,
  });
  if (global && cohortMemoHolds(rows, workflowConfig)) {
    // A successful synchronous helper guard proves the memo exists.
    const memo = /** @type {NonNullable<typeof state.cohortMemo>} */ (state.cohortMemo);
    memo.cycle.set(excludeUnworked, result);
  }
  return result;
}

// The ONE cycle-unavailable reason ladder — shared by renderCycleUnavailableHtml
// (19-cycle-time-card.js) and the AI coach's account of the same absence
// (AI_CYCLE_UNAVAILABLE_WHY, 07d-coach-ai-tools.js) so the card and the coach can never
// classify the same board differently. Takes a getCycleTimeSeries() result
// (any rows arg) and returns:
//   null                — Cycle Time IS available (availability gate cleared)
//   'no-completions'    — the cohort itself is empty (with zero completions the two
//                         reasons below would misattribute the cause to a missing field
//                         the export may well contain)
//   'no-todo-category'  — TiS data exists but nothing is categorised 'todo'
//   'below-coverage'    — some/no TiS coverage, but under the availability threshold
/** @param {CycleTimeSeriesResult} cycleStats @returns {CycleUnavailableReason} */
function cycleUnavailableReason(cycleStats) {
  if (cycleStats.available) return null;
  if (cycleStats.totalCompleted === 0) return 'no-completions';
  if (cycleStats.noTodoCategorised) return 'no-todo-category';
  return 'below-coverage';
}

// The Active Time, in days, an item with this Cycle Time counts toward Flow Efficiency: the one rule
// the aggregate and its trend twin share. Active Time is part of Cycle Time, so up to the rounding
// allowance above it is export rounding and counts as the whole Cycle Time, the same item Wait Time
// reads as zero wait; further above, the record is inconsistent and the item is left out (null).
// Compared in whole ms: both figures are whole ms divided into days.
/** @param {number} active @param {number} cycle @returns {number|null} */
function flowEfficiencyActiveDays(active, cycle) {
  if (Math.round((active - cycle) * MS_PER_DAY) > TIME_IN_STATUS_ROUNDING_ALLOWANCE_MS) return null;
  return Math.min(active, cycle);
}

// Flow Efficiency aggregate = sum(Active Time) ÷ sum(Cycle Time) over completed items,
// as a percentage. The SINGLE source of this ratio: the Flow Efficiency KPI tile
// (renderKPIs) AND the AI-coach `lowFlowEfficiency` detector (computeFlowEfficiency) both
// call this, so the tile and the card can never show different numbers. Aggregated, not
// per-item-averaged, because averaging ratios is unstable on small samples; gated on
// cycleAvailable + a 3-item floor exactly like the tile (an FE number while the Cycle card
// reads "unavailable" would be a lie — getCycleTime ≈ Lead Time there). `pct` is a NUMBER
// (the detector compares it to FLOW_EFF; the tile applies its own .toFixed(1)). `active` is by
// definition a SUBSET of `cycle` (Wait = Cycle − Active), so active more than the rounding allowance
// above cycle (flowEfficiencyActiveDays) can only mean internally-inconsistent TiS data;
// those rows are excluded from both sums (never clamped — clamping would still distort the ratio) and
// counted in `skewExcludedCount`, which the tile discloses through inconsistentRecordNote, with a
// figure or without. An item with a Cycle Time and no Active Time because an active time in status is
// not a real duration (timeInStatusDefect) is counted per reason in `activeDefectCounts`; a closed
// Cycle Time gate counts none of either, since the tile then states the gate's own reason.
//
// renderKPIs passes its precomputed maps ({completed, activeByRow, cycleByRow, cycleAvailable, workflowConfig},
// built once for the Wait tile + FE trend) so this re-does no per-item work; the detector
// path omits them and this rebuilds them the SAME way the tile does (getCompleted() +
// unfiltered getCycleTimeSeries() + getActiveTime), so both inputs are identical.
/** @param {FlowEfficiencyInputs} [precomputed] @returns {FlowEfficiencyResult} */
function flowEfficiencyAggregate(precomputed) {
  let completed, activeByRow, cycleAvailable;
  /** @type {Map<NormalizedIssue, number>} */
  let cycleByRow;
  /** @type {MetricWorkflowConfig|undefined} */
  let workflowConfig;
  if (precomputed) {
    ({ completed, activeByRow, cycleByRow, cycleAvailable, workflowConfig } = precomputed);
  } else {
    completed = getCompleted();
    const cs = getCycleTimeSeries();   // intentionally unfiltered, mirroring the tile
    cycleAvailable = cs.available;
    activeByRow = activeTimeByRow(completed, getActiveTime);
    cycleByRow = new Map();
    cs.series.forEach(s => cycleByRow.set(s.row, s.value));
  }
  let activeMsSum = 0, cycleMsSum = 0, n = 0;
  let skewExcludedCount = 0;
  // A row counted here has a Cycle Time, so it is never contradictoryTotal.
  const activeDefectCounts = { unreadable: 0, negative: 0, contradictory: 0 };
  completed.forEach(r => {
    const active = activeByRow.get(r);
    const cycle = cycleByRow.get(r);
    if (cycle == null || cycle <= 0) return;
    if (active == null) {
      const defect = cycleAvailable ? timeInStatusDefect(r, 'active', { workflowConfig }) : null;
      // A non-null Cycle Time from this cohort excludes contradictoryTotal in every category.
      if (defect) activeDefectCounts[/** @type {keyof typeof activeDefectCounts} */ (defect)]++;
      return;
    }
    // Beyond the rounding allowance, active above cycle is an inconsistent record, left out
    // and disclosed like getCycleTime's, never clamped (clamping distorts the ratio).
    const countedActive = flowEfficiencyActiveDays(active, cycle);
    if (countedActive == null) { if (cycleAvailable) skewExcludedCount++; return; }
    activeMsSum += countedActive * MS_PER_DAY;
    cycleMsSum += cycle * MS_PER_DAY;
    n++;
  });
  const computable = cycleAvailable && cycleMsSum > 0 && n >= 3;
  return computable
    ? { computable: true, n, pct: (activeMsSum / cycleMsSum) * 100, skewExcludedCount, activeDefectCounts }
    : { computable: false, n, pct: null, skewExcludedCount, activeDefectCounts };
}
