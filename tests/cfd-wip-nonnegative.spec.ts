import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Guards that the CFD WIP band can never go negative. cfdDailyBuckets built the
// arrivals curve (createdTs) from rows WITH a Created date, but the departures curve
// (resolvedTs) from ALL rows. A malformed row with a blank/unparseable Created but a
// valid Resolved was counted as a departure with no matching arrival, so
// wip = cumC − cumR dipped below zero (Chart.js then drew the WIP band under the Done
// line) and the "still some WIP?" right-edge heuristic mis-fired.
//
// Mutation-proof: remove the `if (!r.created) return null;` departure guard → row B
// (no Created, Resolved Jan 10) re-enters resolvedTs and the final bucket's wip = −1,
// failing the "wip >= 0 in every bucket" assertion.

test.describe('CFD WIP band stays non-negative with a blank-Created row', () => {
  test('a row with no Created date is not counted as a departure (no matching arrival)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.dateRange = { from: null, to: null };
      state.inputFormat = 'snapshot';
      const rows = [
        // Healthy item: arrives Jan 1, departs Jan 2.
        { created: new Date(2025, 0, 1), resolved: new Date(2025, 0, 2), statusCategory: 'Done', status: 'Done' },
        // Malformed export: NO Created, but a Resolved date — must not depart alone.
        { created: null, resolved: new Date(2025, 0, 10), statusCategory: 'Done', status: 'Done' },
      ] as Partial<NormalizedIssue>[] as NormalizedIssue[];
      const buckets = cfdDailyBuckets(rows);
      if (!buckets) return { count: 0, minWip: null, maxWip: null };
      const wips = buckets.map(b => b.wip);
      return { count: buckets.length, minWip: Math.min(...wips), maxWip: Math.max(...wips) };
    });

    expect(r.count).toBeGreaterThan(0);
    // THE FIX: no bucket dips below zero.
    expect(r.minWip).toBeGreaterThanOrEqual(0);
    // Non-vacuity: there IS real WIP in the band (the healthy item is in-flight on Jan 1).
    expect(r.maxWip).toBeGreaterThanOrEqual(1);
  });
});
