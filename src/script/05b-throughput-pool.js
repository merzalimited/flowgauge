// How far the dataset's evidence reaches — the latest timestamp ANYWHERE in the data
// (Updated, transition events, completion/created anchors), capped at now. Used by the
// throughput bucketing to tell a fully-elapsed final period from a mid-period export,
// and to append honest trailing zero periods for stalled boards. NOT datasetMaxEventDate()
// in 05-filtering.js (do not merge): that one anchors the date presets on the latest flow event and is
// uncapped. Per-row MAX of all evidence, not a fallback chain — on real exports Updated
// can lag Resolved (the anonymised fixture's maxUpdated < maxResolved), and a chain would
// put coverage BELOW the latest completion, breaking the guarantee that
// coverage ≥ the latest completion. Transition rows carry no Updated column;
// their evidence is transitions[].at (epoch ms, sorted ascending). Memoized on state.rows
// identity — it runs several times per refresh (guards + both forecasts + basis chart).
/** @type {{rows: NormalizedIssue[]|null, maxMs: number}} */
const _coverageMemo = { rows: null, maxMs: 0 };
/**
 * @param {number} [nowMs]
 * @returns {Date|null}
 */
function datasetCoverageEnd(nowMs) {
  const rows = state.rows;
  if (_coverageMemo.rows !== rows) {
    let max = 0;
    for (const r of rows) {
      if (r.updated && r.updated.getTime() > max) max = r.updated.getTime();
      if (r.transitions && r.transitions.length) {
        const t = r.transitions[r.transitions.length - 1].at;
        if (t > max) max = t;
      }
      const a = getDateWindowAnchor(r);
      if (a && a.getTime() > max) max = a.getTime();
    }
    _coverageMemo.rows = rows;
    _coverageMemo.maxMs = max;
  }
  // The memo holds the RAW evidence max; the now-cap applies at READ time, so a
  // dataset with future-dated evidence can't freeze "now" at first-call time for
  // the rest of the session. The cap is the caller's clock reading (nowMs) when one
  // is handed in, so one reading can govern a whole set of figures; omitted, the
  // clock is read here.
  const max = _coverageMemo.maxMs;
  return max > 0 ? new Date(Math.min(max, nowMs ?? Date.now())) : null;
}

/**
 * @param {Date|number|string} d
 */
function startOfWeek(d) {
  const date = new Date(d);
  const day = date.getDay();
  const diff = (day === 0 ? -6 : 1) - day;  // Monday start
  date.setDate(date.getDate() + diff);
  date.setHours(0, 0, 0, 0);
  return date;
}
/**
 * @param {Date|number|string} d
 */
function startOfDay(d) {
  const date = new Date(d);
  date.setHours(0, 0, 0, 0);
  return date;
}
/**
 * @param {Date} d
 * @param {unknown} period
 */
function bucketDate(d, period) {
  if (period === 'day') return startOfDay(d);
  return startOfWeek(d);
}

// Maximum gap-filled buckets in a period series. At DAILY granularity 1000 is about
// 2.7 years; weekly (1000 wk is about 19 yr) never trips in practice. The old inline
// loops capped at 1000 by walking FORWARD from the earliest period and stopping —
// which silently dropped the most RECENT periods on a longer daily span (a wrong
// chart with no warning, and a truncated tail feeding the Throughput KPI trend +
// Monte Carlo). MAX_PERIOD_BUCKETS + gapFilledPeriodAxis below keep the most recent
// buckets instead (left-truncation, matching the CFD's MAX_BUCKETS intent) and report
// how many were dropped so the chart can say so out loud.
const MAX_PERIOD_BUCKETS = 1000;

// Gap-filled, DST-safe period axis spanning [firstKey, lastKey] inclusive — one Date
// per period (day or week). `sortedKeys` is ascending epoch-ms period-start keys
// (already bucketDate-aligned). If the span exceeds MAX_PERIOD_BUCKETS, keeps the most
// RECENT buckets and sets `.dropped` on the returned array to the count omitted from
// the front. Returns [] for empty input. Callers map their own counts onto the axis,
// so the iteration + cap logic lives in one place.
/**
 * @param {readonly number[]} sortedKeys
 * @param {unknown} period
 * @param {boolean} [exactWeeks] count the calendar weeks in the span, so the cap and `.dropped` are exact
 * @returns {Date[] & {dropped?: number}}
 */
