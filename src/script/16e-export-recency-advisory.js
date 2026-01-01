// ============================================================================
// EXPORT-RECENCY (STALENESS) ADVISORY
// ============================================================================
// Every other data-shape advisory describes the SHAPE of the data; this one
// describes its AGE. A CSV exported weeks ago still renders work-in-progress,
// aging, "currently blocked", "open now", and the forecast's recent-pace tail as
// if they were current, and cfdDailyBuckets even extends its right edge to today
// whenever WIP exists, so a months-old export grows a long synthetic flat CFD
// tail with no heads-up. On a file-import product, a stale export is the single
// most likely silent distortion of every now-relative (stock) metric.
//
// This is the honest "no silent caveats" heads-up: when the most recent activity
// in the data is more than EXPORT_RECENCY.STALE_DAYS old, surface a dismissible
// info banner naming the date. It changes NO metric; it only flags the age,
// mirroring the bulk-migration advisory (pure detector, compute*Advisory wrapper,
// banner, notifications-tray registry).
//
// Gate: state.liveActive === false AND state.githubProject == null. A live desktop
// pull is current by definition, so the caveat is meaningless there. We gate on
// liveActive (NOT !liveBoardConfig, which is null on the live project-fallback path
// and would mis-fire). A GitHub Project read needs its OWN arm because it deliberately
// leaves liveActive false (it must not offer a Jira refresh or eject) while being just
// as current: a Project read describes the board at READ time, however quiet that board
// has been, so issue activity age is not export age there — and the same holds for a
// restored GitHub snapshot. Every CSV / snapshot / sample-data path has liveActive ===
// false and no githubProject, so the caveat is live there.
//
// Atlassian is silent on export age (their surfaces are live, not files);
// ActionableAgile shows a "date last updated" per dataset, which this matches.
const EXPORT_RECENCY = {
  STALE_DAYS: 14,    // older than this -> flag stale (the ActionableAgile-style freshness signal)
  FUTURE_DAYS: 1,    // edge more than this far in the FUTURE -> flag future-dated (clock skew / mis-parse).
                     // >1 day, not >0, so an ordinary timezone offset (an edge a few hours ahead) doesn't fire.
};

// Pure: given the data's most-recent-activity timestamp (ms) and "now" (ms), classify the
// gap. Returns { ageDays, edgeMs, future } when the data is materially stale (past) OR
// future-dated, else null. A future edge (negative age) is a DIFFERENT problem from
// staleness — a clock-skewed machine, a wrong M/d⇄d/M reading that produced future dates,
// or a hand-edited cell — so it gets its own variant rather than being silently swallowed
// by the `ageDays <= STALE_DAYS` past-only gate. Both inputs are PARAMETERS (no Date.now()
// inside) so every branch is deterministic and unit-testable, mirroring detectBulkMigration.
/** @param {number} edgeMs @param {number} nowMs */
function detectExportRecency(edgeMs, nowMs) {
  if (!Number.isFinite(edgeMs) || !Number.isFinite(nowMs)) return null;
  const DAY = MS_PER_DAY;
  const ageDays = Math.floor((nowMs - edgeMs) / DAY);
  // Floor is correct for the gate above (fires exactly when >1 day ahead), but
  // floor rounds AWAY from zero for a negative age, so a 1.1-day-ahead edge floors to -2 and
  // would over-report as "2 days" if displayed straight. aheadDays truncates toward zero from
  // the true (unfloored) days-ahead so the displayed magnitude reads "1 day", not "2".
  if (ageDays < -EXPORT_RECENCY.FUTURE_DAYS) {
    return { ageDays, edgeMs, future: true, aheadDays: Math.trunc((edgeMs - nowMs) / DAY) };
  }
  if (ageDays > EXPORT_RECENCY.STALE_DAYS) return { ageDays, edgeMs, future: false };
  return null;
}

// The data's right edge: the latest activity timestamp across all rows. Reads the
// created date, the completion date (resolved / SCC / timeline), and, on transition
// imports, the last recorded transition, so a board with no completions still
// reports its true recency. The `if (r.created)` / `if (done)` guards skip the
// `+null === 0` trap (a dateless row must not register as activity at the epoch).
// Returns -Infinity for an empty / dateless dataset, so detectExportRecency then
// returns null on its non-finite guard (and a fully-unrecognised export, which has
// no dates, never mis-fires this as "55 years old").
/** @param {readonly NormalizedIssue[]|null|undefined} rows */
function dataRightEdgeMs(rows) {
  let max = -Infinity;
  for (const r of (rows || [])) {
    if (r.created) { const t = +r.created; if (t > max) max = t; }
    const done = getCompletionDate(r);
    if (done) { const t = +done; if (t > max) max = t; }
    const trs = r.transitions;
    if (trs && trs.length) { const t = +trs[trs.length - 1].at; if (Number.isFinite(t) && t > max) max = t; }
  }
  return max;
}

// Registered in 16z-advisory-registry.js as a defineAdvisory({...}) entry (slotId
// 'pageExportRecencyBanner'); the registry owns the memo (keyed on state.rows), the
// slot lookup, the collapse gate, and the render. This file keeps only the pure
// detectExportRecency(edgeMs, nowMs) + dataRightEdgeMs(rows) above.
