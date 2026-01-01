// ============================================================================
// CYCLE TIME CARD
// ============================================================================
// The card has three visual states:
//   1. "rendered"    — scatter + histogram, like Lead Time, with an exclusion
//                      footnote when items were dropped from the cohort
//   2. "empty"       — the same shell with both charts collapsed to the shared
//                      message: nothing completed in the view, or the exclusion
//                      checkbox removed every computable item
//   3. "unavailable" — centred placeholder explaining why Cycle Time cannot be
//                      computed and what to change
// Spec gates the rendered state on availability ≥ 30% of the resolved cohort
// having a computable Cycle Time. See CYCLE_TIME_AVAILABILITY_THRESHOLD.

// Above the availability gate the card renders, but between the gate and
// CYCLE_LOW_COVERAGE_CAVEAT the percentiles are drawn from a minority of completed
// items (the excluded ones — epics/stories tracked via sub-tasks — may be
// non-random). Return a footnote caveat to prepend, or '' when coverage is healthy.
// Pure (no DOM / state) so it's unit-testable; the card prepends the result.
/** @param {number} availability @param {number} computableCount @param {number} totalCompleted @returns {string} */
function cycleCoverageCaveat(availability, computableCount, totalCompleted) {
  if (!(availability >= CYCLE_TIME_AVAILABILITY_THRESHOLD && availability < CYCLE_LOW_COVERAGE_CAVEAT)) return '';
  const pct = Math.round(availability * 100);
  return `Computed over ${pct}% (${computableCount} of ${totalCompleted}) of completed items, so treat these percentiles as indicative.`;
}

// The disclosure for items getCycleTimeSeries left out for their To Do time: the inconsistent record
// (skewExcludedCount, a To Do total more than the rounding allowance over the item's dates), then
// unreadableExcludedCount, negativeExcludedCount, contradictoryExcludedCount and
// contradictoryTotalExcludedCount (a To Do time that is not a real duration, or times that together
// outrun the item's dates): how many, why, and what to do, one sentence per reason. Shared by the
// rendered footnote and the unavailable state so the two cannot drift. Pure (no DOM / state); '' when
// there are none.
/** @param {Pick<CycleTimeSeriesResult, 'skewExcludedCount'|'unreadableExcludedCount'|'negativeExcludedCount'|'contradictoryExcludedCount'|'contradictoryTotalExcludedCount'|'totalCompleted'>} counts */
function cycleDefectNote({ skewExcludedCount, unreadableExcludedCount, negativeExcludedCount, contradictoryExcludedCount, contradictoryTotalExcludedCount, totalCompleted }) {
  const counts = { unreadable: unreadableExcludedCount, negative: negativeExcludedCount, contradictory: contradictoryExcludedCount, contradictoryTotal: contradictoryTotalExcludedCount };
  const defectNotes = TIME_IN_STATUS_DEFECTS
    .filter(defect => counts[defect] > 0)
    .map(defect => timeInStatusDefectNote(`${counts[defect]} of ${totalCompleted} excluded`, defect, 'a To Do status', 'Cycle Time'));
  const skewNotes = skewExcludedCount > 0 ? [inconsistentRecordNote(skewExcludedCount, totalCompleted, 'Cycle Time')] : [];
  return skewNotes.concat(defectNotes).join(' ');
}

// The exclusion checkbox's name, shared by its label and by the message that tells
// the reader to clear it, so the two cannot drift apart.
const CYCLE_EXCLUDE_UNWORKED_LABEL = 'Exclude items with no time in status after work started';
const CYCLE_ALL_UNWORKED_MESSAGE = {
  lead: 'No items left to chart in this view.',
  rest: `The "${CYCLE_EXCLUDE_UNWORKED_LABEL}" checkbox below is ticked, and that describes every item with a Cycle Time in this view. Clear it to chart them.`,
};

