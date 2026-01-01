// Checked arrival buckets and the Demand vs Capability result behind Net Flow.
// `a` is a period's arrivals and `t` its deliveries.

/**
 * @typedef {'unknown'|'green'|'amber'|'red'} DemandCapabilityBand
 * @typedef {{date: Date, a: number, t: number}} DemandCapabilityPeriod
 * @typedef {{rows?: readonly NormalizedIssue[], rowsBeforeDateFilter?: readonly NormalizedIssue[], period?: unknown, dcWindow?: unknown, greenRatio?: unknown, amberRatio?: unknown, cutoffMs?: number, fromMs?: number|null, workflowConfig?: MetricWorkflowConfig}} DemandCapabilityOptions
 * @typedef {{arrivalRate: number, throughputRate: number, ratio: number|null, band: DemandCapabilityBand, window: number, spark: DemandCapabilityPeriod[], period: unknown}} DemandCapabilityResult
 */

// Arrival = items created in each period. The structural counterpart to
// throughputBuckets() for the Demand-vs-Capability tile.
// Same gap-filled, DST-safe iteration; just bucketing on r.created instead
// of r.resolved. Respects the current filters via state.filtered.
/**
 * @param {readonly NormalizedIssue[]} [rows]
 * @param {unknown} [period]
 * @returns {ThroughputBuckets}
 */
function arrivalBuckets(rows = state.filtered, period = state.throughputPeriod) {
  // Rows without a created date are skipped by bucketByPeriod (Jira always
  // populates Created, so this only fires on broken data).
  return bucketByPeriod(rows, r => r.created, period,
    (date, rows) => ({ date, count: rows.length }));
}

// Demand-vs-Capability signal for the Volume cluster's tile.
// Counts arrivals and deliveries per day over the last dcWindow periods of days ending at the
// coverage cutoff's midnight (a week is 7 days), clamped at the first covered day, whose earliest sample is read from the selection before date filtering, and shows each
// as a rate per period. Quiet days count as zeros on both sides, so a stalled board reads as one;
// the trailing partial day is left out. Null when fewer than one period of days is covered, or
// when there is no dated item on either side. `window` is the days counted.
/**
 * @param {DemandCapabilityOptions} [options]
 * @returns {DemandCapabilityResult|null}
 */
function computeDemandCapability({ rows, rowsBeforeDateFilter = state.filteredNoDate, period = state.throughputPeriod, dcWindow = state.dcWindow, greenRatio = state.dcGreenRatio, amberRatio = state.dcAmberRatio, cutoffMs, fromMs = state.dateRange?.from?.getTime() ?? null, workflowConfig } = {}) {
  const arrivals = arrivalBuckets(rows, period);
  const throughput = throughputBuckets(rows, { period, workflowConfig });
  if (arrivals.length === 0 && throughput.length === 0) return null;

  // The sparkline's shared period axis. Use the union of period keys so a quiet stretch
  // on either side shows up as a zero rather than getting silently elided.
  /** @type {Map<number, DemandCapabilityPeriod>} */
  const map = new Map();
  arrivals.forEach(a => {
    const k = a.date.getTime();
    map.set(k, { date: a.date, a: a.count, t: 0 });
  });
  throughput.forEach(t => {
    const k = t.date.getTime();
    const existing = map.get(k);
    if (existing) existing.t = t.count;
    else map.set(k, { date: t.date, a: 0, t: t.count });
  });
  const aligned = [...map.values()].sort((x, y) => x.date.getTime() - y.date.getTime());

  // The sparkline leaves out the trailing partial period (its low count is an artifact, not a
  // real low-throughput period), as every sibling (KPI trends, MC pool, failure-demand) does.
  if (lastBucketIsPartial(aligned, period, cutoffMs)) aligned.pop();

  const source = rows ?? state.filtered;
  const completed = getCompleted(source, { workflowConfig });
  const completionTimes = completed.map(r => getCompletionDate(r)?.getTime() ?? NaN);
  const createdTimes = source.map(r => r.created?.getTime() ?? NaN);
  /** @param {readonly NormalizedIssue[]} sampleRows @param {readonly NormalizedIssue[]} completedRows */
  const earliestSampleMs = (sampleRows, completedRows) => Math.min(earliestDateMs(sampleRows, r => r.created), earliestDateMs(completedRows, getCompletionDate));
  const firstCoveredMs = firstCoveredDayMs(
    Math.min(earliestSampleMs(source, completed), earliestSampleMs(rowsBeforeDateFilter, getCompleted(rowsBeforeDateFilter, { workflowConfig }))), fromMs);
  const endMs = startOfDay(cutoffMs ?? throughputCoverageCutoffMs()).getTime();
  const periodDays = period === 'day' ? 1 : 7;
  // Saved tweak values cross this boundary unvalidated; JavaScript's own coercion of them here and in the band is the existing behaviour.
  const requestedDays = /** @type {number} */ (dcWindow || 4) * periodDays;
  const windowStartMs = Math.max(firstCoveredMs, daysBeforeMs(endMs, requestedDays));
  const windowDays = coveredDayCount(windowStartMs, endMs);
  if (windowDays < periodDays) return null;

  /** @param {readonly number[]} times */
  const ratePerPeriod = times => times.filter(t => t >= windowStartMs && t < endMs).length / windowDays * periodDays;
  const arrMean = ratePerPeriod(createdTimes);
  const tputMean = ratePerPeriod(completionTimes);
  const ratio = arrMean > 0 ? tputMean / arrMean : null;
  // Threshold check: ratio drives the band; band gates the colour. Defaults
  // from state.dcGreenRatio / state.dcAmberRatio; both Tweakable.
  /** @type {DemandCapabilityBand} */
  let band = 'amber';
  if (ratio == null) band = 'unknown';
  else if (ratio >= /** @type {number} */ (greenRatio ?? 0.95)) band = 'green';
  else if (ratio < /** @type {number} */ (amberRatio ?? 0.80)) band = 'red';

  // Sparkline series: last 8 periods (or fewer if the dataset is short). The
  // tile renders these as two SVG polylines on a shared scale.
  const sparkN = Math.min(8, aligned.length);
  const spark = aligned.slice(-sparkN);

  return {
    arrivalRate: arrMean,
    throughputRate: tputMean,
    ratio,
    band,
    window: windowDays,
    spark,
    period,
  };
}