function gapFilledPeriodAxis(sortedKeys, period, exactWeeks = false) {
  if (!sortedKeys || sortedKeys.length === 0) return [];
  const stepDays = period === 'day' ? 1 : 7;
  const firstKey = sortedKeys[0];
  const lastKey = sortedKeys[sortedKeys.length - 1];
  // ms-division only SIZES the window (approximate across DST); the forward walk
  // below is the source of truth for the actual dates. Week keys are local midnights,
  // so a clock shift is far below half a week and rounding counts the weeks exactly.
  const toWhole = exactWeeks ? Math.round : Math.floor;
  const spanPeriods = toWhole((lastKey - firstKey) / (stepDays * MS_PER_DAY)) + 1;
  let dropped = 0;
  let cursor = new Date(firstKey);
  if (spanPeriods > MAX_PERIOD_BUCKETS) {
    dropped = spanPeriods - MAX_PERIOD_BUCKETS;
    cursor = new Date(lastKey);
    cursor.setDate(cursor.getDate() - stepDays * (MAX_PERIOD_BUCKETS - 1));
    cursor.setHours(0, 0, 0, 0);
  }
  const end = new Date(lastKey);
  /** @type {Date[] & {dropped?: number}} */
  const axis = [];
  // Start is already bounded; the +4 slack only guards DST rounding at the edge.
  let iter = 0;
  while (cursor.getTime() <= end.getTime() && iter++ < MAX_PERIOD_BUCKETS + 4) {
    axis.push(new Date(cursor));
    cursor.setDate(cursor.getDate() + stepDays);
    cursor.setHours(0, 0, 0, 0);
  }
  if (dropped > 0) axis.dropped = dropped;
  return axis;
}

// FRONT-half companion to gapFilledPeriodAxis: bucket `rows` by `period` on
// dateAccessor(row), fold each bucket via reducer(date, bucketRows), gap-fill onto
// the shared keep-recent axis, and forward the left-truncation `.dropped` marker.
// A row whose accessor returns falsy is skipped (mirrors throughputBucketsForRows'
// `if (!end) return`). `reducer` gets the axis Date + the rows in that bucket ([]
// for a gap-filled period) and returns the output element; it must not mutate the array.
/**
 * @template Row, Bucket
 * @param {readonly Row[]} rows
 * @param {(row: Row) => Date|null|undefined} dateAccessor
 * @param {unknown} period
 * @param {(date: Date, rowsInBucket: Row[]) => Bucket} reducer
 * @returns {Bucket[] & {dropped?: number}}
 */
function bucketByPeriod(rows, dateAccessor, period, reducer) {
  /** @type {Map<number, Row[]>} */
  const groups = new Map();
  rows.forEach(r => {
    const d = dateAccessor(r);
    if (!d) return;
    const k = bucketDate(d, period).getTime();
    const arr = groups.get(k);
    if (arr) arr.push(r); else groups.set(k, [r]);
  });
  const keys = Array.from(groups.keys()).sort((a, b) => a - b);
  const axis = gapFilledPeriodAxis(keys, period);
  /** @type {Bucket[] & {dropped?: number}} */
  const result = axis.map(d => reducer(d, groups.get(d.getTime()) || []));
  if (axis.dropped) result.dropped = axis.dropped;
  return result;
}

// Refactored core: any row set + any period → an array of [{date, count}]
// buckets covering the full date range, gaps filled with zero. Pulled out of
// throughputBuckets() so the Monte Carlo "forecast for: <group>" picker can
// build its own input distribution from a filtered row set without rebuilding
// the gap-filling / DST-safe iteration logic. See getMCForecastCounts().
/**
 * @param {readonly NormalizedIssue[]} rows
 * @param {unknown} period
 * @param {ThroughputBucketOptions} [options]
 * @returns {ThroughputBuckets}
 */