function renderCycleTimeCard() {
  const body = document.getElementById('cycleTimeCardBody');
  const subtitle = document.getElementById('cycleTimeSubtitle');
  if (!body) return;
  if (state.githubRepository) {
    destroyChart('cycleScatter');
    destroyScatterPanels('cycleScatter');
    destroyChart('cycleHist');
    renderDiagnosticTakeaway('cycleDiagnosticTakeaway', null);
    if (subtitle) subtitle.textContent = '';
    setHtml(body, html`<div class="cycle-unavailable"><h4>Cycle Time unavailable</h4><p>${GITHUB_REPOSITORY_NO_STAGES}</p></div>`);
    syncScatterViewToggle('cycleScatter', 0);
    syncScatterListButton('cycleTimeListBtn', [], 'cycletime');
    return;
  }
  const excludeUnworked = !!state.systemLTExcludeUnworked;
  const chartRows = beginChartRender('cycleTime');
  const stats = getCycleTimeSeries({ excludeUnworked, rows: chartRows });
  const { series, totalCompleted, computableCount, excludedCount, unworkedExcluded, availability } = stats;
  const subtitleBase = 'Time from when work started until resolution';
  // The shared reason ladder applies the gate the card always used (availability and
  // computable count, both pre-exclusion), so toggling exclude-unworked can never
  // flip the card into the "unavailable" state.
  const unavailableReason = cycleUnavailableReason(stats);
  // An empty cohort is not an unavailable metric: the card keeps its shell, so both
  // charts collapse through the shared empty path and rebuild on their own canvases.
  const emptyCohort = unavailableReason === 'no-completions';
  const defectNote = cycleDefectNote(stats);

  if (unavailableReason && !emptyCohort) {
    destroyChart('cycleScatter');
    destroyScatterPanels('cycleScatter');   // small-multiples panels, if the card was split when coverage dropped
    destroyChart('cycleHist');
    renderDiagnosticTakeaway('cycleDiagnosticTakeaway', null);
    if (subtitle) subtitle.textContent = subtitleBase;
    setHtml(body, renderCycleUnavailableHtml(unavailableReason, totalCompleted, computableCount, availability, defectNote));
    // the header toggle lives outside `body` (it survives this innerHTML
    // swap), so hide it through its one owner — otherwise a stale visible
    // toggle from a prior split render would survive into the unavailable state.
    syncScatterViewToggle('cycleScatter', 0);
    syncScatterListButton('cycleTimeListBtn', [], 'cycletime');
    return;
  }

  if (subtitle) {
    const derivedFrom = state.inputFormat === 'transitions'
      ? 'derived from the status-transition timeline'
      : 'derived from [CHART] Time in Status totals';
    // Nothing was derived for an empty cohort, so its subtitle makes no derivation claim.
    subtitle.textContent = emptyCohort ? subtitleBase : `${subtitleBase} · ${derivedFrom}`;
  }

  // Footnote text combines the possible exclusions so the cohort math is
  // explicit. The toggle is rendered alongside; flipping it re-runs refresh().
  const footnoteParts = [];
  if (excludedCount > 0) {
    // The mechanism differs by input format — snapshot excludes for a
    // missing [CHART] Time in Status work-start signal, transitions excludes for no
    // recorded move out of the To Do category (mirrors the line 70 subtitle branch
    // and the unavailable-state explainer above).
    footnoteParts.push(state.inputFormat === 'transitions'
      ? `${excludedCount} of ${totalCompleted} items excluded — no recorded move out of the To Do category, so there's no work-start signal to compute cycle time from.`
      : `${excludedCount} of ${totalCompleted} items excluded — no work-start signal in their TiS data (typically stories or epics tracked via sub-tasks).`);
  }
  if (defectNote) footnoteParts.push(defectNote);
  // Named distinct from the exclusion lines above — these items stay IN the
  // cohort (they still count in every percentile), so a zero cycle time gets its
  // own honest line rather than reading as silence about instant deliveries.
  const zeroCount = series.filter(x => x.value === 0).length;
  if (zeroCount > 0) {
    const verb = zeroCount === 1 ? 'has' : 'have';
    footnoteParts.push(`${zeroCount} of ${series.length} items ${verb} a Cycle Time of zero: the dates and recorded To Do time leave no time between leaving To Do and reaching Done. They still count in every figure above.`);
  }
  if (excludeUnworked && unworkedExcluded > 0) {
    footnoteParts.push(`${unworkedExcluded} unworked items excluded by the toggle (no time recorded in any active-category status).`);
  }
  // Prepend the low-coverage caveat when availability sits between the 30% gate
  // and CYCLE_LOW_COVERAGE_CAVEAT (the card still renders, but on a minority cohort).
  const coverageCaveat = cycleCoverageCaveat(availability, computableCount, totalCompleted);
  if (coverageCaveat) footnoteParts.unshift(coverageCaveat);
  // Use the engine's completed cohort, including items excluded from the series.
  const commitmentCaveat = snapshotCommitmentCaveat(stats.completed, state.inputFormat, { statusCategoriesById: state.statusCategoriesById });
  if (commitmentCaveat) footnoteParts.push(commitmentCaveat);
  const footnote = footnoteParts.join(' ');

  // Build the shell ONCE (first render, or coming back from the unavailable
  // state). Later passes keep the canvases alive so the cycle charts can MORPH
  // in place (upsertChart) — rewriting innerHTML every pass would hand the
  // renderers a fresh canvas each time and silently disable the morph. The
  // per-pass text (toggle hint, footnote) updates via the refs below.
  // Gated on the HOST, not the 'cycleScatter' canvas id: small-multiples split
  // mode replaces that canvas with a grid of per-group canvases, so
  // gating on it here would misread a split chart as "shell missing" and
  // rebuild the whole card body (destroying the split) on every refresh after
  // the first one. The host wrapper is stable across split/unsplit.
  if (!document.getElementById('cycleScatterHost')) {
    destroyChart('cycleScatter');   // instances bound to removed canvases, if any
    destroyScatterPanels('cycleScatter');   // ...including small-multiples panels a wiped-while-split body left behind
    destroyChart('cycleHist');
    setHtml(body, html`
    <div class="diagnostic-takeaway" id="cycleDiagnosticTakeaway" hidden></div>
    <div class="lt-shared-legend" id="cycleLegendBar" aria-label="Cycle Time groups"></div>
    <div class="lt-grid">
      <div class="chart-wrap"><div id="cycleScatterHost" class="sm-host"><canvas id="cycleScatter" role="img" aria-label="${cycleScatterAriaLabel(durationDisplayUnit(getCycleTimeSeries().series))}"></canvas></div></div>
      <div class="chart-wrap"><canvas id="cycleHist" role="img" aria-label="Cycle time distribution histogram. Stacked labels show the day value above its percentage: 50%, 70%, 85%, or 95%. Markers too close to tell apart share one label showing their range."></canvas></div>
    </div>
    <div class="cycle-toggle-row">
      <label class="cycle-toggle-label">
        <input type="checkbox" id="cycleExcludeUnworkedToggle">
        <span>${CYCLE_EXCLUDE_UNWORKED_LABEL} (resolved straight from To Do)</span>
      </label>
      <span class="cycle-toggle-hint"></span>
    </div>
    <div class="chart-footnote" id="cycleFootnote" hidden></div>
  `);
    const toggle = document.getElementById('cycleExcludeUnworkedToggle');
    if (toggle) {
      toggle.addEventListener('change', e => {
        state.systemLTExcludeUnworked = !!(/** @type {HTMLInputElement} */ (e.target)).checked;
        refresh();
      });
    }
  }
  const toggle = /** @type {HTMLInputElement|null} */ (document.getElementById('cycleExcludeUnworkedToggle'));
  if (toggle) toggle.checked = excludeUnworked;
  const hintEl = body.querySelector('.cycle-toggle-hint');
  if (hintEl) hintEl.textContent = excludeUnworked
    ? 'Excluding items with no time in status after work started from this chart. The Cycle Time, Wait Time and Flow Efficiency tiles above still use the full cohort, so their numbers can differ from the percentiles drawn here.'
    : 'Including all items, even those with no time in status after work started (counted at zero).';
  const fnEl = document.getElementById('cycleFootnote');
  if (fnEl) { fnEl.textContent = footnote; fnEl.hidden = !footnote; }

  // An empty series has two causes and each names its own way out: nothing completed
  // in the view, or (past the gate) the exclusion checkbox removing every computable item.
  const emptyMsg = emptyCohort ? emptyCohortMessage(chartRows)
    : series.length === 0 ? CYCLE_ALL_UNWORKED_MESSAGE
    : NO_COMPLETED_ITEMS_MESSAGE;
  renderCycleScatter(series, emptyMsg);
  renderCycleHist(series, emptyMsg);
  renderCycleTimeLegend(series);   // shared global type-selection chips (in sync with the Lead card)
}

