// ============================================================================
// NEGATIVE TIME-IN-STATUS ADVISORY
// ============================================================================
// A negative `[CHART] Time in Status` number cannot be a length of time, and the parse
// keeps it. This is the export-wide notice for that input: the figures that would need it,
// Cycle Time, Active Time and Work Item Age, are left empty for the item, each where it is shown,
// so the item can be out of view while the headline figures still leave it out.
// It changes no parsing and no figure.

// Pure: { count, total } when at least one row holds a finite negative time in status,
// else null. Finite only: an infinite negative is the unreadable class, raised by
// detectUnreadableTimeInStatus, so one value is never raised under two names. A row
// holding one of each is counted by both. A row with no time-in-status record is clean.
/** @param {readonly NormalizedIssue[]} rows */
function detectNegativeTimeInStatus(rows) {
  const count = rows.filter(r => Object.values(r.timeInStatus || {}).some(ms => ms < 0 && Number.isFinite(ms))).length;
  return count > 0 ? { count, total: rows.length } : null;
}
