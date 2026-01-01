import { test, expect } from '@playwright/test';
import { sharedPageDescribe, INDEX_HTML } from './_helpers';

// Guards the Monte Carlo sample pool's COVERAGE boundary (RESEARCH-monte-carlo.md §2.1-2):
//
//   1. A trailing PARTIAL period (export captured mid-period) is dropped — its low
//      count is an artifact, and sampling it biases every forecast.
//   2. A fully-elapsed final period is KEPT. The old predicate compared the bucket end
//      against min(now, maxCompletion-of-the-cohort), which is a TAUTOLOGY (the latest
//      completion always lies inside the last bucket), so EVERY dataset silently lost
//      its freshest period.
//   3. The boundary is the dataset's evidence COVERAGE (Updated / transition timestamps /
//      completion anchors, capped at now, narrowed by the global date-filter TO bound),
//      via datasetCoverageEnd → throughputCoverageCutoffMs.
//   4. The pool EXTENDS to coverage with trailing zero periods (extendToCoverage), so a
//      stalled cohort samples honest zeros instead of a pool ending at its last
//      completion (optimistic bias). Interior gap zeros stay in the pool.
//
// Mutation-proof anchor: remove the `buckets.pop()` → the mid-period test's counts gain
// the partial week.
//
// The coverage-cutoff, kept-final-week, interior-zero, >1000-day and TO-bound tests moved
// to scripts/lib/monte-carlo-partial-bucket.test.mjs, which also holds an
// identical copy of the mid-period test kept here and carries their mutation anchors.

// The test below is synthetic-only (state.rows overwritten directly, no CSV
// upload) and sets every state field it reads, on one shared page.goto — same idiom
// as array-stat-helpers.spec.ts.
sharedPageDescribe('Monte Carlo pool coverage boundary', async (page) => {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
}, (getPage) => {
  test('a mid-period final week is excluded from the forecast sample pool', async () => {
    const page = getPage();
    const r = await page.evaluate(() => {
      state.completionRule = 'resolutionDone';
      state.throughputPeriod = 'week';
      state.breakdownBy = 'none';
      state.mcForecastGroup = '__all';
      state.dateRange = { from: null, to: null };
      const mk = (resolved: Date) => ({
        type: 'Story', resolution: 'Done', created: new Date(2024, 11, 1), resolved,
      } as NormalizedIssue);
      // 2 full weeks then a partial final week (Wed only): counts [2, 2, 1]. The rows
      // carry NO evidence past the last completion (no Updated), so coverage ends at
      // the Wednesday completion — mid-week — and the final bucket is genuinely partial.
      state.rows = state.filtered = [
        mk(new Date(2025, 0, 6)), mk(new Date(2025, 0, 7)),   // week of Jan 6
        mk(new Date(2025, 0, 13)), mk(new Date(2025, 0, 14)), // week of Jan 13
        mk(new Date(2025, 0, 22)),                            // week of Jan 20 — partial (Wed)
      ];

      const completed = getCompleted();
      const raw = throughputBucketsForRows(completed, 'week');
      return {
        rawCounts: raw.map(b => b.count),
        partial: lastBucketIsPartial(raw, 'week'),
        counts: buildMCPoolCounts(completed, 'week'),
        // PRODUCTION basis is fixed DAILY regardless of the toggle (set to 'week'
        // above): getMCForecastCounts must equal the day-built pool. A mutant that
        // threads state.throughputPeriod back in returns the weekly pool instead.
        productionIsDaily: JSON.stringify(getMCForecastCounts())
          === JSON.stringify(buildMCPoolCounts(completed, 'day')),
      };
    });

    // Non-vacuity + precondition: three weekly buckets, the last one partial.
    expect(r.rawCounts).toEqual([2, 2, 1]);
    expect(r.partial).toBe(true);
    // THE FIX: the partial final week is dropped from the MC sample pool.
    expect(r.counts).toEqual([2, 2]);
    expect(r.productionIsDaily).toBe(true);
  });

});