function throughputBucketsForRows(rows, period, { extendToCoverage = false, cutoffMs, floorMs } = {}) {
  if (!rows || rows.length === 0) return [];
  /** @type {Map<number, number>} */
  const buckets = new Map();
  rows.forEach(r => {
    // Bucket on Resolved, falling back to Status Category Changed — the SAME
    // acceptance rule getCompleted() uses (and the abandonment trend's §5565
    // canon). Gating on r.resolved alone silently dropped Done items whose
    // Resolved was never set but whose SCC gives a valid done-date (Resolved is
    // sparse — under 20% on some exports; the transition WIP-fallback
    // manufactures more such rows). That made Throughput / the Throughput KPI /
    // the Monte Carlo history under-count completions that Delivered (getCompleted)
    // already includes. Callers pass an already-completed cohort, so every row
    // here is expected to carry one of the two dates.
    const end = getCompletionDate(r);
    if (!end) return;
    const b = bucketDate(end, period);
    const key = b.getTime();
    buckets.set(key, (buckets.get(key) || 0) + 1);
  });
  const keys = Array.from(buckets.keys()).sort((a, b) => a - b);
  if (extendToCoverage && keys.length > 0) {
    // Seed the axis with the start of the last FULL period before the coverage cutoff,
    // so gapFilledPeriodAxis manufactures the trailing zero periods — and keeps owning
    // the gap-fill, the DST-safe walk, the MAX_PERIOD_BUCKETS cap and the .dropped flag
    // (no second walk). A stalled cohort then samples honest trailing zeros instead of
    // a pool that ends at its last completion (optimistic bias — the canon's documented
    // failure direction; RESEARCH-monte-carlo.md §5.1, "extend everything"). When the
    // cutoff sits inside the period already holding the last completion this is a no-op
    // and the result is byte-identical to the unextended call.
    const cutoff = cutoffMs != null ? cutoffMs : throughputCoverageCutoffMs();
    const containing = bucketDate(new Date(cutoff - 1), period);
    const seed = periodEndMs(containing, period) <= cutoff
      ? containing
      : bucketDate(new Date(containing.getTime() - 1), period);
    if (seed.getTime() > keys[keys.length - 1]) keys.push(seed.getTime());
  }
  // Symmetric LEFT-edge seed for a sampling-window brush: when a floor (the
  // window's start) is given, extend the axis back to it so leading idle days
  // INSIDE the selected window are sampled as the honest zeros they are — the
  // mirror of the right-edge coverage extension (same optimistic-bias guard;
  // without it a window that opens on a quiet stretch silently drops those zeros
  // and over-states the pace). Callers must keep floorMs within real coverage
  // (the brush only selects visible buckets; presets clamp to the first
  // completion) so this never manufactures pre-data zeros.
  if (floorMs != null && keys.length > 0) {
    const floorKey = bucketDate(new Date(floorMs), period).getTime();
    if (floorKey < keys[0]) keys.unshift(floorKey);
  }
  const axis = gapFilledPeriodAxis(keys, period);
  /** @type {ThroughputBuckets} */
  const result = axis.map(d => ({ date: d, count: buckets.get(d.getTime()) || 0 }));
  if (axis.dropped) result.dropped = axis.dropped;
  return result;
}

// Calendar-aware EXCLUSIVE end of the period starting at `start` — the next period's
// first instant, via the same setDate walk gapFilledPeriodAxis uses, so DST-stretched
// or -shrunk weeks (167h/169h) resolve to real midnights rather than start + fixed ms.
/**
 * @param {Date} start
 * @param {unknown} period
 */
