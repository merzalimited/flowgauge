// Interpolated quantile over an ALREADY-SORTED ascending array. Factored out so
// percentile() and percentiles() share one definition and can't drift apart.
/**
 * @param {readonly number[]} sorted
 * @param {number} p
 * @returns {number | undefined}
 */
function quantileOfSorted(sorted, p) {
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/** @overload @param {readonly number[]} arr @param {50|70|85|95|98} p @returns {number} */
/** @overload @param {readonly number[]} arr @param {number} p @returns {number|undefined} */
/**
 * @param {readonly number[]} arr
 * @param {number} p
 * @returns {number | undefined}
 */
function percentile(arr, p) {
  if (arr.length === 0) return 0;
  return quantileOfSorted([...arr].sort((a, b) => a - b), p);
}

// Several percentiles of ONE array with a SINGLE sort. The histograms/scatters and
// the aging chart each take p50/p85/p95 (the distribution tile five) back-to-back;
// percentile() would re-sort the same array once per call. Returns an array aligned
// to `ps`. Empty input -> all zeros, matching percentile()'s empty contract.
/** @overload @param {readonly number[]} arr @param {readonly [50,70,85,95,98]} ps @returns {[number,number,number,number,number]} */
/** @overload @param {readonly number[]} arr @param {readonly [50,85,95]} ps @returns {[number,number,number]} */
/** @overload @param {readonly number[]} arr @param {readonly number[]} ps @returns {Array<number|undefined>} */
/**
 * @param {readonly number[]} arr
 * @param {readonly number[]} ps
 * @returns {Array<number | undefined>}
 */
function percentiles(arr, ps) {
  if (arr.length === 0) return ps.map(() => 0);
  const sorted = [...arr].sort((a, b) => a - b);
  return ps.map(p => quantileOfSorted(sorted, p));
}

// Percentile over a RIGHT-CENSORED sample. `sortedSurvivors` are the finite,
// ascending observed values; the remaining (totalN − sortedSurvivors.length)
// observations are censored at the top — known only to be "at least the cap", i.e.
// the SLOWEST (Monte-Carlo "when" sims that never reached the target within the
// horizon). Uses the same idx = (p/100)·(N−1) interpolation as percentile() but
// over the full N-length sample, so a requested quantile whose rank falls into the
// censored region returns Infinity — that quantile is beyond the horizon and can't
// be bounded. With no censoring (totalN === survivors.length) it is identical to
// percentile(). Dropping the censored sims and taking percentile() over the
// survivors instead truncates the slow tail and biases the upper percentiles
// optimistically — the bug this exists to prevent.
/**
 * @param {readonly number[]} sortedSurvivors
 * @param {number} totalN
 * @param {number} p
 * @returns {number | undefined}
 */
function censoredPercentile(sortedSurvivors, totalN, p) {
  const S = sortedSurvivors.length;
  if (S === 0 || totalN === 0) return Infinity;
  const idx = (p / 100) * (totalN - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (hi > S - 1) return Infinity;            // the high neighbour is censored
  if (lo === hi) return sortedSurvivors[lo];
  return sortedSurvivors[lo] + (sortedSurvivors[hi] - sortedSurvivors[lo]) * (idx - lo);
}
