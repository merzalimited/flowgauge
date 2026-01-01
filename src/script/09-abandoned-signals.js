// ============================================================================
// ABANDONED SIGNALS
// ============================================================================
// Two honest diagnostic signals, not a "5–15% healthy band" pseudo-anchor:
//   trend       — later-vs-earlier abandonment rate, events split BY COUNT
//                 into earlier/later halves (±1 on odd counts), not a time split
//   composition — if any single Type or Label dominates the abandoned set
//
// Abandoned work is counted, never timed: Kanban defines no duration for it.
//
// Returns:
//   { count, rate, trend, composition, primary }
// where primary is one of 'composition' | 'trend' | 'none' and names the
// headline signal the tile should surface above the fold.
/** @param {readonly NormalizedIssue[]} filteredRows @param {AbandonedSignalOptions} [options] @returns {AbandonedSignals} */
function computeAbandonedSignals(filteredRows, { concentrationThreshold = state.abandonedConcentrationThreshold, workflowConfig = dashboardWorkflowConfig() } = {}) {
  const abandoned = filteredRows.filter(r => isAbandoned(r, { workflowConfig }));
  const completed = filteredRows.filter(r => isCompleted(r, { workflowConfig }));
  const committedTotal = completed.length + abandoned.length;
  const rate = committedTotal > 0 ? (abandoned.length / committedTotal * 100) : null;

  // --- Trend: split events BY COUNT into earlier/later halves (near-equal samples per side, ±1 on odd counts) and compute the rate on each ---
  // Scope = the abandoned + completed rows in the current filter. Events are
  // date-SORTED, then split by count at the midpoint (NOT bisected by a calendar
  // time-window), so a late slump in cancellations lands in the recent half and
  // reads as a downward trend even when filter selections don't change.
  //
  // Same fallback chain on both sides — using only r.resolved for completed
  // items would silently drop completions that only have Status Category
  // Changed populated (Resolved is often sparse — under 20% on some client
  // CSVs), biasing the denominator while abandoned events still count via
  // their fallbacks.
  const eventsWithDates = [
    ...abandoned.map(r => ({ r, date: getCompletionDateOrUpdated(r), isAb: true  })),
    ...completed.map(r => ({ r, date: getCompletionDateOrUpdated(r), isAb: false })),
  ].filter(/** @returns {e is {r: NormalizedIssue, date: Date, isAb: boolean}} */ e => !!e.date);
  /** @type {AbandonedTrend|null} */
  let trend = null;
  if (eventsWithDates.length >= 8) {
    // Need a reasonable sample on both sides; 4-per-half is our floor for a
    // trend signal to mean anything statistically. Below that we hide the
    // arrow rather than show a spurious direction.
    const sorted = eventsWithDates.slice().sort((a, b) => +a.date - +b.date);
    const midIdx = Math.floor(sorted.length / 2);
    const prev = sorted.slice(0, midIdx);
    const curr = sorted.slice(midIdx);
    const prevCommitted = prev.length;
    const prevAb = prev.filter(e => e.isAb).length;
    const currCommitted = curr.length;
    const currAb = curr.filter(e => e.isAb).length;
    if (prevCommitted >= 4 && currCommitted >= 4) {
      const prevRate = (prevAb / prevCommitted) * 100;
      const currRate = (currAb / currCommitted) * 100;
      const deltaPp = currRate - prevRate;
      // Direction tolerance: < 1 percentage point = flat. Otherwise the arrow
      // will flicker between up/down on small absolute changes that aren't
      // signal.
      const direction = Math.abs(deltaPp) < 1 ? 'flat'
                        : (deltaPp > 0 ? 'up' : 'down');
      trend = { prevRate, currRate, deltaPp, direction,
                prevWindow: prevCommitted, currWindow: currCommitted };
    }
  }

  // --- Composition: top Type and top Label among abandoned items ---
  // Labels are many-to-many; an item with two labels counts for both, so the
  // label "share" can exceed 100%. We pick the biggest dominant signal; the
  // share is computed against the abandoned-item count (denominator stays
  // simple even when labels overlap).
  /** @type {AbandonedComposition|null} */
  let composition = null;
  if (abandoned.length >= 4) {
    /** @type {Map<string, number>} */
    const typeCounts = new Map();
    abandoned.forEach(r => {
      const t = r.type && r.type.trim() ? r.type : '(no type)';
      typeCounts.set(t, (typeCounts.get(t) || 0) + 1);
    });
    const topType = [...typeCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    /** @type {Map<string, number>} */
    const labelCounts = new Map();
    abandoned.forEach(r => {
      const labels = (r.labels && r.labels.length) ? r.labels : [];
      labels.forEach(l => labelCounts.set(l, (labelCounts.get(l) || 0) + 1));
    });
    const topLabel = [...labelCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    const typeShare  = topType  ? (topType[1]  / abandoned.length) * 100 : 0;
    const labelShare = topLabel ? (topLabel[1] / abandoned.length) * 100 : 0;
    if (typeShare >= labelShare && typeShare > 0) {
      composition = { kind: 'type',  key: topType[0],  count: topType[1],  share: typeShare,  total: abandoned.length };
    } else if (labelShare > 0) {
      composition = { kind: 'label', key: topLabel[0], count: topLabel[1], share: labelShare, total: abandoned.length };
    }
  }

  // --- Pick the primary diagnostic ---
  // Order: composition (if above threshold) → trend → none. Composition
  // outranks trend because "X is being cancelled disproportionately" points at
  // a cause; a trend describes the pattern but not the source.
  const thresh = concentrationThreshold ?? 50;
  /** @type {AbandonedSignals['primary']} */
  let primary = 'none';
  // A stored threshold stays unvalidated; the comparison coerces it.
  if (composition && composition.share >= /** @type {number} */ (thresh)) primary = 'composition';
  else if (trend) primary = 'trend';

  return { count: abandoned.length, rate, trend, composition, primary };
}

