// ============================================================================
// CFD DYSFUNCTION ADVISORY
// ============================================================================
// The unchanged two-band bucket fields describe recorded flow balance (created
// minus dated departures), including backlog, rather than current unfinished work.
// Old resolution dates can exclude reopened work; other closed outcomes depart too.
// `wip-creep` detects a widening balance that held. `delivery-stall` detects few
// recorded departures with a positive balance and real arrivals in the window.
// The arrival gate excludes stale exports' synthetic flat tails. Both can fire.
// The registry uses the whole dataset, without a date window, for every import
// format; the multi-band chart's revised history does not change this detector.
const CFD_ADVISORY = {
  MIN_DAYS: 21,                 // need ≥3 weeks of history before claiming a trend
  WINDOW_DAYS: 42,             // analyse the trailing ~6 weeks
  WIP_MIN_ABS: 5,              // band must have widened by ≥5 items (ignore toy boards)
  WIP_MIN_REL: 0.5,           // …and by ≥50% vs the window's first half
  STALL_MIN_WIP: 8,           // delivery-stall needs a positive recorded balance
  STALL_MAX_DELIVERED_FRAC: 0.05,  // <5% of the end pool delivered across the window
  STALL_MIN_ARRIVED: 1,       // …and ≥1 arrival in the window (board is live, not a stale export's flat tail)
};

// Pure: given the daily cumulative buckets ([{date,created,resolved,wip}], oldest
// → newest) cfdDailyBuckets produces, return { signals, … } describing the
// trailing-window dysfunction, or null when the flow looks healthy / there's too
// little history. No `state`, no DOM — driven directly in tests.
/** @param {readonly CfdDysfunctionBucket[]|null} buckets @returns {CfdDysfunctionResult|null} */
function detectCfdDysfunction(buckets) {
  if (!buckets || buckets.length < CFD_ADVISORY.MIN_DAYS) return null;
  const win = buckets.slice(-CFD_ADVISORY.WINDOW_DAYS);   // slice(-n) already clamps n to length
  const n = win.length;
  const half = Math.floor(n / 2);
  if (half < 1) return null;
  const firstHalf = win.slice(0, half);
  const secondHalf = win.slice(n - half);          // symmetric halves (drops the middle day on odd n)
  const meanWip = (/** @type {readonly CfdDysfunctionBucket[]} */ arr) => arr.reduce((s, b) => s + b.wip, 0) / arr.length;
  const firstWip = meanWip(firstHalf);
  const secondWip = meanWip(secondHalf);
  const wipGrowth = secondWip - firstWip;
  const endWip = win[n - 1].wip;
  // Events WITHIN the window are cumulative[last] − cumulative[day-before-window], not
  // − cumulative[win[0]] (which excludes the first window day's events — an off-by-one
  // that measured n−1 days while the copy says "the last ~N weeks"). Baseline on the
  // bucket immediately before the window; when the window IS the whole history
  // (startIdx 0) the baseline is an implicit zero.
  const startIdx = buckets.length - n;
  const prev = startIdx > 0 ? buckets[startIdx - 1] : { resolved: 0, created: 0 };
  const delivered = win[n - 1].resolved - prev.resolved;
  const arrived = win[n - 1].created - prev.created;   // liveness: real arrivals in the window

  /** @type {CfdDysfunctionSignal[]} */
  const signals = [];

  // --- Signal 1: recorded balance widened and held ---
  const secondTrough = Math.min(...secondHalf.map(b => b.wip));
  if (wipGrowth >= CFD_ADVISORY.WIP_MIN_ABS &&
      firstWip > 0 && wipGrowth / firstWip >= CFD_ADVISORY.WIP_MIN_REL &&
      secondTrough >= firstWip) {
    // "Climbing for N days" = trailing run during which recorded balance stayed above the
    // baseline it rose from (firstWip). Walk back from the end until it dips to
    // or below that baseline.
    let days = 0;
    for (let i = n - 1; i >= 0; i--) {
      if (win[i].wip <= firstWip) break;
      days++;
    }
    signals.push({
      kind: 'wip-creep',
      startWip: Math.round(firstWip),
      endWip,
      growth: Math.round(wipGrowth),
      days: Math.max(days, half),   // never under-report below the half we measured the rise across
    });
  }

  // --- Signal 2: few recorded departures with a positive balance ---
  // The `arrived` gate rejects a stale export's synthetic flat tail (no events →
  // not a real stall); see the header comment. Without it, any old CSV with open
  // items false-fires a recorded-departure slowdown.
  const stallCap = Math.max(1, Math.round(endWip * CFD_ADVISORY.STALL_MAX_DELIVERED_FRAC));
  if (endWip >= CFD_ADVISORY.STALL_MIN_WIP && delivered <= stallCap && arrived >= CFD_ADVISORY.STALL_MIN_ARRIVED) {
    signals.push({ kind: 'delivery-stall', endWip, delivered, days: n });
  }

  if (signals.length === 0) return null;
  return { signals, windowDays: n };
}

// Registered in 16z-advisory-registry.js as a defineAdvisory({...}) entry (slotId
// 'pageCfdBanner'); the registry owns the memo (composite state.rows +
// state.statusCategoriesById — see the entry's own comment for that rationale),
// the slot lookup, the collapse gate, and the render. This file keeps only the
// pure detectCfdDysfunction(buckets) above.

