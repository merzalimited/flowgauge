// ============================================================================
// CONTRADICTORY TIME-IN-STATUS ADVISORY
// ============================================================================
// A stored `[CHART] Time in Status` number, or the row's numbers added together, more than a day
// longer than the item has existed by its own dates cannot be right on both sides, and the export
// cannot say which side is wrong. This is the export-wide notice for that input: the figures that
// would need it, Cycle Time, Active Time and Work Item Age, are left empty for the item, each
// where it is shown, so the item can be out of view while the headline figures still leave it out.
// It changes no parsing and no figure.

// Pure: { count, total } when at least one row holds a stored time that conflicts with the row's
// own dates, alone or as the row's times added together (timeInStatusValueDefect), else null. A
// value that is also unreadable or negative is raised under that name only; a row holding one
// of each is counted by both notices.
/** @param {readonly NormalizedIssue[]} rows */
function detectContradictoryTimeInStatus(rows) {
  const conflicts = (/** @type {TimeInStatusDefect|null} */ defect) => defect === 'contradictory' || defect === 'contradictoryTotal';
  const count = rows.filter(r => {
    const totalLongerThanItem = isStoredTimeInStatusTotalLongerThanItem(r);
    return Object.values(r.timeInStatus || {}).some(ms => conflicts(timeInStatusValueDefect(r, ms, totalLongerThanItem)));
  }).length;
  return count > 0 ? { count, total: rows.length } : null;
}
