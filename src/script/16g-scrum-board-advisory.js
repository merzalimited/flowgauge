// ============================================================================
// SCRUM-BOARD DISCLOSURE ADVISORY
// ============================================================================
// Flowgauge applies pure Kanban-flow canon (throughput, cycle time, the forecast),
// but the canonical real export is Scrum-dominated and carries a Sprint column
// (harvested into norm.sprints) that is never used as a signal. The metrics still
// apply, but a Scrum team reads its board in sprints, so it should know we are
// reading it through a continuous-flow lens rather than sprint by sprint.
//
// This is a one-line honest disclosure (it changes NO metric): when a material
// share of items carry Sprint data, surface a dismissible info banner. A Kanban
// board carries no Sprint field at all, so the fraction cleanly separates the two.
// Pure detector -> unit-testable, mirroring the other data-shape advisories.
const SCRUM_BOARD = {
  MIN_FRAC: 0.5,   // >=50% of items carry Sprint data -> Scrum-dominated (Kanban carries ~none)
};

// Pure: given normalized rows, return { frac, withSprint, total } when a material
// share carry Sprint data (norm.sprints, the collectMultiValue array), else null.
/** @param {readonly NormalizedIssue[]|null|undefined} rows */
function detectScrumBoard(rows) {
  const rs = rows || [];
  const total = rs.length;
  if (total === 0) return null;
  let withSprint = 0;
  for (const r of rs) {
    if (r.sprints && r.sprints.length > 0) withSprint++;
  }
  const frac = withSprint / total;
  if (frac < SCRUM_BOARD.MIN_FRAC) return null;
  return { frac, withSprint, total };
}
