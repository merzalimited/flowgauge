import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// ── AI Flow Coach — Layer-1 detector `failureDemandSpike` ──
// Failure demand (Seddon) proxied as bug/defect/incident INTAKE share: of all items
// CREATED in a period, what fraction are failure-demand types. A RISING share
// trailing-vs-baseline fires the card. Pure deterministic detector — no LLM, no UI yet.
// House definition (no public canon rate/band); universal across import paths (reads
// only row.type + r.created). All assertions are mutation-proven (a broken src line
// turns a NAMED assertion red — see the // MUTATION notes).
//
// Layer A, computeKpiTrend statKind 'share' (pure engine, synthetic {num,den,n} buckets), moved
// to scripts/lib/kpi-tile-trends.test.mjs. What stays:
//   B. computeFailureDemand (the detector, over crafted rows)
//
// B's other tests and buildFailureDemandBuckets' gap-fill test moved to scripts/lib/failure-demand.test.mjs,
// which also holds an identical copy of the two kept here: the rising-share golden and the
// partial-period test.

// ── Layer B: computeFailureDemand detector over crafted rows ──────────────────
// Each "week" object {total, bugs} becomes `total` rows created on that week's Monday
// (2024-01-01 is a Monday), `bugs` of them typed 'Bug' (a failure-demand type), the rest
// 'Story'. Every row was last updated at the Monday 00:00 after the last fixture week, which the
// detector reads from state.rows as the coverage cutoff, so the daily intake axis runs Mon 1 Jan to
// the Sunday before that Monday with no trailing partial day. 8 weeks → 56 days, so a 28-day window
// holds exactly the old 4 weeks: prior [1 Jan, 29 Jan) = weeks 0-3, current [29 Jan, 26 Feb) = weeks 4-7.
async function detect(page: any, weeks: any[]) {
  return page.evaluate((weeks: any[]) => {
    state.throughputPeriod = 'week';
    const updated = new Date(2024, 0, 1 + weeks.length * 7);
    const rows: any[] = [];
    weeks.forEach((w: any, wi: number) => {
      for (let i = 0; i < w.total; i++) {
        rows.push({ created: new Date(2024, 0, 1 + wi * 7), type: i < w.bugs ? 'Bug' : 'Story', updated });
      }
    });
    state.rows = rows;
    return computeFailureDemand(rows, { windowDays: 28 });
  }, weeks);
}

const W = (total: number, bugs: number) => ({ total, bugs });

test.describe('computeFailureDemand — the detector', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('rising bug-intake share fires (10% → 50%, +40pp) — validate-math golden', async ({ page }) => {
    // prior 28 days (weeks 0-3) 1/10 = 10%; current 28 days (weeks 4-7) 5/10 = 50%.
    const r = await detect(page, [W(10, 1), W(10, 1), W(10, 1), W(10, 1), W(10, 5), W(10, 5), W(10, 5), W(10, 5)]);
    expect(r).not.toBeNull();
    expect(r.currShare).toBeCloseTo(50, 6);
    expect(r.priorShare).toBeCloseTo(10, 6);
    expect(r.deltaPp).toBeCloseTo(40, 6);
    expect(r.direction).toBe('up');
    expect(r.sentiment).toBe('regressing');
    expect(r.currN).toBe(40);
    expect(r.priorN).toBe(40);
    expect(r.fires).toBe(true);                // regressing AND currShare ≥ minCurrShare(10)
    // The raw engine result is passed through for the coach panel/narrator to consume.
    expect(r.trend).toBeTruthy();
    expect(r.trend.statKind).toBe('share');
    // The 2N daily buckets of the compared span: 1 Jan to Sun 25 Feb = 31 + 25 = 56 days.
    expect(r.trend.sparkBuckets.length).toBe(56);
    // MUTATION: bucketing on the wrong date field, or mis-counting isBug, moves currShare off 50.
  });
});

// ── buildFailureDemandBuckets — intake bucketing (partial drop) ──
test.describe('buildFailureDemandBuckets — intake axis', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('flags a trailing INCOMPLETE intake period as partial (past data is not)', async ({ page }) => {
    const r = await page.evaluate(() => {
      state.throughputPeriod = 'week';
      const DAY = 86400000;
      const now = Date.now();
      // (a) latest created is TODAY → the trailing week is still running → partial.
      const recent: any[] = [];
      for (let w = 0; w < 10; w++) recent.push({ created: new Date(now - w * 7 * DAY), type: 'Story' });
      // (b) all of 2024 → every period fully elapsed → not partial.
      const past: any[] = [];
      for (let w = 0; w < 10; w++) past.push({ created: new Date(2024, 0, 1 + w * 7), type: 'Story' });
      return { recent: buildFailureDemandBuckets(recent).partial, past: buildFailureDemandBuckets(past).partial };
    });
    expect(r.recent).toBe(true);   // dropped before windowing so a half-week's low intake can't depress currShare
    expect(r.past).toBe(false);    // fully-elapsed periods are kept
    // MUTATION: dropping the `lastBucketIsPartial` call (partial always false) makes r.recent false.
  });
});
