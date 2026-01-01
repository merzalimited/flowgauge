import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// ── AI Flow Coach — Layer-1 detector `sleBreachRisk` ───────
// Counterpart of tests/sle-breach-risk.spec.ts; the two tests that stay in the browser there
// (computeSleBreachRisk's attainment-collapse golden and buildSleAttainmentBuckets' boundary test)
// are also copied here.
//
// An SLE is a percentile-based commitment read off your own history ("P% of items
// finish within Y days"). This detector reads CYCLE TIME (SLE-cycle change, the shipped SLE
// contract) — the SAME basis as the shipped SLE tile (13b-headline-figures.js), so the tile and
// this coach card can no longer disagree on what the number means. It adds the TIME dimension
// the tile lacks: it trends the ATTAINMENT RATE — the share of items completing within the
// target Y — trailing-vs-baseline. A FALLING attainment is the breach signal (coaching move:
// "your promise is slipping").
//
// FREEZE INVARIANT (the load-bearing correctness point): Y is frozen from the BASELINE
// window and held fixed across both windows. A rolling Y makes attainment ≈ P by
// construction (a window's Pth percentile always has ~P% at-or-below it), so it could
// never register a breach. The fires-golden below is the mutation-proof of the freeze,
// on CYCLE TIME data.
//
// The pure 'share' statKind on computeKpiTrend is already covered by scripts/lib/kpi-tile-trends.test.mjs
// — this file does NOT re-test the engine, only
// buildSleAttainmentBuckets + computeSleBreachRisk. All assertions are mutation-proven
// (a broken src line turns a NAMED assertion red — see the // MUTATION notes).

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02d-percentiles.js', 'script/02e-completion-reopen.js',
  'script/02f-date-calculations.js', 'script/02g-workflow-classification.js',
  'script/02h-normalized-issues.js', 'script/02i-duration-calculations.js', 'script/02l-duration-display.js',
  'script/04-csv-parsing.js', 'script/04b-work-item-types.js', 'script/05-filtering.js', 'script/05b-throughput-pool.js',
  'script/06-metrics.js', 'script/06a-metric-results.js', 'script/07-breakdown.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const context = vm.createContext({ state: {} });
vm.runInContext(sources, context);
const { computeSleBreachRisk, buildSleAttainmentBuckets } = vm.runInContext(
  '({ computeSleBreachRisk, buildSleAttainmentBuckets })', context);

// A fresh page per browser test meant a fresh `state`; each test below starts from the one default field the
// cycle resolvers read before the test sets anything (the page's default is an empty map).
const freshState = () => { context.state = { statusCategoriesById: {} }; return context.state; };
const plain = value => structuredClone(value);

