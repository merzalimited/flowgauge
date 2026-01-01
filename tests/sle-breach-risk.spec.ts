import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// ── AI Flow Coach — Layer-1 detector `sleBreachRisk` ───────
// An SLE is a percentile-based commitment read off your own history ("P% of items
// finish within Y days"). This detector reads CYCLE TIME (the shipped SLE
// contract) — on the SAME basis as the shipped SLE tile
// (13b-headline-figures.js), so the tile and this coach card cannot disagree
// on what the number means. It adds the TIME dimension the tile lacks: it trends
// the ATTAINMENT RATE — the share of items completing within the target Y —
// trailing-vs-baseline. A FALLING attainment is the breach signal (coaching move:
// "your promise is slipping").
//
// FREEZE INVARIANT (the load-bearing correctness point): Y is frozen from the BASELINE
// window and held fixed across both windows. A rolling Y makes attainment ≈ P by
// construction (a window's Pth percentile always has ~P% at-or-below it), so it could
// never register a breach. The fires-golden below is the mutation-proof of the freeze,
// on CYCLE TIME data.
//
// The pure 'share' statKind on computeKpiTrend is already covered by scripts/lib/kpi-tile-trends.test.mjs
// — this spec does NOT re-test the engine, only the NEW code:
// buildSleAttainmentBuckets + computeSleBreachRisk. All assertions are mutation-proven
// (a broken src line turns a NAMED assertion red — see the // MUTATION notes).
//
// The detector's other tests live in scripts/lib/sle-breach-risk.test.mjs, which also holds an
// identical copy of the two kept here: the attainment-collapse golden and the boundary-inclusive bucket test.

// ── Row/state harness ─────────────────────────────────────────────────────────
// `weeks` = arrays of CYCLE-TIME values; week wi → that many completed rows RESOLVED on
// week wi's Monday (2024-01-01 is a Monday), each with the given cycle time carried via
// row.flow.cycleDays (the transition-precedence field getCycleTime reads first — see
// fromFlowElseTis, 02i-duration-calculations.js — the lightest way to hand the engine a computable
// Cycle Time without hand-building [CHART] Time-in-Status totals). The detector rides the
// real completion grid (getCompletionDate + buildKpiTrendBuckets' extend-to-coverage axis),
// so two setup facts matter:
//   • state.rows pins datasetCoverageEnd to the LAST week's completion, so the grid
//     stops at the data (not "today") and the trend windows land on the designed weeks.
//   • the grid's last period is "partial" (its period runs past the coverage instant),
//     so a THROWAWAY trailing week is appended to absorb that drop — leaving exactly
//     wk0-3 (prior/baseline) + wk4-7 (current/trailing) after windowing.
// completionRule='resolution' makes a row with resolution:'Done' count as completed
// without needing status-category wiring. No timeInStatus is set on any row, so
// getCycleTimeSeries' noTodoCategorised guard never trips (hasAnyTis reads false) —
// cycle availability here is governed purely by computableCount, which row.flow.cycleDays
// always supplies.
async function setupRows(page: any, weeks: number[][], setup: any = {}) {
  return page.evaluate(({ weeks, setup }: any) => {
    state.throughputPeriod = 'week';
    state.completionRule = 'resolution';
    // @ts-expect-error — a deliberately null date window; the detector reads the rows set here directly
    state.dateRange = null;
    if (setup.sleConfidence != null) state.sleConfidence = setup.sleConfidence;
    if (setup.inputFormat) state.inputFormat = setup.inputFormat;
    const all = setup.noBuffer ? weeks.slice() : [...weeks, [7]]; // throwaway partial week
    const rows: any[] = [];
    all.forEach((cts: number[], wi: number) => {
      const resolved = new Date(2024, 0, 1 + wi * 7); // Monday-aligned
      cts.forEach((ct: number) => {
        const created = new Date(resolved.getTime() - ct * 86400000);
        rows.push({ created, resolved, resolution: 'Done', status: 'Done', type: 'Story', flow: { cycleDays: ct } });
      });
    });
    state.rows = rows;     // datasetCoverageEnd → last week (the buffer), so the grid stops at the data
    state.filtered = rows; // the completed cohort
    return rows.length;
  }, { weeks, setup });
}

