import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// The CFD must bucket completions by the LOCAL calendar day, exactly like the
// Throughput and Monte Carlo charts. A UTC-day floor would put a completion near a day boundary east/west of
// UTC on a DIFFERENT column in the CFD than on
// the throughput chart. Invisible at the UTC CI runner, so this spec pins a non-UTC zone.

test.describe('CFD buckets by local day, agreeing with throughput', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });   // UTC+5:30 — a completion at 03:00 local is the prior UTC day

  test('a completion near a day boundary lands on the same local day in the CFD and throughput', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.completionRule = 'default';     // resolved !== null → completed
      state.statusCategoriesById = {};
      state.inferredCategoryBaseline = {};
      // 2025-01-15 03:00 local (IST) === 2025-01-14 21:30 UTC. UTC-day floor → Jan 14;
      // local-day floor → Jan 15. Throughput buckets by local day → Jan 15.
      const created = new Date(2025, 0, 10, 9, 0, 0);
      const resolved = new Date(2025, 0, 15, 3, 0, 0);
      const row = {
        key: 'A', type: 'Story', resolution: 'Done', status: 'Done', statusCategory: 'Done',
        created, resolved, labels: [],
      } as Partial<NormalizedIssue> as NormalizedIssue;

      // 2-band path (snapshot/[CHART]).
      const cfd = cfdDailyBuckets([row], { from: null, to: null })!;
      const cfdDoneBucket = cfd.find(b => b.done === 1)!;

      // Throughput (the chart we must agree with).
      const tp = throughputBucketsForRows(getCompleted([row]), 'day');
      const tpBucket = tp.find(b => b.count === 1)!;

      // Multi-band path (transition CFD) — the sibling calendar-walk edit.
      const flowRow = {
        key: 'A', created,
        flow: { intervals: [
          { status: 'Backlog', start: +created, end: +resolved },
          { status: 'Done', start: +resolved, end: +resolved },
        ] },
      } as unknown as NormalizedIssue;
      const bandIndexOf = (s: string) => (s === 'Done' ? 1 : 0);
      const bands = cfdBandReconstruct([flowRow], { from: null, to: null }, bandIndexOf, 2, 1)!;
      const bandDoneBucket = bands.find(b => b.levels[1] === 1)!;

      return {
        cfdDay: cfdDoneBucket.date.toLocaleDateString('en-CA'),
        tpDay: tpBucket.date.toLocaleDateString('en-CA'),
        bandDay: bandDoneBucket.date.toLocaleDateString('en-CA'),
      };
    });

    // All three attribute the completion to the SAME local day (2025-01-15).
    // Mutation: revert (UTC-day floor) → the CFD bucket dates are UTC midnights, so
    // cfdDay/bandDay read 2025-01-14 while throughput stays 2025-01-15 → these go red.
    expect(r.tpDay).toBe('2025-01-15');
    expect(r.cfdDay).toBe(r.tpDay);
    expect(r.bandDay).toBe(r.tpDay);
  });
});
