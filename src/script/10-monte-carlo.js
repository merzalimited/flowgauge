// ============================================================================
// MONTE CARLO
// ============================================================================
// The forecast horizon: simulations run at most this many DAYS (~2.7 years).
// The when-engine right-censors sims that exceed it; the how-many card refuses
// deadlines beyond it (its date picker carries the same bound) — otherwise 10k
// sims × thousands of draws would freeze the main thread for an answer nobody
// can act on. Deliberately the SAME constant for both cards.
const MC_HORIZON_DAYS = 1000;

// The trial count both engines default to — named so the evidence-fold summary
// ("replayed N times") can cite the real figure instead of a second hardcoded 10000.
const MC_SIM_COUNT = 10000;

// Confidence-keyed marker colours for the forecast charts (matching
// ActionableAgile's MC legend): on a COMMITMENT surface
// the colour grades the risk of promising at that level — 95% chance = the
// safe quote (family green), 50% = the coin flip (family red). The diagnostic
// charts (scatter/histogram/aging) keep the rank-keyed ladder; both keyings
// share the hot-means-bad invariant. The canvas side of the --confNN CSS aliases
// is mcConfColor() / mcConfText() in 06b-chart-theme.js, read from the computed
// tokens so the markers follow the theme and the opt-in CVD palette. They
// rank-reverse through pctHex / pctText: 95% confidence → the p50/cool colour,
// 50% → the p95/hot one.

/**
 * @typedef {{ readonly lo: number, readonly hi: number }} MCRange
 * @typedef {{ p50: number, p70: number, p85: number, p95: number, samples: number[] }} MCHowManyResult
 * @typedef {{ p50: number | null, p70: number | null, p85: number | null, p95: number | null, samples: number[], runawayFraction: number }} MCWhenResult
 */

/**
 * @param {number} days
 * @param {readonly number[]} counts
 * @param {number} sims
 * @param {() => number} random
 * @returns {MCHowManyResult | null}
 */
function calculateMonteCarloHowMany(days, counts, sims, random) {
  if (counts.length === 0) return null;
  // The pool is DAILY: one uniform draw per remaining calendar day, including
  // weekend/idle zeros at their true frequency. A 10-day horizon is exactly
  // 10 draws, with no sub-period interpolation (RESEARCH-monte-carlo.md §5.4).
  // Whole days; guard against a zero-length horizon (sample at least one day).
  const steps = Math.max(1, Math.round(days));

  const totals = [];
  for (let i = 0; i < sims; i++) {
    let total = 0;
    for (let s = 0; s < steps; s++) {
      total += counts[Math.floor(random() * counts.length)];
    }
    totals.push(total);
  }
  // Keys are confidence levels (not percentile ranks): for a "how many items"
  // forecast, being X% confident of delivering AT LEAST N items means taking
  // the (100-X)th percentile of the sample distribution.
  //   p50 confidence → P50 of samples
  //   p70 confidence → P30 of samples
  //   p85 confidence → P15 of samples
  //   p95 confidence → P5  of samples
  // Math.floor, not round: the result rows promise "N or more", so an
  // interpolated quantile of 12.6 must report 12 — rounding up would overstate
  // the confidence claim. (percentiles() sorts its own copy; samples stay in
  // simulation order, renderMCDistribution re-sorts for binning.)
  // These fixed valid ranks return numbers, including the helper's empty-pool zeros.
  const [howMany50, howMany70, howMany85, howMany95] = /** @type {number[]} */ (percentiles(totals, [50, 30, 15, 5]));
  return {
    p50: Math.floor(howMany50),
    p70: Math.floor(howMany70),
    p85: Math.floor(howMany85),
    p95: Math.floor(howMany95),
    samples: totals,
  };
}

/**
 * @param {number | MCRange | null | undefined} scope
 * @param {readonly number[]} counts
 * @param {number} sims
 * @param {number} horizonDays
 * @param {MCRange} splitRate
 * @param {() => number} random
 * @returns {MCWhenResult | null}
 */