// Run the detector over the rows just set up. windowDays 28 is four weeks: the buffer's Monday
// completion is the coverage cutoff, so 8 designed weeks leave 56 days, and wk0-3 / wk4-7 are the
// prior and current windows.
async function detect(page: any, weeks: number[][], opts: any = {}, setup: any = {}) {
  await setupRows(page, weeks, setup);
  return page.evaluate(({ opts }: any) => computeSleBreachRisk(state.filtered, { windowDays: 28, ...opts }), { opts });
}

// Convenience: 4 weeks, each `n` items all at constant cycle time `v`. Used to build a
// constant baseline (the freeze window) or a constant trailing window.
const constWeeks = (v: number, n = 10) => [Array(n).fill(v), Array(n).fill(v), Array(n).fill(v), Array(n).fill(v)];

test.describe('computeSleBreachRisk — the detector', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('attainment collapse FIRES (100% → 40%) — validate-math golden + freeze proof', async ({ page }) => {
    // Baseline: 4 wk × ten items, all cycleDays=5 → Yfrozen = ceil(P85([5,5,…])) = 5;
    //           baseline attainment = 40/40 = 100%.
    // Trailing: 4 wk × ten items, six at cycle 8 (>5) + four at cycle 4 (<=5) → 16/40 = 40%.
    const trailing = [8, 8, 8, 8, 8, 8, 4, 4, 4, 4];
    const r = await detect(page, [...constWeeks(5), trailing, trailing, trailing, trailing]);
    expect(r).not.toBeNull();
    expect(r.targetDays).toBe(5);                  // frozen from the baseline window's P85
    expect(r.priorAttainment).toBeCloseTo(100, 6); // all baseline cycle times == Yfrozen → within
    expect(r.currAttainment).toBeCloseTo(40, 6);   // 4 of 10 per week within Yfrozen=5
    expect(r.deltaPp).toBeCloseTo(-60, 6);
    expect(r.direction).toBe('down');
    expect(r.sentiment).toBe('regressing');        // goodWhenDown:false → falling attainment is bad
    expect(r.currN).toBe(40);
    expect(r.priorN).toBe(40);
    expect(r.fires).toBe(true);                    // regressing AND currAttainment(40) < targetPct(85) - breachTolPp(5) = 80
    expect(r.trend.statKind).toBe('share');
    // MUTATION (freeze): recomputing Y per window makes Ycurr = ceil(P85 of trailing) = 8,
    // so trailing attainment ≤8 = 100% and currAttainment is no longer 40 → fires:false.
    // MUTATION (boundary): flipping `v <= Yfrozen` to `<` drops the baseline's ==5 items →
    // priorAttainment falls off 100.
  });
});

// ── buildSleAttainmentBuckets — the attainment axis ───────────────────────────
test.describe('buildSleAttainmentBuckets — attainment axis', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('Yfrozen = ceil(P85 of the baseline window); num counts v <= Yfrozen (boundary inclusive)', async ({ page }) => {
    // Baseline all cycle 5 → Yfrozen 5. A trailing week of [5, 8] must count the ==5 item
    // (within) and exclude the 8 → num 1, den 2.
    await setupRows(page, [...constWeeks(5), [5, 8], [5, 8], [5, 8], [5, 8]]);
    const r = await page.evaluate(() => {
      const out = buildSleAttainmentBuckets(state.filtered, { windowDays: 28 });
      // The current-window buckets (the Mondays of wk4-7) each hold [5,8]; pick one to assert num/den.
      const cur = out.buckets.find((b: any) => b.den === 2);
      return { Yfrozen: out.Yfrozen, targetPct: out.targetPct, cur };
    });
    expect(r.Yfrozen).toBe(5);
    expect(r.targetPct).toBe(85);                 // default state.sleConfidence
    expect(r.cur).toEqual(expect.objectContaining({ num: 1, den: 2, n: 2 }));
    // MUTATION: `v < Yfrozen` (strict) drops the ==5 item → num 0.
  });
});