/** @param {NonNullable<CycleUnavailableReason>} reason @param {number} totalCompleted @param {number} computable @param {number} availability @param {string} [defectNote] */
function renderCycleUnavailableHtml(reason, totalCompleted, computable, availability, defectNote = '') {
  // `reason` comes from the shared cycleUnavailableReason ladder (06a-metric-results.js) —
  // the AI coach's own account of the same absence (AI_CYCLE_UNAVAILABLE_WHY,
  // 07d-coach-ai-tools.js) keys off the SAME token, so the card and the coach can
  // never classify a board differently. The SLE tile (13b-headline-figures.js) does
  // NOT read the token: it gates on sleDays, from the same availability check, and
  // defers here in words rather than restating a reason of its own.
  // 'no-completions' never reaches this function: an empty cohort keeps the chart shell.
  // 1. 'no-todo-category' — TiS data is present but no status is mapped to the
  //    'todo' category, so getCycleTime would silently equal Lead Time. We
  //    tell the user where to fix it (the Workflow Status Categories panel).
  // 2. 'below-coverage' — some coverage but below threshold; no TiS field at
  //    all (an optional field some Jira exports omit); or TiS present but
  //    a To Do time that is not a real duration, or an inconsistent record, for some items (the caller
  //    passes defectNote, which replaces the explainer) — the three sub-cases share a reason token but
  //    get distinct copy below.
  if (reason === 'no-todo-category') {
    return html`
      <div class="cycle-unavailable">
        <h4>Cycle Time unavailable</h4>
        <p>No status is categorised as <strong>To Do</strong>. Cycle Time subtracts To Do time from total time; with nothing in that category, Cycle Time would equal Lead Time, which would be misleading.</p>
        <p class="cu-explainer">Open the <em>Workflow Status Categories</em> panel below and mark your backlog / queue status(es) as <em>To Do</em>. The card will populate automatically.</p>
      </div>
    `;
  }
  // The common case in the wild is "no TiS field at all" (the field is optional,
  // and some Jira exports omit it). When there *is* some TiS data but coverage is
  // below threshold, we acknowledge that explicitly so the user knows the
  // dashboard isn't hiding the metric on a whim.
  //
  // The "[CHART] Time in Status" framing below is SNAPSHOT-ONLY truth. On a
  // status-transition import Cycle Time is derived from the timeline, not from
  // [CHART] Time in Status — so blaming a missing field would be a flat lie.
  // Branch the copy on inputFormat.
  const isTransitions = state.inputFormat === 'transitions';
  // A record left out for its To Do time (not a real duration, or an inconsistent record) carries the field, so the "export doesn't include it" copy would be false.
  const someCoverage = computable > 0 || !!defectNote;
  const coveragePct = totalCompleted > 0 ? Math.round(availability * 100) : 0;
  const reasonText = someCoverage
    ? html`Only <strong>${coveragePct}%</strong> of completed items (${computable} of ${totalCompleted}) have ${isTransitions ? 'a computable Cycle Time from their status-transition timeline' : 'an extractable work-start timestamp'} — below the ${Math.round(CYCLE_TIME_AVAILABILITY_THRESHOLD * 100)}% threshold needed for a representative distribution.`
    : (isTransitions
        ? `None of the completed items have a computable Cycle Time from their status-transition timeline yet.`
        : html`This export doesn't include <code>[CHART] Time in Status</code>, which is required to compute when work started.`);
  const explainer = someCoverage
    ? (isTransitions
        ? `Cycle Time is derived from each item's status-transition timeline; it will appear here once a larger share of completed items has a recorded work-start transition (a move out of the To Do category).`
        : `Cycle Time will appear here once a larger share of items has the field populated.`)
    : (isTransitions
        ? html`Cycle Time is derived from each item's status-transition timeline. This usually means completed items have no recorded move out of the To Do category — confirm your statuses are categorised correctly in the <em>Workflow Status Categories</em> panel below.`
        : html`The field is optional, and some Jira sites do not include it in their exports. If an "Export Excel CSV (all fields)" export still lacks it, load a <em>Status Transition</em> export instead: it records each status change, so Cycle Time can be computed from when work started.`);
  const explainerHtml = defectNote || explainer;
  return html`
    <div class="cycle-unavailable">
      <h4>Cycle Time unavailable</h4>
      <p>${reasonText}</p>
      <p class="cu-explainer">${explainerHtml}</p>
    </div>
  `;
}

