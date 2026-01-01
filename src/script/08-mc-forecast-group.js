// ============================================================================
// MONTE CARLO FORECAST GROUP SELECTION
// ============================================================================
// state.mcForecastGroup is the per-card override on top of the global
// Break-down-by lens. When the global lens is active AND the user has picked
// a specific group ('Story', 'bugfix-label', etc.), MC simulates only that
// group's throughput history. Default '__all' = ignore the per-card narrowing
// and use the aggregate.
//
// Sample-size thresholds, counted in DAYS on the fixed daily sampling basis
// (RESEARCH-monte-carlo.md §5.4): warn < 28
// days of covered history, disable < 14.
// The period pair is exposed in the Tweaks panel; the row pair is code-level.
//
// Two gates, not one: period-span (counts.length, how long the cohort's covered
// history runs) and row-count (resolved rows in the group). Period-span alone
// misses the long-span-but-sparse case: a label introduced a year ago with 3
// completions total passes the period gate, but MC would draw zero-throughput
// almost every day and badly over-estimate. The worse of the two gates wins.
function getMCSampleSizeBounds() {
  return {
    warn:        typeof state.mcWarnPeriods       === 'number' ? state.mcWarnPeriods       : 28,
    disable:     typeof state.mcDisablePeriods    === 'number' ? state.mcDisablePeriods    : 14,
    rowsWarn:    typeof state.mcWarnRowCount      === 'number' ? state.mcWarnRowCount      : 10,
    rowsDisable: typeof state.mcDisableRowCount   === 'number' ? state.mcDisableRowCount   : 6,
  };
}

// Pick the worse of the period-span and row-count gates. Returns
//   { state: 'ok' | 'warn' | 'disable' | 'none',
//     counts: <bucket COUNT>,
//     countsArr: <the daily pool array>,
//     rows:   <resolved row count>,
//     gate:   'periods' | 'rows' | null }
// `gate` names which side triggered the result so the guard copy can be
// specific ("only 8 weeks of history" vs. "only 4 completed items in this
// group"). `countsArr` is the same pool array the engines sample — exposed so
// the stability chip reads it without rebuilding the pool a 4th time per refresh.
function getMCSampleSizeState() {
  return mcSampleSizeStateFor(getMCForecastCounts(), getMCForecastRows(), getMCSampleSizeBounds());
}

// The gate over an explicit pool and cohort: the card above passes the forecast's
// own; the Coach chat's tools pass the cohort the model asked about, against the
// same bounds, so the chat and the card agree on what "enough history" means.
/**
 * @param {readonly number[]} counts
 * @param {readonly NormalizedIssue[]} rows
 * @param {{warn:number, disable:number, rowsWarn:number, rowsDisable:number}} bounds
 * @returns {{state: 'none'|'ok'|'warn'|'disable', counts:number, countsArr:readonly number[], rows:number, gate:'periods'|'rows'|null}}
 */
function mcSampleSizeStateFor(counts, rows, bounds) {
  if (counts.length === 0) return { state: 'none', counts: 0, countsArr: counts, rows: rows.length, gate: null };
  const RANK = { ok: 0, warn: 1, disable: 2 };
  const periodState = counts.length < bounds.disable ? 'disable'
                    : counts.length < bounds.warn ? 'warn' : 'ok';
  const rowState = rows.length < bounds.rowsDisable ? 'disable'
                 : rows.length < bounds.rowsWarn ? 'warn' : 'ok';
  const periodWins = RANK[periodState] >= RANK[rowState]; // on a tie, periods names the gate
  const worseState = periodWins ? periodState : rowState;
  const gate = worseState === 'ok' ? null : (periodWins ? 'periods' : 'rows');
  return { state: worseState, counts: counts.length, countsArr: counts, rows: rows.length, gate };
}

// The set of rows MC will draw its input distribution from. Honours both the
// global breakdown lens AND the per-card forecast-group override.
// The completed cohort the forecast considers BEFORE the sampling-window brush:
// global filter + the per-card breakdown group. The strip renders THIS (the full
// available history, so any slice can be brushed); the pool + gate read the
// windowed subset below.
function getMCBaseRows() {
  const completed = getCompleted();
  if (state.breakdownBy === 'none' || state.mcForecastGroup === '__all') return completed;
  const groups = getBreakdownGroups(completed);
  const picked = groups.find(g => g.key === state.mcForecastGroup);
  return picked ? picked.rows : completed;
}

