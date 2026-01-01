// ============================================================================
// UNREADABLE TIME-IN-STATUS ADVISORY
// ============================================================================
// A stored `[CHART] Time in Status` number longer than the ceiling, or one too large to add up,
// is not accepted as a duration, and the parse keeps both. This is the export-wide notice for
// that input: the Cycle Time card counts only the delivered items inside its own date range, so
// its footnote can be out of view while the headline figures still leave those items out. It
// changes no parsing and no figure.

// Pure: { count, total } when at least one row holds a stored time longer than the ceiling
// (isStoredTimeInStatusTooLong, which never judges a row with a transition timeline) or
// time-in-status data that cannot be totalled to a finite number, else null. Summing magnitudes
// catches an infinite number of either sign and finite numbers too large to add in any order,
// whichever status holds them, so every item getCycleTimeSeries counts as
// unreadableExcludedCount is counted here. A row with no time-in-status record is readable.
/** @param {readonly NormalizedIssue[]} rows */
function detectUnreadableTimeInStatus(rows) {
  const magnitude = (/** @type {NormalizedIssue} */ r) => Object.values(r.timeInStatus || {}).reduce((total, ms) => total + Math.abs(ms), 0);
  const tooLong = (/** @type {NormalizedIssue} */ r) => Object.values(r.timeInStatus || {}).some(ms => isStoredTimeInStatusTooLong(r, ms));
  const count = rows.filter(r => !Number.isFinite(magnitude(r)) || tooLong(r)).length;
  return count > 0 ? { count, total: rows.length } : null;
}