// THE cycle-scatter aria-label for a display unit — interpolated into the shell
// markup above AND passed through opts so ensureSingleScatterCanvas restores a
// byte-identical canvas after a prior small-multiples split.
/** @param {DurationUnit} unit @returns {string} */
function cycleScatterAriaLabel(unit) {
  return `Cycle time scatter plot: each completed item's cycle time in ${unit}, by completion date. Percentile summaries are in the Cycle Time KPI tiles.`;
}

/** @param {readonly MetricSample[]} series @param {ChartEmptyMessage} [emptyMsg] */
function renderCycleScatter(series, emptyMsg = NO_COMPLETED_ITEMS_MESSAGE) {
  // Canvas built by renderCycleTimeCard's shell; defer only the Chart.js build, and
  // only for a series with something to build. An empty series collapses at once
  // through the shared groups-empty guard, with the message the card chose. A deferred
  // rebuild re-runs this with the captured series alone, hence the default message.
  // No ctx-null guard: #cycleScatter legitimately doesn't exist while split;
  // renderTimeScatter resolves the canvas itself when it needs one.
  if (series.length > 0 && deferChartBuild('cycleScatter', series)) return;
  const unit = durationDisplayUnit(getCycleTimeSeries().series);
  const groups = buildVisibleScatterGroups(series);
  syncScatterListButton('cycleTimeListBtn', groups, 'cycletime');
  renderTimeScatter('cycleScatter', groups, {
    emptyMsg,
    yTitle: `Cycle time (${unit})`,
    unit,
    tooltipSuffix: ' · click for details',
    clickContext: 'cycletime',
    idPrefix: 'cycle',
    ariaLabel: cycleScatterAriaLabel(unit),
    // Hours mode shows the first day, like the histogram's 24h+ overflow; longer items pin at the top.
    ceiling: unit === 'hours' ? HOURS_BELOW_DAYS : undefined,
  });
}

/** @param {readonly MetricSample[]} series @param {ChartEmptyMessage} [emptyMsg] */
function renderCycleHist(series, emptyMsg = NO_COMPLETED_ITEMS_MESSAGE) {
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById('cycleHist'));
  if (!ctx) return;
  if (series.length > 0 && deferChartBuild('cycleHist', series)) return;
  // Pool only the visible breakdown groups into the aggregate distribution (same
  // selection the Lead histogram + both scatters honour). breakdown 'none' /
  // nothing hidden → every item, identical to the legacy view.
  const cts = visibleBreakdownValues(series).filter(v => v != null && v >= 0);
  const unit = durationDisplayUnit(getCycleTimeSeries().series);
  const { values, binRange } = durationHistogramBins(cts, unit);
  renderTimeHist('cycleHist', ctx, values, {
    emptyMsg,
    xTitle: `Cycle time bucket (${unit})`,
    takeawayId: 'cycleDiagnosticTakeaway',
    unit,
    binRange,
    takeawayDescription: '85% of delivered work was completed within this time after work started, including waits',
    ariaLabel: `Cycle time distribution histogram. Stacked labels show the ${unit.slice(0, -1)} value above its percentage: 50%, 70%, 85%, or 95%. Markers too close to tell apart share one label showing their range.`,
  });
}

// Throughput-stability signal.
// Pure CoV (coefficient of variation = σ/μ) over a throughput counts array.
// Uses POPULATION std dev (the pool IS the population for this metric, not a sample).
// Basis-agnostic: the chip feeds it WEEKLY buckets (see bucketDailyToWeekly) —
// the thresholds below come from FlowViz's weekly-variation target, and grading
// the raw daily pool against them mis-fires: weekend
// zeros put a hard floor under daily CoV, so a metronome-perfect weekday team
// reads ~63% "unstable" and the stable band is unreachable.
// Returns { cov, level }:
//   level = 'stable' | 'variable' | 'unstable' | 'stalled' | null
//   null  = insufficient data (< MC_STABILITY_MIN_PERIODS periods of the fed basis)
//   stalled = mean is zero (no completions at all in the covered window)
// Thresholds from RESEARCH-monte-carlo.md §4.5 (FlowViz: target <25% = stable).
// Bands are on the DISPLAYED integer (pct), so the chip's verdict can never
// contradict the % it shows or the tooltip:
//   <25%   = stable   (steady)
//   25–49% = variable (watch)
//   ≥50%   = unstable (act)
// MIN_GRADE_PERIODS counts periods of whatever basis the caller feeds; the chip
// feeds WEEKLY buckets, so its graded floor is 7 FULL WEEKS (49 days). The
// distinct STALLED floor (7 DAYS) lives in computeWeeklyThroughputStability —
// the two are independent decisions that only happen to share the value 7, so
// they're separate constants (tuning the grade floor must not move the stalled
// floor).
const MC_STABILITY_MIN_PERIODS = 7;   // graded floor, in periods of the fed basis (weeks for the chip)
const MC_STALLED_MIN_DAYS = 7;        // stalled floor, in DAYS of the raw daily pool