// What the forecast actually SAMPLES from: getMCBaseRows narrowed to the
// sampling-window brush (state.mcSamplingWindow) by completion date. Feeding the
// window in HERE — not only in buildMCPoolCounts — means the sample-size ROW gate
// (getMCSampleSizeState) also describes the windowed evidence, so a brushed window
// with too few completions trips the guard honestly. null window = legacy (no-op).
function getMCForecastRows() {
  const rows = getMCBaseRows();
  const win = state.mcSamplingWindow;
  if (!win || (!win.from && !win.to)) return rows;
  const fromMs = win.from ? startOfDay(win.from).getTime() : null;
  const toMs = win.to ? win.to.getTime() : null;
  return rows.filter(r => {
    const d = getCompletionDate(r);
    if (!d) return false;
    const t = d.getTime();
    if (fromMs != null && t < fromMs) return false;
    if (toMs != null && t > toMs) return false;
    return true;
  });
}

// The pool-building core, period-parameterized so tests can pin the coverage
// boundary in compact weekly terms. PRODUCTION MC always samples DAILY via
// getMCForecastCounts below — do not thread state.throughputPeriod back in here.
/**
 * @param {readonly NormalizedIssue[]} rows
 * @param {string} period
 * @param {ForecastDateWindow|null} [window]
 * @returns {MCPoolCounts}
 */
function buildMCPoolCounts(rows, period, window) {
  // Optional MC sampling-window brush (state.mcSamplingWindow): the ROW selection
  // already happened upstream in getMCForecastRows (so the sample-size row gate sees
  // the windowed evidence too); here we only bound the coverage cutoff to the
  // window's right edge so the trailing zeros extend to the window's end, not the
  // dataset's. Three callers, all for a daily/extend pool, never for the Throughput
  // KPI/chart: getMCForecastCounts (the forecast — passes state.mcSamplingWindow, else
  // mcDateWindowSampleStart's global window start, honouring the MC group/window); the
  // Flow Coach's throughputInstability in 07b-coach.js over the WHOLE filtered cohort
  // (window=null, so every window branch below is inert for it); and the AI coach tools
  // in 07d-coach-ai-tools.js and 08b-coach-forecast.js: the percentile tool's sample
  // facts (its own named window, else null — it never inherits the brush) and the
  // forecast tool's counts (its own named window, else the card's state.mcSamplingWindow
  // brush, else mcDateWindowSampleStart). The Throughput KPI/chart reach
  // throughputBucketsForRows by a different route (throughputBuckets) and pass no window,
  // so they stay untouched.
  // +1 mirrors the inclusive end-of-day convention throughputCoverageCutoffMs uses
  // (window.to is already the last instant of the selected period). The DAILY basis is
  // unchanged — the window only chooses which days are in scope, never the granularity.
  let cutoffMs, floorMs;
  if (window && window.to) {
    cutoffMs = Math.min(throughputCoverageCutoffMs(), window.to.getTime() + 1);
  }
  // Left edge → the window start, so leading idle days inside the selected window
  // are sampled (symmetric with the trailing-zero coverage extension). applyMCSamplingPreset
  // keeps window.from within real data, and the drag only selects visible buckets, and
  // mcDateWindowSampleStart never opens before the first delivery's day, so this never
  // seeds pre-data zeros.
  if (window && window.from) {
    floorMs = startOfDay(window.from).getTime();
  }
  // extendToCoverage: the pool runs to the dataset's evidence reach (or the windowed
  // cutoff above), so a stalled cohort samples honest trailing zeros (and the basis
  // histogram shows them).
  const buckets = throughputBucketsForRows(rows, period, { extendToCoverage: true, cutoffMs, floorMs });
  // Drop a trailing PARTIAL period: an export captured mid-period has a final bucket
  // covering only part of its day/week, so its artificially low count is not a real
  // low-throughput period. Sampling it as if it were full biases EVERY forecast —
  // "how many by date" drags down, "when will N be done" pushes out. Coverage-aware:
  // a fully-elapsed final period is kept (see lastBucketIsPartial). The Throughput
  // KPI drops the same bucket via the same helper. Interior gap-filled zeros AND the
  // appended trailing zeros are real idle periods and are kept.
  if (lastBucketIsPartial(buckets, period, cutoffMs)) buckets.pop();
  /** @type {MCPoolCounts} */
  const countsArr = buckets.map(b => b.count);
  // Propagate the MAX_PERIOD_BUCKETS left-truncation flag: on the fixed daily
  // basis the 1000-bucket cap bites at ~2.7 years of history, and the basis
  // card's subtitle must disclose the omission (no-silent-caveats) instead of
  // claiming "n=1000 days" as if that were the whole history.
  if (buckets.dropped) countsArr.dropped = buckets.dropped;
  return countsArr;
}

