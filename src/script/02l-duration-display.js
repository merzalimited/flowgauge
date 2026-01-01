/**
 * @typedef {'hours'|'days'} DurationUnit
 * @typedef {{binSize: number, visibleMax: number}} HistogramBinRange
 */
// "Nice" step for adaptive binning: rounds a raw bin width up to 1/2/5 × 10^n so bin
// edges fall on readable numbers (1, 2, 5, 10, 20, 50, …). Clamped to ≥1 for the
// day-scale Lead/Cycle metrics — sub-day bins are noise here.
/** @param {number} x @returns {number} */
function niceStep(x) {
  if (!(x > 0)) return 1;
  const exp = Math.floor(Math.log10(x));
  const base = Math.pow(10, exp);
  const f = x / base;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return Math.max(1, nice * base);
}

// Adaptive histogram bins for the Lead/Cycle distributions. Anchors the visible range
// to ~P98 (NOT the max — a lone 180-day outlier must not compress the bulk into the
// first two bins), picks a nice bin width targeting ~`targetBins` bins, and routes
// everything at/beyond the visible max into a final "Nth+" overflow bin. The legacy
// "1-day bins to 30" is simply the case where P98 ≲ 30. Both Lead and Cycle call this
// (each on its own values, so each gets a range that fits its own scale). Returns the
// bins, their lower-bound labels (+ overflow), the chosen binSize, the visible max,
// and the count of visible (non-overflow) bins. `fixed` ({ binSize, visibleMax }) replaces
// the P98-anchored range, for hours mode's whole-hour bins (durationHistogramBins).
/** @param {readonly number[]} values @param {number} [targetBins] @param {HistogramBinRange} [fixed] @returns {{binSize: number, visibleMax: number, numVisibleBins: number, bins: number[], labels: string[]}} */
function computeAdaptiveHistogram(values, targetBins = 30, fixed) {
  const { binSize, visibleMax } = fixed || adaptiveHistogramRange(values, targetBins);
  const numVisibleBins = Math.round(visibleMax / binSize);
  /** @type {number[]} */
  const bins = new Array(numVisibleBins + 1).fill(0);   // last slot = the "Nth+" overflow
  values.forEach(v => {
    if (v >= visibleMax) bins[numVisibleBins]++;
    else bins[Math.floor(v / binSize)]++;
  });
  const labels = [];
  for (let i = 0; i < numVisibleBins; i++) labels.push(String(i * binSize));
  labels.push(`${visibleMax}+`);
  return { binSize, visibleMax, numVisibleBins, bins, labels };
}

/** @param {readonly number[]} values @param {number} targetBins @returns {HistogramBinRange} */
function adaptiveHistogramRange(values, targetBins) {
  const p98 = percentile(values, 98);
  const binSize = niceStep(Math.max(p98, 1) / targetBins);
  return { binSize, visibleMax: Math.max(binSize, Math.ceil(p98 / binSize) * binSize) };
}

// Lead Time and Cycle Time each read in hours when their own global series' 85th percentile
// is under this many days; a team delivering within hours would otherwise read "0.2 days".
const HOURS_BELOW_DAYS = 1;

// The display unit ('hours' | 'days') for every figure of one clock this refresh: Cycle is
// decided over getCycleTimeSeries().series, Lead over getLeadTimeSeries().series, each
// GLOBAL so a windowed card and the global tile can never disagree. Each clock chooses its
// own unit. Display only: every value stays in days.
/** @param {readonly {value: number}[]} series @returns {DurationUnit} */
function durationDisplayUnit(series) {
  return percentile(series.map(s => s.value), 85) < HOURS_BELOW_DAYS ? 'hours' : 'days';
}

// A duration held in days, as a one-decimal number in `unit`; the caller adds the label. A
// positive hours figure that would round to 0.0 reads "<0.1", so fast work never reads as zero.
/** @param {number} days @param {DurationUnit} unit @returns {string} */
function fmtDuration(days, unit) {
  if (unit === 'hours' && days * 24 > 0 && days * 24 < 0.05) return '<0.1';
  return (unit === 'hours' ? days * 24 : days).toFixed(1);
}

// A duration histogram's day values in `unit`, with the fixed range hours mode bins on: whole
// hours up to one day at most, so a long tail lands in the overflow bar. Days keep the adaptive range.
/** @param {readonly number[]} days @param {DurationUnit} unit @returns {{values: readonly number[], binRange: HistogramBinRange|undefined}} */
function durationHistogramBins(days, unit) {
  if (unit !== 'hours') return { values: days, binRange: undefined };
  const hours = days.map(v => v * 24);
  return { values: hours, binRange: { binSize: 1, visibleMax: Math.min(24, Math.max(1, Math.ceil(percentile(hours, 98)))) } };
}