// Rebucket the daily MC pool into 7-day throughput sums for the stability chip.
// Display-layer aggregation ONLY — the forecast engine keeps its settled
// daily sampling basis (RESEARCH-monte-carlo.md §5.4). Buckets align to the
// array's END so the most recent weeks are always whole; the oldest partial
// week (the length % 7 remainder) is dropped rather than letting a short
// bucket fake a slow week.
/** @param {readonly number[]} counts @returns {number[]} */
function bucketDailyToWeekly(counts) {
  const weeks = [];
  for (let start = counts.length % 7; start + 7 <= counts.length; start += 7) {
    let sum = 0;
    for (let i = start; i < start + 7; i++) sum += counts[i];
    weeks.push(sum);
  }
  return weeks;
}
// Pure CoV grader over an already-bucketed counts array (basis-agnostic; the
// thresholds below are FlowViz's WEEKLY-variation scale, so callers MUST feed
// weekly buckets — see computeWeeklyThroughputStability, the one entry point
// that guarantees that). The `meanCount === 0` early return is BOTH the stalled
// verdict AND the guard that keeps the division below from going sqrt(0)/0=NaN.
/** @param {readonly number[]|null|undefined} counts */
function computeMCThroughputCoV(counts) {
  if (!counts || counts.length < MC_STABILITY_MIN_PERIODS) return { cov: null, pct: null, level: null };
  const n = counts.length;
  const meanCount = mean(counts);
  if (meanCount === 0) return { cov: null, pct: null, level: 'stalled' };
  const variance = counts.reduce((s, c) => s + (c - meanCount) ** 2, 0) / n;
  const cov = (Math.sqrt(variance) / meanCount) * 100;
  // Classify from the ROUNDED percentage, not the raw float: a cov of 24.6
  // displays "25% CV" and must read variable, not stable, so the band and the
  // number always agree (the Math.round-overstating edge).
  const pct = Math.round(cov);
  const level = pct < 25 ? 'stable' : pct < 50 ? 'variable' : 'unstable';
  return { cov, pct, level };
}

// The ONE throughput-stability entry point for the chip. Owns the whole
// three-step story in one place so no future consumer can re-feed the raw daily
// pool and silently recreate a weekly-vs-daily mis-grade:
//   1. bucket the daily pool to weekly (the thresholds are a weekly scale),
//   2. detect a STALLED board on the DAILY 7-day floor — "no completions at all"
//      is already a fact after a week, so a young all-zero board still gets the
//      signal it most needs while the graded verdicts wait for 7 full weeks,
//   3. otherwise grade the weekly CoV.
// Returns { pct, level, weeks } — `weeks` is the weekly bucket array (the
// tooltip names its length as the pool span).
/** @param {readonly number[]|null|undefined} dailyCounts */
function computeWeeklyThroughputStability(dailyCounts) {
  const counts = dailyCounts || [];
  const weeks = bucketDailyToWeekly(counts);
  if (counts.length >= MC_STALLED_MIN_DAYS && counts.every((c) => c === 0)) {
    return { pct: null, level: 'stalled', weeks };
  }
  const { pct, level } = computeMCThroughputCoV(weeks);
  return { pct, level, weeks };
}

/** @param {ReturnType<typeof getMCSampleSizeState>} sampleState */
function renderMCStabilityChip(sampleState) {
  // Stability chip: reads the UNSCALED historical pool — the what-if scale is a
  // scenario on the simulation, not a property of the throughput record. Shown
  // whenever there are enough periods for a meaningful CoV, regardless of whether
  // the forecast itself is disabled (a stalled board needs the signal most).
  // Reuses sampleState.countsArr — the same pool the gate just built — so the
  // chip costs no extra pool rebuild. Graded on WEEKLY sums, not the raw daily
  // pool: the thresholds are a weekly-variation scale, and daily buckets
  // carry weekend zeros that inflate CoV for any team not shipping 7 days/week.
  const stabilityChip = document.getElementById('mcStabilityChip');
  if (stabilityChip) {
    const poolCounts = /** @type {MCPoolCounts} */ (sampleState.countsArr || []);
    const { pct, level, weeks: weeklyCounts } = computeWeeklyThroughputStability(poolCounts);
    if (level) {
      const label = level === 'stalled'
        ? 'Stalled'
        : `${level.charAt(0).toUpperCase() + level.slice(1)} · ${pct}% CV`;
      // When the pool hit the MAX_PERIOD_BUCKETS cap, the array is the most
      // recent N days, not the whole history — disclose that instead of calling
      // it "the N-week pool" as if N were the full span (no-silent-caveats).
      const poolSpan = poolCounts.dropped
        ? `the most recent ${weeklyCounts.length} weeks of the delivery pool (older history beyond the forecast horizon is omitted)`
        : `the ${weeklyCounts.length}-week delivery pool`;
      const tip = level === 'stalled'
        ? `No completions in the delivery pool — this board appears stalled. The forecast is disabled.`
        : `How steady the delivery pace is: coefficient of variation (CV, σ/μ) of weekly throughput across ${poolSpan}. Under 25% = stable; 25–49% = variable; 50% or more = unstable. The shakier the pace, the wider the forecast’s confidence range.`;
      // Keyboard/SR parity: make the chip focusable so it joins the tooltip
      // system's focusin path, and give it an aria-label carrying the meaning
      // (a screen reader reads that, not the terse "Variable · 38% CV" text).
      const ariaLabel = level === 'stalled'
        ? 'Throughput stalled: no completions in the delivery pool; the forecast is disabled.'
        : `Throughput stability: ${level}, ${pct}% coefficient of variation in weekly throughput. A higher value means wider forecast confidence bands.`;
      stabilityChip.className = `mc-stability-chip mc-stability-${level}`;
      stabilityChip.style.display = '';
      stabilityChip.setAttribute('data-tip', tip);
      stabilityChip.setAttribute('role', 'img');
      stabilityChip.setAttribute('aria-label', ariaLabel);
      stabilityChip.setAttribute('tabindex', '0');
      stabilityChip.textContent = label;
      insertHtml(stabilityChip, 'afterbegin',
        level === 'stable' ? icon('check', 'sm') : level === 'unstable' ? icon('exclamation', 'sm') : icon('warning', 'sm'));
    } else {
      stabilityChip.style.display = 'none';
      stabilityChip.textContent = '';
      stabilityChip.removeAttribute('data-tip');
      stabilityChip.removeAttribute('role');
      stabilityChip.removeAttribute('aria-label');
      stabilityChip.removeAttribute('tabindex');
      stabilityChip.className = 'mc-stability-chip';
    }
  }
}