// The forecast's left edge under the global date window when no brush sets one: the later
// of the window's first whole day and the first delivery in the selection with the date
// window lifted, as a window buildMCPoolCounts seeds its floor from. Quiet days inside the
// window, and between the selection's first delivery and a breakdown group's or Coach
// scope's own, are then sampled as the zeros they are, and none are invented before the
// data. For the whole selection a window opening before its first delivery adds nothing:
// the floor is the pool's own first day. null with no window start, an Invalid Date start
// from a damaged Snapshot (read as no window, as the row filter reads it), or no delivery.
/** @returns {ForecastDateWindow|null} */
function mcDateWindowSampleStart() {
  const from = state.dateRange.from;
  if (!from) return null;
  let earliestMs = Infinity;
  for (const r of getCompleted(state.filteredNoDate)) {
    // getCompleted keeps only rows with a completion date.
    earliestMs = Math.min(earliestMs, /** @type {Date} */ (getCompletionDate(r)).getTime());
  }
  const fromDay = startOfDay(from);
  // A start inside a day (a Snapshot restored in another time zone) opens on the next
  // whole day, so a zero is added only for a day wholly inside the window.
  const windowDayMs = fromDay.getTime() < from.getTime() ? periodEndMs(fromDay, 'day') : fromDay.getTime();
  // NaN for an Invalid Date start, and for no delivery (Infinity has no day).
  const startMs = Math.max(windowDayMs, startOfDay(earliestMs).getTime());
  return Number.isNaN(startMs) ? null : { from: new Date(startMs), to: null };
}

// The count array MC actually samples from — one entry per calendar DAY, always.
// The daily basis is FIXED (decision: RESEARCH-monte-carlo.md §5.4, AA-parity):
// it gives day-level resolution (a 10-day horizon is exactly 10 draws, no
// sub-period interpolation), and it decouples the forecast from the Throughput
// chart's day/week display toggle — a control on another tab must not silently
// reshape the simulation. Honours
// both the breakdown lens and the per-card forecast group via getMCForecastRows.
// With no brush, the global date window's start opens the sample (mcDateWindowSampleStart).
function getMCForecastCounts() {
  return buildMCPoolCounts(getMCForecastRows(), 'day', state.mcSamplingWindow || mcDateWindowSampleStart());
}

// Parse the when-card's scope input: "20", or a Magennis-style range "100-150"
// (either order; whitespace tolerated). Returns { lo, hi } with 1 <= lo <= hi, or
// null when unparseable — the caller renders an explicit hint, never a silent
// fallback (this also closes the old parseInt paths where "1e3" read as 1 item
// and garbage forecast from NaN).
/**
 * @param {string|null|undefined} raw
 * @returns {MCRange|null}
 */
function parseMCItemsInput(raw) {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(raw || '');
  if (!m) return null;
  const a = parseInt(m[1], 10);
  const b = m[2] != null ? parseInt(m[2], 10) : a;
  if (!isFinite(a) || !isFinite(b) || Math.min(a, b) < 1) return null;
  return { lo: Math.min(a, b), hi: Math.max(a, b) };
}

// The split-rate control's option values → split ranges. The control is a fixed-
// choice <select> (No split / Light 1–2× / Typical 1–3× — Troy Magennis's blessed
// ranges), so this lookup IS the whole select→state converter: no free text means
// no parser, no float/swap tolerance, no bad-parse fallback. An unknown value reads
// as the identity via the handler's `||` (never strand stale state). The entries
// are shared read-only objects — nothing mutates state.mcSplitRate in place (resets
// assign fresh literals), so aliasing them is safe.
/** @type {Readonly<Record<string, MCRange>>} */
const MC_SPLIT_PRESETS = {
  '1':   { lo: 1, hi: 1 },
  '1-2': { lo: 1, hi: 2 },
  '1-3': { lo: 1, hi: 3 },
};