function calculateMonteCarloWhen(scope, counts, sims, horizonDays, splitRate, random) {
  // `scope` is a number (fixed backlog) or { lo, hi } (Magennis-style ranged scope —
  // scope uncertainty matters as much as pace; items split while being worked, so a
  // "100-150" range simulates both the pace AND the backlog size). With lo === hi the
  // per-sim draw is skipped entirely, so a plain number consumes the exact same RNG
  // sequence as before — seeded tests and single-value behaviour are byte-identical.
  const lo = typeof scope === 'number' ? scope : (scope ? scope.lo : NaN);
  const hi = typeof scope === 'number' ? scope : (scope ? scope.hi : NaN);
  // A point split-rate range skips the per-simulation split draw.
  const { lo: splitLo, hi: splitHi } = splitRate;
  if (counts.length === 0 || !(lo >= 1) || !(hi >= lo)) return null;

  // Each simulation consumes the backlog one sampled DAY at a time. To avoid every
  // percentile collapsing onto the same integer day (when itemCount is small relative
  // to typical daily throughput), we interpolate within the final day — uniform
  // arrival assumed — so the samples keep sub-day resolution for the histogram and
  // the target-date comparison. The DISPLAYED percentiles are whole days (see
  // fmtWhen's ceil below).
  const periods = [];
  for (let i = 0; i < sims; i++) {
    // Ranged scope: each simulation draws its own backlog size uniformly from
    // [lo, hi] — the scope's uncertainty flows into the spread of outcomes.
    let itemCount = lo === hi ? lo : lo + Math.floor(random() * (hi - lo + 1));
    // Split-rate: items often fan out into more work as they're worked. Each sim
    // draws a continuous split factor from [splitLo, splitHi] and inflates the
    // backlog by it (rounded to a whole item target, floored at 1). A point range
    // skips the draw; a factor of 1 leaves itemCount unchanged.
    const split = splitLo === splitHi ? splitLo : splitLo + random() * (splitHi - splitLo);
    if (split !== 1) itemCount = Math.max(1, Math.round(itemCount * split));
    let done = 0, p = 0;
    let lastSample = 0;
    while (done < itemCount && p < horizonDays) {
      lastSample = counts[Math.floor(random() * counts.length)];
      done += lastSample;
      p++;
    }
    // Only trials still unfinished at the horizon are right-censored; completion
    // on the final supported day retains its fractional sample below.
    if (done < itemCount) {
      continue;
    }
    // Fractional adjustment: if the last period overshot, we only needed part of it.
    // remaining = items still needed at the start of the last period
    // fraction = remaining / lastSample (clamped to (0, 1])
    if (lastSample > 0 && done >= itemCount) {
      const remaining = itemCount - (done - lastSample);
      const fraction = Math.max(0, Math.min(1, remaining / lastSample));
      p = (p - 1) + fraction;
    }
    periods.push(p);
  }
  // If even the median sim never finishes (>50% runaway), the forecast is
  // unreliable — suppress it entirely.
  const runaway = sims - periods.length;
  if (periods.length < sims * 0.5) return null;
  periods.sort((a, b) => a - b);
  // Percentiles over the FULL sample, treating the runaway sims as right-censored
  // at the top (they are the slowest). A quantile that lands in the censored region
  // is "beyond the forecast horizon" → null, surfaced honestly rather than as a
  // falsely-precise number. Previously the runaways were dropped and percentiles
  // taken over the surviving (faster) subset, which truncated the slow tail and
  // made p85 / p95 — the commitment bounds — read optimistically. With no runaways
  // (the common case) this is byte-identical to percentile(periods, …).
  //
  // Displayed values are WHOLE DAYS, CEIL'd: "within N days" is an upper bound, so
  // it must round up, never down — the old toFixed(1) rounded to nearest and could
  // shave time off the commitment bound. Returned as numbers (days), not strings.
  // Fixed valid ranks return a number or Infinity for a censored bound.
  /** @param {number | undefined} v */
  const fmtWhen = (v) => Number.isFinite(v) ? Math.ceil(/** @type {number} */ (v)) : null;
  return {
    p50: fmtWhen(censoredPercentile(periods, sims, 50)),
    p70: fmtWhen(censoredPercentile(periods, sims, 70)),
    p85: fmtWhen(censoredPercentile(periods, sims, 85)),
    p95: fmtWhen(censoredPercentile(periods, sims, 95)),
    samples: periods,     // days, fractional tail preserved for binning/comparison
    runawayFraction: runaway / sims,
  };
}