function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} should be close to ${expected}`);
}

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
// The windows are days: the buffer's completion at the Monday 00:00 after the last designed week
// is the coverage cutoff, so the daily grid's day holding it is the dropped partial and 8 designed
// weeks leave 56 days. Every call passes windowDays 28, so prior [1 Jan, 29 Jan) holds exactly
// wk0-3 and current [29 Jan, 26 Feb) exactly wk4-7.
// completionRule='resolution' makes a row with resolution:'Done' count as completed
// without needing status-category wiring. No timeInStatus is set on any row, so
// getCycleTimeSeries' noTodoCategorised guard never trips (hasAnyTis reads false) —
// cycle availability here is governed purely by computableCount, which row.flow.cycleDays
// always supplies.
function setupRows(weeks, setup = {}) {
  const state = context.state;
  state.throughputPeriod = 'week';
  state.completionRule = 'resolution';
  state.dateRange = null;
  if (setup.sleConfidence != null) state.sleConfidence = setup.sleConfidence;
  if (setup.inputFormat) state.inputFormat = setup.inputFormat;
  const all = setup.noBuffer ? weeks.slice() : [...weeks, [7]]; // throwaway partial week
  const rows = [];
  all.forEach((cts, wi) => {
    const resolved = new Date(2024, 0, 1 + wi * 7); // Monday-aligned
    cts.forEach(ct => {
      const created = new Date(resolved.getTime() - ct * 86400000);
      rows.push({ created, resolved, resolution: 'Done', status: 'Done', type: 'Story', flow: { cycleDays: ct } });
    });
  });
  state.rows = rows;     // datasetCoverageEnd → last week (the buffer), so the grid stops at the data
  state.filtered = rows; // the completed cohort
  return rows.length;
}

// Run the detector over the rows just set up.
function detect(weeks, opts = {}, setup = {}) {
  setupRows(weeks, setup);
  return plain(computeSleBreachRisk(context.state.filtered, { windowDays: 28, ...opts }));
}

// Convenience: 4 weeks, each `n` items all at constant cycle time `v`. Used to build a
// constant baseline (the freeze window) or a constant trailing window.
const constWeeks = (v, n = 10) => [Array(n).fill(v), Array(n).fill(v), Array(n).fill(v), Array(n).fill(v)];

describe('computeSleBreachRisk — the detector', () => {
  beforeEach(freshState);

  test('attainment collapse FIRES (100% → 40%) — validate-math golden + freeze proof', () => {
    // Baseline: 4 wk × ten items, all cycleDays=5 → Yfrozen = ceil(P85([5,5,…])) = 5;
    //           baseline attainment = 40/40 = 100%.
    // Trailing: 4 wk × ten items, six at cycle 8 (>5) + four at cycle 4 (<=5) → 16/40 = 40%.
    const trailing = [8, 8, 8, 8, 8, 8, 4, 4, 4, 4];
    const r = detect([...constWeeks(5), trailing, trailing, trailing, trailing]);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.targetDays, 5);                  // frozen from the baseline window's P85
    closeTo(r.priorAttainment, 100, 6); // all baseline cycle times == Yfrozen → within
    closeTo(r.currAttainment, 40, 6);   // 4 of 10 per week within Yfrozen=5
    closeTo(r.deltaPp, -60, 6);
    assert.strictEqual(r.direction, 'down');
    assert.strictEqual(r.sentiment, 'regressing');        // goodWhenDown:false → falling attainment is bad
    assert.strictEqual(r.currN, 40);
    assert.strictEqual(r.priorN, 40);
    assert.strictEqual(r.fires, true);                    // regressing AND currAttainment(40) < targetPct(85) - breachTolPp(5) = 80
    assert.strictEqual(r.trend.statKind, 'share');
    // MUTATION (freeze): recomputing Y per window makes Ycurr = ceil(P85 of trailing) = 8,
    // so trailing attainment ≤8 = 100% and currAttainment is no longer 40 → fires:false.
    // MUTATION (boundary): flipping `v <= Yfrozen` to `<` drops the baseline's ==5 items →
    // priorAttainment falls off 100.
  });

  test('equal baseline/trailing distributions do NOT fire (frozen self-reference anchor)', () => {
    // Same distribution both windows → attainment identical → flat, no breach. This is the
    // anchor the freeze invariant guarantees: a frozen Y over unchanged data never invents a breach.
    const r = detect([...constWeeks(5), ...constWeeks(5)]);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.targetDays, 5);
    closeTo(r.currAttainment, 100, 6);
    closeTo(r.priorAttainment, 100, 6);
    assert.strictEqual(r.direction, 'flat');              // |Δ| 0 < flatTolPp
    assert.strictEqual(r.sentiment, 'flat');
    assert.strictEqual(r.fires, false);
    // MUTATION: a flatTol bug or spurious direction would flip fires on identical data.
  });

  test('rising attainment reads as improving, never fires (90% → 100%)', () => {
    // Baseline weeks = nine items at cycle 5 + one at cycle 20 → Yfrozen = ceil(P85) = 5,
    // baseline attainment = 36/40 = 90%. Trailing all cycle 3 → 100%. Up, improving, quiet.
    const base = [5, 5, 5, 5, 5, 5, 5, 5, 5, 20];
    const r = detect([base, base, base, base, ...constWeeks(3)]);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.targetDays, 5);
    closeTo(r.priorAttainment, 90, 6);
    closeTo(r.currAttainment, 100, 6);
    assert.strictEqual(r.direction, 'up');
    assert.strictEqual(r.sentiment, 'improving');         // goodWhenDown:false → rising attainment is good
    assert.strictEqual(r.fires, false);
    // MUTATION: dropping goodWhenDown:false paints a rising attainment as regressing → fires.
  });

  test('a real but small dip within breachTolPp does NOT fire (100% → 95%)', () => {
    // Trailing: 4 wk × twenty items, nineteen at cycle 4 (<=5) + one at cycle 8 → 95%.
    // Regressing (−5pp, beyond flatTolPp) BUT currAttainment 95 ≥ targetPct(85) − breachTolPp(5) = 80.
    const dip = [...Array(19).fill(4), 8];
    const r = detect([...constWeeks(5), dip, dip, dip, dip]);
    assert.notStrictEqual(r, null);
    closeTo(r.currAttainment, 95, 6);
    assert.strictEqual(r.direction, 'down');
    assert.strictEqual(r.sentiment, 'regressing');        // it IS regressing…
    assert.strictEqual(r.fires, false);                   // …but 95 ≥ 80, so not a breach
    // MUTATION: dropping the `currStat < targetPct - breachTolPp` gate makes this fire on a 5pp wobble.
  });

  test('an explicit promise (opts) overrides the data-derived target and can fire', () => {
    // Same data as the equal/flat case (would NOT fire on the derived Y=5), but the user
    // promises "85% within 3 days". All items are cycle 5 > 3 → attainment 0% → fires.
    const r = detect([...constWeeks(5), ...constWeeks(5)], { targetDays: 3, targetPct: 85 });
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.targetDays, 3);                  // the supplied promise, not ceil(P85)=5
    closeTo(r.currAttainment, 0, 6);    // no cycle-5 item is within 3 days
    closeTo(r.priorAttainment, 0, 6);
    assert.strictEqual(r.direction, 'flat');              // 0 vs 0 — flat, so it must NOT fire on a flat line…
    assert.strictEqual(r.fires, false);
    // (Flat-at-zero is a chronic miss, not a regression — the trend correctly stays quiet;
    //  the point proven here is that opts.targetDays is honoured over the derived Y.)
    // MUTATION: ignoring opts.targetDays falls back to Yfrozen=5 → attainment 100, targetDays 5.
  });

  test('sleConfidence drives the derived target percentile', () => {
    // Baseline weeks = [1..10] cycle times. At P50 the target ≈ 5–6; at P95 it ≈ 10. A higher
    // confidence yields a LARGER (more lenient) target Y, so attainment can only rise.
    const ramp = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const lowConf = detect([ramp, ramp, ramp, ramp, ...constWeeks(6)], {}, { sleConfidence: 50 });
    const highConf = detect([ramp, ramp, ramp, ramp, ...constWeeks(6)], {}, { sleConfidence: 95 });
    assert.ok(lowConf.targetDays < highConf.targetDays);
    assert.ok(highConf.targetDays >= 9); // P95 of 1..10 lands at the top
    // MUTATION: hardcoding the percentile (ignoring state.sleConfidence) collapses the two targets.
  });

  test('too little history → null (3+3 weeks < 2×window)', () => {
    // Buffer at Mon 12 Feb 00:00 is the cutoff; dropping that partial day leaves 1 Jan to Sun 11 Feb
    // = 31 + 11 = 42 days < 2 × 28 = 56.
    const r = detect([[5, 5], [5, 5], [5, 5], [8, 8], [8, 8], [8, 8]]); // 6 designed + buffer
    assert.strictEqual(r, null);
    // MUTATION: lowering the 2×window bucket floor lets 42 days through → not null.
  });

  test('too few completions per window → null (4+4 weeks × 1 item = 4 pooled/side < minPoolN)', () => {
    const r = detect([[5], [5], [5], [5], [8], [8], [8], [8]]);
    assert.strictEqual(r, null);
    // MUTATION: removing the minPoolN gate surfaces a verdict from 4 completions/side.
  });

  test('universal: fires on a status-transition-shaped cycle basis (reads only cycle time + completion)', () => {
    // The detector reads ONLY getCycleTimeSeries (row.flow.cycleDays) + getCompletionDate
    // (resolved) — confirm it still fires when inputFormat is explicitly 'transitions' (the
    // real-world shape row.flow rows come from), so it computes on the transition import path.
    const trailing = [8, 8, 8, 8, 8, 8, 4, 4, 4, 4];
    const r = detect(
      [...constWeeks(5), trailing, trailing, trailing, trailing],
      {}, { inputFormat: 'transitions' });
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.fires, true);
    // MUTATION: sourcing attainment from a different field would miss these flow-carrying rows → no fire.
  });

  // ── Cycle-availability gate (STRICT — mirrors the shipped SLE tile, no Lead fallback) ──
  test('no Cycle Time available (no TiS, no row.flow) → detector returns null, never a Lead-based number', () => {
    // Same attainment-collapse shape as the fires-golden above, but plain snapshot rows with
    // a leadTime and NO timeInStatus / row.flow — Cycle Time is not computable at all
    // (computableCount 0), so cycleUnavailableReason flags 'below-coverage' and the detector
    // must return null rather than silently falling back to a lead-time-derived breach.
    const trailing = [8, 8, 8, 8, 8, 8, 4, 4, 4, 4];
    const weeks = [...constWeeks(5), trailing, trailing, trailing, trailing];
    const state = context.state;
    state.throughputPeriod = 'week';
    state.completionRule = 'resolution';
    state.dateRange = null;
    const all = [...weeks, [7]];
    const rows = [];
    all.forEach((lts, wi) => {
      const resolved = new Date(2024, 0, 1 + wi * 7);
      lts.forEach(lt => {
        const created = new Date(resolved.getTime() - lt * 86400000);
        // leadTime only — no timeInStatus, no row.flow: Cycle Time is NOT computable.
        rows.push({ created, resolved, leadTime: lt, resolution: 'Done', status: 'Done', type: 'Story' });
      });
    });
    state.rows = rows;
    state.filtered = rows;
    const r = plain(computeSleBreachRisk(context.state.filtered, { windowDays: 28 }));
    assert.strictEqual(r, null);
    // MUTATION: falling back to getLeadTimeSeries when Cycle is unavailable would compute the
    // SAME golden as the lead-time fires-test above and return a non-null, firing result here.
  });

  test('buildSleAttainmentBuckets: Yfrozen is null (not a Lead-derived value) when Cycle is unavailable', () => {
    const state = context.state;
    state.throughputPeriod = 'week';
    state.completionRule = 'resolution';
    state.dateRange = null;
    const rows = [];
    for (let wi = 0; wi < 9; wi++) {
      const resolved = new Date(2024, 0, 1 + wi * 7);
      for (let i = 0; i < 10; i++) {
        const created = new Date(resolved.getTime() - 5 * 86400000);
        rows.push({ created, resolved, leadTime: 5, resolution: 'Done', status: 'Done', type: 'Story' });
      }
    }
    state.rows = rows;
    state.filtered = rows;
    const r = plain(buildSleAttainmentBuckets(context.state.filtered, { windowDays: 28 }));
    assert.strictEqual(r.Yfrozen, null);
    assert.deepStrictEqual(r.buckets, []);
    // MUTATION: computing Yfrozen off getLeadTimeSeries when Cycle is unavailable would
    // return a non-null Yfrozen (ceil(P85([5,5,…]))=5) here instead of null.
  });
});

// ── buildSleAttainmentBuckets — the attainment axis ───────────────────────────
describe('buildSleAttainmentBuckets — attainment axis', () => {
  beforeEach(freshState);

  test('Yfrozen = ceil(P85 of the baseline window); num counts v <= Yfrozen (boundary inclusive)', () => {
    // Baseline all cycle 5 → Yfrozen 5. A trailing week of [5, 8] must count the ==5 item
    // (within) and exclude the 8 → num 1, den 2.
    setupRows([...constWeeks(5), [5, 8], [5, 8], [5, 8], [5, 8]]);
    const r = (() => {
      const out = plain(buildSleAttainmentBuckets(context.state.filtered, { windowDays: 28 }));
      // The current-window buckets (the Mondays of wk4-7) each hold [5,8]; pick one to assert num/den.
      const cur = out.buckets.find(b => b.den === 2);
      return { Yfrozen: out.Yfrozen, targetPct: out.targetPct, cur };
    })();
    assert.strictEqual(r.Yfrozen, 5);
    assert.strictEqual(r.targetPct, 85);                 // default state.sleConfidence
    assert.deepStrictEqual({ num: r.cur.num, den: r.cur.den, n: r.cur.n }, { num: 1, den: 2, n: 2 });
    // MUTATION: `v < Yfrozen` (strict) drops the ==5 item → num 0.
  });

  test('opts.targetDays overrides the derived Y; every within-target bucket counts in full', () => {
    setupRows([...constWeeks(5), [4, 4, 4], [4, 4, 4], [4, 4, 4], [4, 4, 4]]);
    const r = plain(buildSleAttainmentBuckets(context.state.filtered, { windowDays: 28, targetDays: 99 }));
    assert.strictEqual(r.Yfrozen, 99);                   // the supplied target, not ceil(P85)
    // every cycle time (5 and 4) <= 99 → num == den in every non-empty bucket
    const nonEmpty = r.buckets.filter(b => b.den > 0);
    assert.ok(nonEmpty.length > 0);
    assert.strictEqual(nonEmpty.every(b => b.num === b.den), true);
    // MUTATION: ignoring opts.targetDays derives Yfrozen=5 and the cycle-5 baseline weeks stay full but the assertion on Y fails.
  });

  test('invalid cycle times (negative / null) are excluded from den', () => {
    // getCycleTimeSeries filters value<0/null before bucketing (getCycleTime returns null for
    // a clock-skew or unresolvable row), so a bad row never lands in den. A week of
    // [4, null, 4] (one uncomputable) must read den 2, not 3.
    const state = context.state;
    state.throughputPeriod = 'week';
    state.completionRule = 'resolution';
    state.dateRange = null;
    const rows = [];
    const weeks = [[5, 5], [5, 5], [5, 5], [5, 5], [4, null, 4], [4, null, 4], [4, null, 4], [4, null, 4], [7]];
    weeks.forEach((cts, wi) => {
      const resolved = new Date(2024, 0, 1 + wi * 7);
      cts.forEach(ct => {
        const created = new Date(resolved.getTime() - (ct ?? 4) * 86400000);
        rows.push({ created, resolved, resolution: 'Done', status: 'Done', type: 'Story', flow: { cycleDays: ct } });
      });
    });
    state.rows = rows; state.filtered = rows;
    const r = plain(buildSleAttainmentBuckets(context.state.filtered, { windowDays: 28 }));
    const cur = r.buckets.find(b => b.date && b.den === 2 && b.num === 2);
    assert.ok(cur); // the [4,null,4] weeks read den 2 (the null dropped upstream), both within Y
    // MUTATION: if invalid cycles reached den, these weeks would read den 3.
  });

  test('no baseline window to freeze from → Yfrozen null (detector then returns null)', () => {
    // 3 weeks + buffer at Mon 22 Jan 00:00: dropping that partial day leaves 1 Jan to Sun 21 Jan = 21 days,
    // < 2 × 28 = 56.
    setupRows([[5, 5], [5, 5], [5, 5]]);
    const r = (() => {
      const out = buildSleAttainmentBuckets(context.state.filtered, { windowDays: 28 });
      return plain({ Yfrozen: out.Yfrozen, detector: computeSleBreachRisk(context.state.filtered, { windowDays: 28 }) });
    })();
    assert.strictEqual(r.Yfrozen, null);
    assert.strictEqual(r.detector, null);
    // MUTATION: computing Y from a too-short baseline (no length guard) yields a non-null Y.
  });
});

// ── N-day comparison windows (Fixture B) ─────────────────────────────
// Fixture B: 40 items resolved Thu 8 Jan 2026 with Cycle Time 100 days and two items per weekday Mon 12 Jan to
// Fri 6 Mar with Cycle Time 5 days, each resolved at 12:00 local. Every row was last updated at the coverage
// cutoff, Sat 7 Mar 00:00, which the detector reads from state.rows.
function fixtureBRows() {
  const updated = new Date(2026, 2, 7);
  const row = (resolved, ct) => ({
    created: new Date(resolved.getTime() - ct * 86400000), resolved, updated,
    resolution: 'Done', status: 'Done', type: 'Story', flow: { cycleDays: ct },
  });
  const rows = Array.from({ length: 40 }, () => row(new Date(2026, 0, 8, 12), 100));
  for (let day = new Date(2026, 0, 12, 12); day <= new Date(2026, 2, 6, 12); day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 12)) {
    if (day.getDay() !== 0 && day.getDay() !== 6) rows.push(row(day, 5), row(day, 5));
  }
  Object.assign(context.state, { throughputPeriod: 'week', completionRule: 'resolution', dateRange: null, rows, filtered: rows });
  return rows;
}

describe('computeSleBreachRisk — N-day windows', () => {
  beforeEach(freshState);

  test('SLE target freezes over the prior 14 days', () => {
    const rows = fixtureBRows();
    assert.equal(rows.length, 120);
    const summary = r => r && {
      targetDays: r.targetDays, priorAttainment: r.priorAttainment, currAttainment: r.currAttainment,
      direction: r.direction, currN: r.currN, priorN: r.priorN, fires: r.fires, window: r.trend.window,
    };
    const standalone = plain(summary(computeSleBreachRisk(rows, { windowDays: 14 })));
    // The cached path: the refresh's daily extend-to-coverage grid for this same cohort.
    const throughputBuckets = vm.runInContext('throughputBuckets', context);
    context.state._kpiExtendGrid = {
      ref: rows, grid: throughputBuckets(rows, { extendToCoverage: true, cutoffMs: new Date(2026, 2, 7).getTime(), period: 'day' }),
    };
    const cached = plain(summary(computeSleBreachRisk(rows, { windowDays: 14 })));

    // Prior [7 Feb, 21 Feb) holds 20 five-day items: Yfrozen = ceil(P85 of twenty 5s) = 5; the 8 Jan hundred-day
    // items fall before it. Recent [21 Feb, 7 Mar) holds 20 five-day items. All within 5: 100% vs 100%, flat.
    const expected = {
      targetDays: 5, priorAttainment: 100, currAttainment: 100, direction: 'flat', currN: 20, priorN: 20, fires: false, window: 14,
    };
    assert.deepStrictEqual(standalone, expected);
    assert.deepStrictEqual(cached, expected);
  });
});
