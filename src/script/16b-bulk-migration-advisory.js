// ============================================================================
// BULK-MIGRATION DATA-QUALITY ADVISORY
// ============================================================================
// Completion anchors on the FIRST entry into a Done-category status for
// timeline imports, so a board-config artifact can show: hundreds of
// already-resolved items bulk-migrated into a "Completed" column on ONE day. The engine faithfully reports
// those as completions that day — correct per the metric, but a migration
// artifact that distorts throughput / lead-cycle / the forecast for that window.
//
// This is the honest "no silent caveats" heads-up: when one calendar day holds an
// implausible share of ALL completions, surface a dismissible advisory. It changes
// NO metric (getCompletionDate is untouched) — it only flags the shape, mirroring
// the cfd-dysfunction advisory (pure detector → compute*Advisory wrapper → banner →
// notifications-tray registry).
//
// FIRES ON BOTH IMPORT SHAPES, but the honest CLAIM differs by what "completion"
// means — so the advisory carries a `framing` and the banner copy branches on it:
//   • TRANSITION / live ('event') — completion = first entry into a Done status via
//     the changelog (ActionableAgile / JiraMetrics canon; row.flow.completedMs), so
//     "N items reached Done on one day" is a true timeline EVENT claim.
//   • SNAPSHOT / [CHART] ('cluster') — completion = the bulk-stampable Resolution /
//     Status-Category-Changed field (getCompletionDate's snapshot path). Atlassian's
//     own docs: bulk operations STAMP that field with one date across many issues, so
//     we can only assert the DATA FACT that many items share one completion date —
//     NOT an entered-Done event. Match-or-exceed: Atlassian expects the user to know
//     to JQL-filter administrative closures; AA says surface anomalies + investigate.
//     We proactively disclose the cluster (the part that also poisons the forecast,
//     which AA's outlier-robust percentiles don't protect). Was transitions-only; the
//     snapshot framing is the typical "analyse one team" file.
//
// The detection core (detectBulkMigration) is pure over a list of completion
// timestamps (ms) → unit-testable with synthetic inputs, mirroring detectCfdDysfunction.
const BULK_MIGRATION = {
  MIN_ITEMS: 20,   // ≥20 completions on the peak day (ignore toy boards / normal busy days)
  MIN_FRAC: 0.40,  // …AND that day holds ≥40% of ALL completions (the anomaly discriminator)
};

// Pure: given a list of completion timestamps (ms), bucket by LOCAL calendar day and
// return the dominant single-day spike when it clears BOTH gates, else null. Bucketing
// is LOCAL (not UTC) to match every other visible surface in the app — throughput, CFD,
// and the date filter all bucket by local midnight (`startOfDay` in 05b-throughput-pool.js) —
// so the peak day this advisory names always agrees with what the rest of the dashboard
// shows for that day, and a one-local-day burst that straddles 00:00 UTC doesn't get
// silently split into two under-threshold UTC buckets. No `state`, no DOM — driven
// directly in tests.
/** @param {readonly number[]|null|undefined} completionMs */
function detectBulkMigration(completionMs) {
  // Filter to finite timestamps ONCE so `total` (the share denominator) and the per-day
  // buckets count the SAME set — a stray null/NaN can't dilute the fraction below the gate.
  const ms = (completionMs || []).filter(t => Number.isFinite(t));
  if (ms.length < BULK_MIGRATION.MIN_ITEMS) return null;
  const byDay = new Map();
  for (const t of ms) {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);                   // local midnight — mirrors startOfDay
    const dayKey = d.getTime();
    byDay.set(dayKey, (byDay.get(dayKey) || 0) + 1);
  }
  let peakDayMs = null, peakCount = 0;
  for (const [dayKey, c] of byDay) {
    if (c > peakCount) { peakCount = c; peakDayMs = dayKey; }
  }
  const total = ms.length;
  if (peakCount < BULK_MIGRATION.MIN_ITEMS) return null;            // absolute floor
  if (peakCount / total < BULK_MIGRATION.MIN_FRAC) return null;     // share-of-total (load-bearing)
  return { peakDayMs, peakCount, total, frac: peakCount / total };
}

// Registered in 16z-advisory-registry.js as a defineAdvisory({...}) entry (slotId
// 'pageBulkMigrationBanner'); the registry owns the memo (composite state.rows +
// state.statusCategoriesById + state.completionRule — see the entry's own comment for
// that rationale), the slot lookup, the collapse gate, and the render. This file
// keeps only the pure detectBulkMigration(completionMs) above. `framing` ('event' for
// timeline imports, 'cluster' for snapshot/[CHART]) lets the banner make only the claim
// each shape's completion date supports — see the header.