/**
 * @param {ReturnType<typeof getMCSampleSizeState>} sampleState
 * @param {ReturnType<typeof getMCSampleSizeBounds>} bounds
 * @param {ReturnType<typeof getMCForecastGroupMeta>} groupMeta
 * @param {string} groupLabel
 * @returns {boolean}
 */
function renderMCGuard(sampleState, bounds, groupMeta, groupLabel) {
  // The forecast samples a FIXED daily basis (decision §5.4) — these words do not
  // follow the Throughput chart's day/week display toggle.
  const periodWordPretty = 'days';
  const periodWordOne = 'day';
  // Disable derives purely from sampleState (the none / below-threshold gates),
  // computed BEFORE the DOM writes so a missing/renamed #mcSampleGuard node can
  // never silently ENABLE a forecast the sample-size honesty gate suppressed.
  const disable = sampleState.state === 'none' || sampleState.state === 'disable';
  // "in this group" only when a forecast group is actually selected; the aggregate
  // forecast says "in the current selection" (shared by the disable + warn branches).
  const scopeWord = groupMeta ? 'in this group' : 'in the current selection';
  const guardEl = document.getElementById('mcSampleGuard');
  if (guardEl) {
    if (sampleState.state === 'none') {
      // No sampleable history — distinct from "too little data". Two honest variants:
      // rows === 0 → the selection truly has no completed work; rows > 0 → completed
      // items exist but every one falls inside the still-open trailing partial period
      // (popped from the pool), so claiming "no resolved items" would be a lie.
      guardEl.className = 'mc-sample-guard disable';
      guardEl.style.display = '';
      const noneBody = sampleState.rows > 0
        ? html`${groupMeta ? html`<em>${groupLabel}</em> has` : 'The current filter has'} ${plural(sampleState.rows, 'completed item')}${state.githubProject
            ? `, but all of them fall in the final, still-open ${periodWordOne} of this Project read. The forecast needs at least one fully-covered ${periodWordOne} of history. Load the Project again after the ${periodWordOne} closes, or widen the date range.`
            : state.liveActive
              ? `, but all of them fall in the final, still-open ${periodWordOne} of this board read. The forecast needs at least one fully-covered ${periodWordOne} of history. Refresh the board after the ${periodWordOne} closes, or widen the date range.`
              : `, but all of them fall in the export's final, still-open ${periodWordOne} \u2014 the forecast needs at least one fully-covered ${periodWordOne} of history. Take a fresh export after the ${periodWordOne} closes (a static file can't close it by waiting), or widen the date range.`}`
        : (state.mcSamplingWindow
            ? 'No resolved items fall inside the Monte Carlo sampling window you\u2019ve selected \u2014 reset it (the Reset button beside the strip) or drag a wider window.'
            : groupMeta ? html`<em>${groupLabel}</em> has no resolved items in the current filter \u2014 try a wider filter or pick a different group.`
                        : 'The current filter has no resolved items \u2014 widen the filter to see a forecast.');
      setHtml(guardEl, html`<span class="mc-guard-icon">${icon('exclamation', 'sm')}</span>
        <div class="mc-guard-body"><strong>No history to forecast from.</strong>
        ${noneBody}</div>`);
    } else if (sampleState.state === 'disable') {
      // Below disable threshold: educational copy about why a tiny sample is
      // worse than no forecast. We suppress the simulation entirely so users
      // can't read precision into Monte Carlo numbers built from a sliver of data.
      // Headline names whichever gate (periods or rows) fired so the user knows
      // which dimension is the problem.
      const headline = sampleState.gate === 'rows'
        ? `Forecast disabled \u2014 only ${plural(sampleState.rows, 'completed item')} ${scopeWord}.`
        : `Forecast disabled \u2014 only ${sampleState.counts} ${periodWordPretty} of history.`;
      const body = sampleState.gate === 'rows'
        ? `Monte Carlo needs at least ${bounds.rowsDisable} completed items to produce a forecast that isn't worse than guessing.`
        : `Monte Carlo needs at least ${bounds.disable} ${periodWordPretty} of data to produce results that aren't worse than guessing.`;
      guardEl.className = 'mc-sample-guard disable';
      guardEl.style.display = '';
      setHtml(guardEl, html`<span class="mc-guard-icon">${icon('exclamation', 'sm')}</span>
        <div class="mc-guard-body"><strong>${headline}</strong>
        ${body}
        ${groupMeta ? html`Try forecasting <em>All items</em> instead of <em>${groupLabel}</em>, ` : 'Try '}widening the filter, or wait for more completed work to accrue.</div>`);
    } else if (sampleState.state === 'warn') {
      // Between disable and warn: forecast runs but we surface the caveat
      // prominently. P10/P90 ratios on tiny samples are unreliable; this is
      // the agile-metrics equivalent of Todd Little's thin-tail warning.
      const headline = sampleState.gate === 'rows'
        ? `Forecast based on only ${sampleState.rows} completed items ${scopeWord}.`
        : `Forecast based on only ${sampleState.counts} ${periodWordPretty} of history.`;
      guardEl.className = 'mc-sample-guard warn';
      guardEl.style.display = '';
      setHtml(guardEl, html`<span class="mc-guard-icon">${icon('warning')}</span>
        <div class="mc-guard-body"><strong>${headline}</strong>
        Results are directionally useful but the confidence bands are wider than they look. Widen the filter${groupMeta ? html` or pick <em>All items</em>` : ''} for tighter bounds.</div>`);
    } else {
      guardEl.className = 'mc-sample-guard';
      guardEl.style.display = 'none';
      guardEl.innerHTML = '';
    }
  }
  return disable;
}

