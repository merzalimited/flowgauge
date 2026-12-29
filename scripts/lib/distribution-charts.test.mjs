import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';

// The pure rules behind the distribution charts: histogram bins, label rows, shortened stage names,
// shared percentile labels and the service level expectation's coach sentence.
// 12 and 07b register print and motion listeners as they load; neither plays a part here.
const {
  niceStep, computeAdaptiveHistogram, percentile, truncStageName, assignLabelRows, assignClearRows,
  groupCloseBands, pctileRangeText, coachSignalDetail,
} = loadPage(
  pageSource(['00-safe-html', '02d-percentiles', '02l-duration-display', '05a-chart-date-controls', '07b-coach',
    '12a-aging-results', '12-status-override-panel', '18c-time-charts', '20-helpers']),
  ['niceStep', 'computeAdaptiveHistogram', 'percentile', 'truncStageName', 'assignLabelRows', 'assignClearRows',
    'groupCloseBands', 'pctileRangeText', 'coachSignalDetail'],
  { window: { addEventListener() {}, matchMedia: () => ({ addEventListener() {} }) } },
).page;

// Results cross the vm boundary, so each is cloned into this realm before it is compared.

// ── Adaptive histogram bins (wiring: tests/histograms.spec.ts) ─────────────────
// Guards the adaptive Lead/Cycle histogram binning. Fixed 1-day bins to 30 + a "30+"
// overflow are fine when most items finish inside a month, but collapse a 40–180-day
// team's entire distribution into the single overflow bar (and every percentile marker
// reads "(in 30+)"). computeAdaptiveHistogram anchors the visible range to ~P98 (NOT
// the max — a lone outlier mustn't compress the bulk), picks a "nice" bin width
// (niceStep: 1/2/5/10/…), and overflows only the extreme tail. The legacy 0–30/1-day
// is just the case where P98 ≲ 30.
// existing behaviour
describe('Adaptive Lead/Cycle histogram binning', () => {
  test('niceStep rounds to 1/2/5/10 and clamps to >=1', () => {
    const r = [niceStep(4.67), niceStep(0.8), niceStep(6), niceStep(2), niceStep(0)];
    assert.deepStrictEqual(r, [5, 1, 10, 2, 1]);
  });

  test('wide-range data gets >1-day bins and keeps the bulk out of the overflow', () => {
    // Tight 40..99 bulk (199 items) + a single 180-day outlier. The whole point of
    // anchoring to ~P98 instead of the max is that this lone outlier must NOT stretch
    // the visible range out to 180 — it should land in the overflow while the bulk
    // gets a fitted range. The outlier is the 1/200 = 99.5th percentile item, so it
    // sits ABOVE P98 and is the thing the overflow exists to absorb.
    const wide = [];
    for (let i = 0; i < 199; i++) wide.push(40 + (i % 60));   // bulk 40..99
    wide.push(180);                                            // lone outlier
    const h = computeAdaptiveHistogram(wide);
    const sum = h.bins.reduce((a, b) => a + b, 0);
    // Independent P98: nearest-rank on a fresh sort. Deliberately NOT percentile()
    // (that's the function the range-anchoring relies on) so the upper-bound pin below
    // can't go vacuous if P98 is silently swapped for the max.
    const sortedAsc = [...wide].sort((a, b) => a - b);
    const p98Indep = sortedAsc[Math.ceil(0.98 * sortedAsc.length) - 1]; // = 98
    const bulkMax = Math.max(...wide.filter(v => v < 100));   // 99 — top of the bulk
    const outlier = 180;
    const r = {
      binSize: h.binSize, visibleMax: h.visibleMax, numVisibleBins: h.numVisibleBins,
      sum, total: wide.length, overflow: h.bins[h.numVisibleBins],
      p98: percentile(wide, 98), p98Indep, bulkMax, outlier,
      firstTwo: [h.labels[0], h.labels[1]],
      lastLabel: h.labels[h.labels.length - 1],
      labelCount: h.labels.length,
    };

    assert.ok(r.binSize > 1);                 // adaptive — NOT the fixed 1-day bin
    assert.ok(r.visibleMax >= r.p98);   // range covers the bulk (lower bound)
    // Upper bound — the assertion the impl comment warns about. The range must be TIGHT
    // to ~P98, not stretched to the 180-day outlier. p98Indep is computed independently
    // of percentile(), so swapping P98→max(values) inflates visibleMax to 180 and trips
    // BOTH of these (the ceil-to-binSize of an independent P98 is well below 180).
    assert.ok(r.visibleMax <= Math.ceil(r.p98Indep / r.binSize) * r.binSize);
    assert.ok(r.visibleMax < r.p98Indep + 30);   // hard ceiling, far below the 180 outlier
    assert.ok(r.visibleMax < r.outlier);          // never reaches the outlier
    // The lone outlier overflows; the bulk does not.
    assert.ok(r.outlier >= r.visibleMax);
    assert.ok(r.bulkMax < r.visibleMax);
    assert.strictEqual(r.sum, r.total);                          // every value binned exactly once
    assert.ok(r.overflow / r.total <= 0.05); // only the ~P98 tail overflows (old: ~all)
    assert.strictEqual(r.labelCount, r.numVisibleBins + 1);
    assert.deepStrictEqual(r.firstTwo, ['0', String(r.binSize)]); // lower-bound labels, stepped by binSize
    assert.strictEqual(r.lastLabel, `${r.visibleMax}+`);
  });

  test('small-range data falls back to ~1-day bins under ~30 (legacy behaviour)', () => {
    const small = [];
    for (let i = 0; i < 100; i++) small.push(1 + (i % 25)); // 1..25
    const h = computeAdaptiveHistogram(small);
    const r = { binSize: h.binSize, visibleMax: h.visibleMax };
    assert.strictEqual(r.binSize, 1);
    assert.ok(r.visibleMax <= 30);
  });

  test('values exactly at the overflow boundary route to the overflow SLOT, not the last visible bin', () => {
    // The overflow tail must land in the dedicated bins[numVisibleBins] slot, NOT the
    // adjacent last visible bar. The wide-range test above only bounds the overflow
    // fraction from ABOVE (<=5%) and checks sum===total — both survive an off-by-one
    // that misroutes the tail into bins[numVisibleBins-1] (the count merely moves one
    // bin; the sum is unchanged). So pin the slot index directly: inject values EXACTLY
    // at the computed visibleMax and assert they increment the overflow slot, not the
    // bar below it. (The >= vs > comparison itself is non-observable — visibleMax is
    // always an exact multiple of binSize, so a boundary value floors into the overflow
    // index either way — but the SLOT it lands in is the real, killable invariant.)
    const vals = [];
    for (let i = 0; i < 199; i++) vals.push(40 + (i % 60));  // tight 40..99 bulk
    vals.push(180);                                           // lone outlier
    const h0 = computeAdaptiveHistogram(vals);
    const vm = h0.visibleMax;
    const h = computeAdaptiveHistogram(vals.concat([vm, vm, vm])); // 3 values AT the boundary
    const r = {
      overflowDelta: h.bins[h.numVisibleBins] - h0.bins[h0.numVisibleBins],
      lastVisibleDelta: h.bins[h.numVisibleBins - 1] - h0.bins[h0.numVisibleBins - 1],
      floorOfVisibleMax: Math.floor(h.visibleMax / h.binSize),
      numVisibleBins: h.numVisibleBins,
      sum: h.bins.reduce((a, b) => a + b, 0),
      total: vals.length + 3,
    };
    assert.strictEqual(r.sum, r.total);                        // still binned exactly once
    assert.strictEqual(r.floorOfVisibleMax, r.numVisibleBins); // boundary value's floor == overflow index
    assert.strictEqual(r.overflowDelta, 3);                    // the 3 boundary values hit the overflow SLOT
    assert.strictEqual(r.lastVisibleDelta, 0);                 // ...and NOT the adjacent last visible bin
  });
});