function periodEndMs(start, period) {
  const d = new Date(start);
  d.setDate(d.getDate() + (period === 'day' ? 1 : 7));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// The exclusive upper bound of calendar time the throughput bucketing may treat as
// covered: now, the dataset's evidence reach (datasetCoverageEnd), and — when the
// GLOBAL date filter sets a TO bound — the end of that day. The +1 turns the filter's
// inclusive last-instant bound (23:59:59.999) into an exclusive boundary: bucket ends
// are exclusive midnights, and without the +1 a fully-selected week ending exactly at
// the next midnight is dropped as "partial" by 1ms. Per-chart windows
// (state.chartDateRanges) are deliberately NOT consulted — the MC pool and the KPIs
// follow the global filter only. The MC sampling-window brush
// (state.mcSamplingWindow) DOES bound the MC pool's right edge, but it does so by
// passing an explicit cutoffMs into throughputBucketsForRows from buildMCPoolCounts
// (the MC-only path) — never here — so this shared helper stays global-only and the
// Throughput KPI/chart that also call it are untouched.
// nowMs is the caller's clock reading: it is the "now" bound and the cap on the evidence
// reach alike, so one reading governs the whole cutoff. Omitted, the clock is read.
/**
 * @param {number} [nowMs]
 */
function throughputCoverageCutoffMs(nowMs) {
  const cov = datasetCoverageEnd(nowMs);
  const now = nowMs ?? Date.now();
  let cutoff = Math.min(now, cov ? cov.getTime() : now);
  if (state.dateRange && state.dateRange.to) {
    cutoff = Math.min(cutoff, state.dateRange.to.getTime() + 1);
  }
  return cutoff;
}

// True when the LAST bucket's period extends past the dataset's covered time
// (throughputCoverageCutoffMs) — the export ended mid-period, so the bucket's low
// count is an artifact, not a real low-throughput period. Coverage is a DATASET-level
// property (evidence = Updated / transition timestamps / completion anchors via
// datasetCoverageEnd), NOT the cohort's last completion: a fully-elapsed final period
// with completions in it must be KEPT. Comparing against
// min(now, maxCompletion-of-the-cohort) would be a TAUTOLOGY — maxCompletion always
// lies inside the last bucket by construction, so every dataset would silently drop its
// freshest period (RESEARCH-monte-carlo.md §2.1).
// Dataset-level coverage also makes the per-group case honest: a breakdown group whose
// last completion was March, on a dataset covering June, reads as stalled (its final
// bucket is full and kept, trailing zeros follow). Period end uses the calendar walk
// (periodEndMs), not fixed ms, so DST weeks classify correctly. Shared by the KPI
// trends and the Monte Carlo pool so both treat the boundary identically.
/**
 * @param {readonly {date: Date}[]} buckets
 * @param {unknown} period
 * @param {number} [cutoffMs]
 */
function lastBucketIsPartial(buckets, period, cutoffMs) {
  if (!buckets || buckets.length === 0) return false;
  const cutoff = cutoffMs != null ? cutoffMs : throughputCoverageCutoffMs();
  return periodEndMs(buckets[buckets.length - 1].date, period) > cutoff;
}

// What a weekly bar chart tells the reader about its faded bars, in the one wording every chart shares.
const PARTIAL_WEEKS_NOTE = 'Weeks start on Monday; faded bars are partial weeks.';

// The earliest date `dateOf` reads from `rows`, as epoch ms; Infinity when it reads none.
/** @template Row @param {readonly Row[]} rows @param {(row: Row) => Date|null|undefined} dateOf */
function earliestDateMs(rows, dateOf) {
  let earliest = Infinity;
  for (const r of rows) {
    const d = dateOf(r);
    if (d && d.getTime() < earliest) earliest = d.getTime();
  }
  return earliest;
}

// The later of a FROM instant and the start of the day of the earliest sample. A missing or Invalid Date FROM (NaN)
// reads as none, as the row filter reads it, and so does a missing sample (Infinity).
/** @param {number} earliestSampleMs @param {number|null|undefined} fromMs */
function coveredFromMs(earliestSampleMs, fromMs) {
  return Math.max(fromMs || -Infinity, startOfDay(earliestSampleMs).getTime() || -Infinity);
}

// The first whole day a rate counts: a FROM inside a day starts at the next local midnight, a FROM on a midnight is
// that day, and the earliest sample's day bounds it as in coveredFromMs. Monte Carlo keeps its own copy of this rule
// (mcDateWindowSampleStart), so its file stays unchanged.
/** @param {number} earliestSampleMs @param {number|null} fromMs */
function firstCoveredDayMs(earliestSampleMs, fromMs) {
  if (fromMs == null) return coveredFromMs(earliestSampleMs, null);
  const fromDay = startOfDay(fromMs);
  return coveredFromMs(earliestSampleMs, fromDay.getTime() < fromMs ? periodEndMs(fromDay, 'day') : fromDay.getTime());
}

// Whole local days from the midnight fromMs up to the midnight endMs, stepped by the calendar so a clock-change day
// counts as one day; 0 when endMs is not after fromMs.
/** @param {number} fromMs @param {number} endMs */
function coveredDayCount(fromMs, endMs) {
  let days = 0;
  for (let t = fromMs; t < endMs; t = periodEndMs(new Date(t), 'day')) days++;
  return days;
}

// The local midnight `days` calendar days before the midnight endMs.
/** @param {number} endMs @param {number} days */
function daysBeforeMs(endMs, days) {
  const d = new Date(endMs);
  d.setDate(d.getDate() - days);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// The instants a chart's bars count between: the first covered instant is the later of the selected FROM (the chart's
// own window when it has one, else the global one) and the start of the day of the earliest sample in the chart's
// selection before date filtering, so a bar before either is partial; the cutoff is the observation cutoff, bounded by
// the chart's own TO when it has an override. An Invalid Date bound reads as none, as the row filter reads it.
/**
 * @param {string} chartId
 * @param {number} earliestSampleMs
 */
function chartCoverageBounds(chartId, earliestSampleMs) {
  const override = chartWindow(chartId);
  let cutoffMs = throughputCoverageCutoffMs();
  if (override) {
    const cov = datasetCoverageEnd();
    cutoffMs = Math.min(cov ? cov.getTime() : Date.now(), override.to ? override.to.getTime() + 1 : Infinity);
  }
  return { firstMs: coveredFromMs(earliestSampleMs, (override || state.dateRange).from?.getTime()), cutoffMs };
}

// Per bucket, the instants it counts: from the later of its start and the first covered instant to the last instant
// before the earlier of its exclusive end and the cutoff. A bucket is partial when either end is cut.
/**
 * @param {readonly {date: Date}[]} buckets
 * @param {unknown} period
 * @param {number} firstCoveredMs
 * @param {number} cutoffMs
 * @returns {{countedFrom: number, countedTo: number, partial: boolean}[]}
 */
function periodCoverage(buckets, period, firstCoveredMs, cutoffMs) {
  return buckets.map(b => {
    const start = b.date.getTime();
    const end = periodEndMs(b.date, period);
    const countedFrom = Math.max(start, firstCoveredMs);
    const countedTo = Math.min(end, cutoffMs) - 1;
    return { countedFrom, countedTo, partial: countedFrom > start || countedTo < end - 1 };
  });
}

// The tooltip line naming a partial week's counted days, inclusive at both ends.
/** @param {{countedFrom: number, countedTo: number}} coverage */
function partialWeekLine(coverage) {
  return `Partial week: counted ${formatScopeDate(new Date(coverage.countedFrom))} to ${formatScopeDate(new Date(coverage.countedTo))}.`;
}

/**
 * @param {readonly NormalizedIssue[]} [rows]
 * @param {ThroughputBucketOptions & {period?: unknown, workflowConfig?: MetricWorkflowConfig}} [opts]
 * @returns {ThroughputBuckets}
 */
function throughputBuckets(rows, opts) {
  // `rows` undefined → getCompleted falls back to the global filtered set. The
  // Throughput chart passes getChartRows('throughput') for its per-chart window.
  // `opts` passthrough: renderKPIs opts into extendToCoverage (stalled-board trailing
  // zeros — a product decision); the chart and the Demand tile don't.
  // Per-refresh counter of the EXTEND-path builds (the priciest: sort + DST-safe
  // gap-fill across the calendar span). renderKPIs threads ONE grid into the
  // builders, so the counter reads 1. The CFD/MC extend-callers go through
  // throughputBucketsForRows DIRECTLY, never this wrapper, so they're correctly excluded.
  if (opts && opts.extendToCoverage) state._throughputExtendBuilds = (state._throughputExtendBuilds || 0) + 1;
  return throughputBucketsForRows(getCompleted(rows, { workflowConfig: opts && opts.workflowConfig }), (opts && opts.period) || state.throughputPeriod, opts);
}