// MC_RISK_WORDS (the plain-language risk word per canon confidence level)
// lives in 10b-mc-presentation.js, shared with mcLadderRows. The zone
// band speaks the SAME ladder, derived with one override: 95 shortens
// to 'safe' ('safe bet' is the only entry the band's width budget forced short).
// The fifth neutral zone word covers the tail beyond the last marker (no marker
// names it, so no confidence word applies); its grey, chartTheme.neutralSoft, is
// deliberately theme-static (design spec) — it reads on both themes without a
// light/dark branch.
/** @type {Readonly<Record<number, string>>} */
const MC_ZONE_WORDS = { ...MC_RISK_WORDS, 95: 'safe' };
const MC_ZONE_HOPE = 'hope';

/** @param {string} [side] */
function refreshMonteCarlo(side = 'both') {
  // One pool fingerprint per pass, computed lazily: side === 'both' would
  // otherwise rebuild the scaled pool twice just to derive the two memo keys
  // (and a disabled forecast never pays for it at all).
  /** @type {string|null} */
  let _passPoolKey = null;
  const passPoolKey = () => (_passPoolKey != null ? _passPoolKey : (_passPoolKey = mcSimPoolKey()));
  // Scope = a fixed count ("20") or a Magennis-style range ("100-150"). null when
  // unparseable — the when card then renders an explicit hint, not a silent default.
  const scope = parseMCItemsInput(/** @type {HTMLInputElement|null} */ (document.getElementById('mcItems'))?.value ?? '20');
  const scopeLabel = scope ? (scope.lo === scope.hi ? `${scope.lo}` : `${scope.lo}–${scope.hi}`) : '';
  // Sample-size guard. Two gates run in parallel —
  // the group's period-span (counts.length, how long it has existed) and its
  // row count (resolved items in the group). The worse fires. See
  // getMCSampleSizeState() for the combined logic.
  const sampleState = getMCSampleSizeState();
  const bounds = getMCSampleSizeBounds();
  const groupMeta = getMCForecastGroupMeta();
  const groupLabel = groupMeta ? groupMeta.label : 'the current selection';

  renderMCStabilityChip(sampleState);

  const disable = renderMCGuard(sampleState, bounds, groupMeta, groupLabel);

  // "How this was computed" fold header summary: visible even while the fold is
  // collapsed, so a brushed sampling window stays disclosed (no-silent-caveats)
  // instead of only showing up once the user opens the fold. sampleState.counts
  // IS getMCForecastCounts().length (getMCSampleSizeState already built the same
  // pool for the gate above) — reused rather than rebuilt a second time.
  const evidenceSummaryEl = document.getElementById('mcEvidenceSummary');
  if (evidenceSummaryEl) {
    // Disabled ⇒ no forecast ran, so a day/replay count here would read as
    // healthy data next to the guard banner explaining why it isn't — empty,
    // never a stale or zero-looking figure.
    evidenceSummaryEl.textContent = disable ? '' :
      `— ${sampleState.counts} days of delivery history, replayed ${MC_SIM_COUNT.toLocaleString()} times` +
      (state.mcSamplingWindow ? ' · custom sampling window active' : '');
  }

  // What-if disclosure: when the pace multiplier is engaged, BOTH result blocks
  // carry a --text note — a scenario must never be mistaken for a data-grounded
  // forecast (the basis histogram's subtitle says the same).
  const whatifScale = mcWhatifScale();
  const whatifNote = whatifScale !== 1
    ? html`<div class="mc-whatif-note">what-if: simulating at ×${whatifScale} of historical pace</div>`
    : '';

  const hmEl = document.getElementById('mcHowMany');
  const wEl  = document.getElementById('mcWhen');
  // Toggle the disabled visual on the result regions so they recede when MC
  // is suppressed. Pointer-events:none in the CSS rule prevents accidental
  // interaction with stale numbers.
  if (hmEl) hmEl.classList.toggle('mc-disabled', disable);
  if (wEl)  wEl.classList.toggle('mc-disabled', disable);

  if (side === 'both' || side === 'howMany') renderMCHowMany(disable, passPoolKey, whatifNote);
  if (side === 'both' || side === 'howMany') renderMCSprintCommitment(disable, passPoolKey, whatifNote);
  if (side === 'both' || side === 'when') renderMCWhen(disable, scope, scopeLabel, passPoolKey, whatifNote);
}