// ── Aging stage names (wiring: tests/aging-chart.spec.ts) ────────────────────
// The truncStageName budget is 20 at ≤5 columns, so "Ready for Release" (17 chars) fits on the
// demo board's 4–5 column chart without clipping.
//
// Mutation-proof:
//   • revert budget 20→16  → truncStageName("Ready for Release", 5) clips to
//     "Ready for Relea…" → pure-function test fails.
// existing behaviour
describe('Aging chart x-axis label truncation', () => {
  test('truncStageName: budget is 20 at ≤5 cols; "Ready for Release" fits; longer names and higher col-counts still clip', () => {
    const r = {
      // The fix: 17 chars fits the new budget of 20 at 4 and 5 cols
      at5: truncStageName('Ready for Release', 5),
      at4: truncStageName('Ready for Release', 4),
      // ≤3 cols: budget 24 — still fits (unchanged)
      at3: truncStageName('Ready for Release', 3),
      // ≥6 cols: budget drops to 12 — clips (unchanged)
      at6: truncStageName('Ready for Release', 6),
      // Very long name at ≤5 cols: budget 20 still clips it
      at5long: truncStageName('A Very Long Stage Name Here', 5),
      // Exactly at budget (20 chars): fits — no ellipsis
      at5exact: truncStageName('A name of exactly 20', 5),
    };

    // Budget widened: "Ready for Release" (17 chars) now fits at ≤5 cols
    assert.strictEqual(r.at5, 'Ready for Release', 'at 5 cols: full name, no ellipsis');
    assert.strictEqual(r.at4, 'Ready for Release', 'at 4 cols: full name, no ellipsis');
    assert.strictEqual(r.at3, 'Ready for Release', 'at 3 cols: full name, no ellipsis');

    // Names that still clip
    assert.ok(r.at6.includes('…'), 'at 6 cols (budget 12): clips');
    assert.ok(r.at5long.includes('…'), 'at 5 cols: 26-char name clips (> budget 20)');

    // Exactly at budget → returned unchanged, no ellipsis
    assert.strictEqual(r.at5exact, 'A name of exactly 20', 'at budget boundary: no ellipsis');
    assert.strictEqual(r.at5exact.endsWith('…'), false);
  });
});