// Whole days from local start-of-today THROUGH the end of dateStr ('YYYY-MM-DD')
// — the ONE inclusive end-of-day deadline rule both MC cards share (decision
// §5.2): a deadline of today = 1 day of runway. Math.round absorbs DST 23/25h days.
/**
 * @param {string} dateStr
 */
function inclusiveDaysUntil(dateStr) {
  const target = new Date(dateStr + 'T00:00:00');
  return Math.round((target.getTime() - startOfDay(new Date()).getTime()) / MS_PER_DAY) + 1;
}

// The effective what-if multiplier (non-numeric state reads as 1) — the ONE read
// shared by the engines (getMCSimCounts), the basis subtitle, and the result notes.
function mcWhatifScale() {
  return typeof state.mcThroughputScale === 'number' ? state.mcThroughputScale : 1;
}

// The effective split-rate range (malformed/absent state reads as the identity {1,1})
// — the ONE read shared by the When engine (monteCarloWhen), the when-memo key, and
// the when result note. Split-rate is a FocusedObjective-style affordance layered on
// the canonical ranged-scope draw: items often fan out into more work while being
// worked, so each simulation inflates its backlog by a factor drawn from this range.
// {lo:1,hi:1} (the default) is the no-op: the engine's equality gate skips the draw,
// so a dormant split is byte-identical to no split. WHEN-card only — never how-many.
function mcSplitRate() {
  const sr = state.mcSplitRate;
  if (sr && typeof sr.lo === 'number' && typeof sr.hi === 'number' && sr.lo >= 1 && sr.hi >= sr.lo) return sr;
  return { lo: 1, hi: 1 };
}

// The SIMULATION-side counts: the daily pool with the what-if pace multiplier
// applied. Only the two engines read this — the basis histogram shows the
// unscaled history (it is history) and the sample-size guards gate on unscaled
// counts/rows (a what-if changes the scenario, not the evidence). Fractional
// scaled counts are fine downstream: how-many floors its percentiles, and the
// when-loop's final-day interpolation divides by the (positive) scaled draw.
function getMCSimCounts() {
  return getMCSimCountsFor(getMCForecastCounts());
}

// The what-if scale over an explicit pool, so a caller with its own cohort (the
// Coach chat's forecast tool) simulates under the same scenario the card shows.
/**
 * @param {readonly number[]} counts
 * @returns {readonly number[]}
 */
function getMCSimCountsFor(counts) {
  const scale = mcWhatifScale();
  return scale === 1 ? counts : counts.map(c => c * scale);
}

/**
 * @param {number} days
 * @param {number} [sims]
 * @param {readonly number[]} [counts]
 * @returns {MCHowManyResult|null}
 */
function monteCarloHowMany(days, sims = MC_SIM_COUNT, counts = getMCSimCounts()) {
  // Counts source respects both the global Break-down-by lens and the per-card
  // forecast-group override (state.mcForecastGroup). Falls back to aggregate
  // when neither is engaged — see getMCForecastCounts(). getMCSimCounts applies
  // the what-if pace multiplier (1 = the history as-is). A caller with
  // its own cohort (the Coach chat's forecast tool) passes its pool as `counts`;
  // the simulation is the same either way.
  return calculateMonteCarloHowMany(days, counts, sims, Math.random);
}

/**
 * @param {number|MCRange|null|undefined} scope
 * @param {number} [sims]
 * @param {readonly number[]} [counts]
 * @returns {MCWhenResult|null}
 */
function monteCarloWhen(scope, sims = MC_SIM_COUNT, counts = getMCSimCounts()) {
  return calculateMonteCarloWhen(scope, counts, sims, MC_HORIZON_DAYS, mcSplitRate(), Math.random);
}

// Display label + colour for the currently-selected forecast group. Null when
// '__all' / no breakdown — callers use that to fall back to neutral chrome.
function getMCForecastGroupMeta() {
  if (state.breakdownBy === 'none' || state.mcForecastGroup === '__all') return null;
  const groups = getBreakdownGroups(getCompleted());
  return groups.find(g => g.key === state.mcForecastGroup) || null;
}