// Calendar probability view for the "when will N items be done?" forecast.
// Renders a month-grid heatmap into #mcCalendar (adjacent to the histogram),
// colouring each future date by the simulation's cumulative probability of
// being done by that date. Confidence-keyed:
//   ≥50% red (gamble) · ≥70% amber · ≥85% yellow-green · ≥95% green (safe).
// Consumes only the already-computed `when` result — the MC engine is never
// re-called from here. Pass null to clear the view (disabled / empty scope).
/** @param {MCWhenResult|null} when */
function renderMCCalendar(when) {
  const el = document.getElementById('mcCalendar');
  if (!el) return;
  if (!when) { el.innerHTML = ''; return; }

  const todayStart = startOfDay(new Date());
  // Recover the original simulation count (survivors + right-censored runaways).
  // Matches the denominator used by the target-date probability row above, so
  // the calendar probabilities are byte-identical when you hover a percentile date.
  const totalSims = when.samples.length / (1 - when.runawayFraction);

  // Upper-bound binary search: count of sorted samples with value ≤ pVal.
  // when.samples is already sorted ascending (monteCarloWhen sorts before returning).
  /** @param {number} pVal */
  const countLE = (pVal) => {
    let lo = 0, hi = when.samples.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (when.samples[mid] <= pVal) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  // Date window: from the current month through the month that holds the FARTHEST
  // finite percentile's committable date, capped at MAX_MONTHS so a very slow
  // forecast can't render an unbounded grid. The committable date for "within N
  // days" is today + (N − 1) (the fmtByDate convention the result rows use). If the
  // cap truncates that date, we DISCLOSE it in a note below — never silently drop
  // the very date the calendar exists to surface (the no-silent-empties rule).
  // Sizing the window to the farthest percentile also guarantees the p50 date is
  // in view (farthest ≥ p50), so the heatmap always has at least one coloured cell.
  const MAX_MONTHS = 6;
  const farthestPctile = when.p95 != null ? { days: when.p95, label: '95%' }
                       : when.p85 != null ? { days: when.p85, label: '85%' }
                       : when.p70 != null ? { days: when.p70, label: '70%' }
                       : when.p50 != null ? { days: when.p50, label: '50%' }
                       : { days: 60, label: '' };
  const farOffset = Math.max(0, farthestPctile.days - 1);
  const farDate = new Date(todayStart);
  farDate.setDate(farDate.getDate() + farOffset);
  const farMonth = new Date(farDate.getFullYear(), farDate.getMonth(), 1);

  const startMonth = new Date(todayStart.getFullYear(), todayStart.getMonth(), 1);
  const months = [];
  const cur = new Date(startMonth);
  while (cur <= farMonth && months.length < MAX_MONTHS) {
    months.push(new Date(cur));
    cur.setMonth(cur.getMonth() + 1);
  }
  // The loop stops either because we passed farMonth (full coverage) or because the
  // MAX_MONTHS cap fired (cur still ≤ farMonth) — the latter cut off the farthest
  // percentile date, which the caption below then discloses.
  const truncated = cur <= farMonth && farthestPctile.label !== '';

  const DOW  = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const MTHS = ['January','February','March','April','May','June',
                'July','August','September','October','November','December'];

  const monthsHtml = months.map(ms => {
    const yr = ms.getFullYear(), mo = ms.getMonth();
    const firstDow = ms.getDay();
    const daysInMonth = new Date(yr, mo + 1, 0).getDate();

    const weekHdr = DOW.map(d => html`<span class="mc-cal-dow">${d}</span>`);

    const cells = [];
    for (let i = 0; i < firstDow; i++)
      cells.push(html`<span class="mc-cal-day mc-cal-empty" aria-hidden="true"></span>`);

    for (let d = 1; d <= daysInMonth; d++) {
      const date   = new Date(yr, mo, d);
      const isToday = date.getTime() === todayStart.getTime();
      const isPast  = date < todayStart;
      const k = Math.round((date.getTime() - todayStart.getTime()) / MS_PER_DAY);

      let bandClass = '';
      let tip = date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
      if (isToday) tip += ', today';
      if (!isPast) {
        // P(done by this date) = fraction of ALL sims (runaways in the denominator)
        // finishing within k+1 days — the inclusive-end-of-day convention shared
        // with inclusiveDaysUntil and the target-date row's `d <= targetDays`.
        const finishedBy = countLE(k + 1);
        const prob = finishedBy / totalSims;
        const probabilityText = formatMCCompletionProbability(prob, finishedBy < totalSims);
        if      (prob >= 0.95) bandClass = 'mc-cal-p95';
        else if (prob >= 0.85) bandClass = 'mc-cal-p85';
        else if (prob >= 0.70) bandClass = 'mc-cal-p70';
        else if (prob >= 0.50) bandClass = 'mc-cal-p50';
        tip += ` — ${probabilityText} chance of finishing`;
      }

      const cls = ['mc-cal-day', isPast && 'mc-cal-past', isToday && 'mc-cal-today', bandClass]
        .filter(Boolean).join(' ');
      cells.push(html`<span class="${cls}" role="img" title="${tip}" aria-label="${tip}">${d}</span>`);
    }

    return html`<div class="mc-cal-month">
      <div class="mc-cal-month-name">${MTHS[mo]} ${yr}</div>
      <div class="mc-cal-week-headers" aria-hidden="true">${weekHdr}</div>
      <div class="mc-cal-grid">${cells}</div>
    </div>`;
  });

  const legend = html`<span class="mc-cal-legend">
    <span class="mc-cal-legend-item"><span class="mc-cal-swatch mc-cal-p50"></span>≥50%</span>
    <span class="mc-cal-legend-item"><span class="mc-cal-swatch mc-cal-p70"></span>≥70%</span>
    <span class="mc-cal-legend-item"><span class="mc-cal-swatch mc-cal-p85"></span>≥85%</span>
    <span class="mc-cal-legend-item"><span class="mc-cal-swatch mc-cal-p95"></span>≥95%</span>
  </span>`;

  const truncNote = truncated
    ? html`<div class="mc-cal-note">The ${farthestPctile.label}-confidence date (${fmtFullDate(farDate)}) is beyond this ${MAX_MONTHS}-month view — see the result rows above for the exact day.</div>`
    : '';

  setHtml(el, html`<div class="mc-calendar">
    <div class="mc-cal-title">Calendar view<span class="mc-cal-caption"> — probability of finishing by each date</span>${legend}</div>
    <div class="mc-cal-months">${monthsHtml}</div>
    ${truncNote}
  </div>`);
}