// ── Distribution tile label rows (wiring: tests/histograms.spec.ts) ─────────────
// existing behaviour
describe('Distribution tile — label de-overlap', () => {
  test('assignLabelRows stacks markers within minSep into distinct rows', () => {
    const r = structuredClone({
      spread: assignLabelRows([10, 40, 70], 17),    // far apart -> all share row 0
      pair:   assignLabelRows([50, 52], 17),         // within minSep -> bumped to 0,1
      triple: assignLabelRows([50, 52, 54], 17),     // three bunched -> 0,1,2
      mixed:  assignLabelRows([5, 50, 52, 54], 17),  // one far + a bunched trio
      edge:   assignLabelRows([10, 27], 17),         // exactly minSep apart -> NOT bumped (<, not <=)
    });
    // Decisive against the regression (no stacking → all zeros) and against an
    // off-by-one in the gap test.
    assert.deepStrictEqual(r.spread, [0, 0, 0]);
    assert.deepStrictEqual(r.pair, [0, 1]);
    assert.deepStrictEqual(r.triple, [0, 1, 2]);
    assert.deepStrictEqual(r.mixed, [0, 0, 1, 2]);
    assert.deepStrictEqual(r.edge, [0, 0]);
  });
});

// ── Close percentile lines (wiring: tests/scatter-clustering.spec.ts) ──────────
// existing behaviour
test('close percentile lines group by chained neighbour distance, name their range once, and take the lowest clear row', () => {
  const group = (xs) => groupCloseBands(xs, x => x);
  const r = structuredClone({
    chained: group([100, 104, 109.2, 113.4]),
    atGap: group([100, 106.5]),
    underGap: group([100, 106.4]),
    empty: group([]),
    ascending: group([100, 103, 120, 121]),
    descending: group([121, 120, 103, 100]),
    days: pctileRangeText('4.0d', '4.2d'),
    same: pctileRangeText('4.0d', '4.0d'),
    hours: pctileRangeText('<0.1h', '0.3h'),
    mixed: pctileRangeText('22.0h', '1.2d'),
    clearRows: assignClearRows([0, 50, 95, 130], (a, b) => Math.abs(a - b) < 90),
  });
  assert.deepStrictEqual(r.chained, [[100, 104, 109.2, 113.4]]);
  assert.deepStrictEqual(r.atGap, [[100], [106.5]]);
  assert.deepStrictEqual(r.underGap, [[100, 106.4]]);
  assert.deepStrictEqual(r.empty, []);
  assert.deepStrictEqual(r.ascending, [[100, 103], [120, 121]]);
  assert.deepStrictEqual(r.descending, [[121, 120], [103, 100]]);
  assert.strictEqual(r.days, '4.0–4.2d');
  assert.strictEqual(r.same, '4.0d');
  assert.strictEqual(r.hours, '<0.1–0.3h');
  assert.strictEqual(r.mixed, '22.0h–1.2d');
  // The label at 130 is within 90px of 95 in row 0 and of 50 in row 1, so it takes a third row.
  assert.deepStrictEqual(r.clearRows, [0, 1, 0, 2]);
});

// ── The breach-risk sentence (tile and wiring: tests/sle-cycle.spec.ts) ────────
// existing behaviour
test('the SLE breach-risk coach sentence reads "1 day" for a one-day target and "days" otherwise', () => {
  const detail = (targetDays) => coachSignalDetail('sleBreachRisk',
    { targetDays, priorAttainment: 88, currAttainment: 79, targetPct: 85, period: 'week' });
  assert.ok(detail(1).includes('Items finishing within 1 day fell'));
  assert.ok(detail(7).includes('Items finishing within 7 days fell'));
});
