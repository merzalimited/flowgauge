import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Guards bucketByPeriod — the FRONT-half companion to gapFilledPeriodAxis:
// group rows by dateAccessor(row) into a period bucket, gap-fill onto the shared
// keep-recent axis, and fold each bucket via reducer(date, bucketRows). Its two
// converted callers (arrivalBuckets, buildFailureDemandBuckets) are unchanged in
// shape/values — this spec pins the shared primitive directly so a regression in
// the sort, gap-fill, reducer application, or .dropped forwarding shows up here
// independent of either caller's own specs. The falsy-accessor and .dropped case moved to
// scripts/lib/throughput-pool.test.mjs, which also holds a copy of the test below.

test.describe('bucketByPeriod', () => {
  test('sorts unsorted input, gap-fills an interior gap, and applies the reducer', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const counts = await page.evaluate(() => {
      // 4 rows at day 0, 5, 2, 5 (UNSORTED, interior gap at days 1, 3, 4) — the
      // count reducer folds each bucket to its row count. Hand-computed expectation:
      // day0=1, day1=0 (gap), day2=1, day3=0, day4=0, day5=2 (two rows share the day).
      const base = new Date(2021, 0, 1); // local midnight
      const at = (n: number) => { const d = new Date(base); d.setDate(d.getDate() + n); return d; };
      const rows = [
        { created: at(0) },
        { created: at(5) },
        { created: at(2) },
        { created: at(5) },
      ];
      const res = bucketByPeriod(rows, (r: any) => r.created, 'day',
        (date: Date, rs: any[]) => ({ date, count: rs.length }));
      return res.map((b: any) => b.count);
    });

    expect(counts).toEqual([1, 0, 1, 0, 0, 2]);
  });
});
