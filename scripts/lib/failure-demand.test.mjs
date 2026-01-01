import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// ── AI Flow Coach — Layer-1 detector `failureDemandSpike` ──
// Counterpart of tests/failure-demand.spec.ts; the two tests that stay in the browser there
// (computeFailureDemand's rising-share golden and buildFailureDemandBuckets' partial-period test)
// are also copied here.
//
// Failure demand (Seddon) proxied as bug/defect/incident INTAKE share: of all items
// CREATED in a period, what fraction are failure-demand types. A RISING share
// trailing-vs-baseline fires the card. Pure deterministic detector — no LLM.
// House definition (no public canon rate/band); universal across import paths (reads
// only row.type + r.created). All assertions are mutation-proven (a broken src line
// turns a NAMED assertion red — see the // MUTATION notes).
//
// The pure 'share' statKind on computeKpiTrend is covered by scripts/lib/kpi-tile-trends.test.mjs;
// this file drives the detector over crafted rows:
//   computeFailureDemand (the detector, over crafted rows)
//   buildFailureDemandBuckets (the intake axis: partial drop + interior gap-fill)

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02d-percentiles.js', 'script/02e-completion-reopen.js',
  'script/02f-date-calculations.js', 'script/02g-workflow-classification.js',
  'script/02h-normalized-issues.js', 'script/02i-duration-calculations.js', 'script/02l-duration-display.js',
  'script/04-csv-parsing.js', 'script/04b-work-item-types.js', 'script/05-filtering.js', 'script/05b-throughput-pool.js',
  'script/06-metrics.js', 'script/06a-metric-results.js', 'script/07-breakdown.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const context = vm.createContext({ state: {} });
vm.runInContext(sources, context);
const { computeFailureDemand, buildFailureDemandBuckets } = vm.runInContext(
  '({ computeFailureDemand, buildFailureDemandBuckets })', context);

// A fresh page per browser test meant a fresh `state`; each test below starts from the default fields the
// coverage cutoff reads (the page's defaults are an empty map and list).
const freshState = () => { context.state = { statusCategoriesById: {}, rows: [] }; return context.state; };
const plain = value => structuredClone(value);

function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} should be close to ${expected}`);
}

// ── Layer B: computeFailureDemand detector over crafted rows ──────────────────
// Each "week" object {total, bugs} becomes `total` rows created on that week's Monday
// (2024-01-01 is a Monday), `bugs` of them typed 'Bug' (a failure-demand type), the rest
// 'Story'. Every row was last updated at the Monday 00:00 after the last fixture week, which the
// detector reads from state.rows as the coverage cutoff, so the daily intake axis runs Mon 1 Jan to
// the Sunday before that Monday with no trailing partial day. 8 weeks → 56 days, so a 28-day window
// holds exactly 4 weeks: prior [1 Jan, 29 Jan) = weeks 0-3, current [29 Jan, 26 Feb) = weeks 4-7.
function detect(weeks, extra = {}) {
  context.state.throughputPeriod = 'week';
  if (extra.inputFormat) context.state.inputFormat = extra.inputFormat;
  const updated = new Date(2024, 0, 1 + weeks.length * 7);
  const rows = [];
  weeks.forEach((w, wi) => {
    for (let i = 0; i < w.total; i++) {
      rows.push({ created: new Date(2024, 0, 1 + wi * 7), type: i < w.bugs ? 'Bug' : 'Story', updated });
    }
  });
  context.state.rows = rows;
  return plain(computeFailureDemand(rows, { windowDays: 28 }));
}

const W = (total, bugs) => ({ total, bugs });

describe('computeFailureDemand — the detector', () => {
  beforeEach(freshState);

  test('rising bug-intake share fires (10% → 50%, +40pp) — validate-math golden', () => {
    // prior 28 days (weeks 0-3) 1/10 = 10%; current 28 days (weeks 4-7) 5/10 = 50%.
    const r = detect([W(10, 1), W(10, 1), W(10, 1), W(10, 1), W(10, 5), W(10, 5), W(10, 5), W(10, 5)]);
    assert.notStrictEqual(r, null);
    closeTo(r.currShare, 50, 6);
    closeTo(r.priorShare, 10, 6);
    closeTo(r.deltaPp, 40, 6);
    assert.strictEqual(r.direction, 'up');
    assert.strictEqual(r.sentiment, 'regressing');
    assert.strictEqual(r.currN, 40);
    assert.strictEqual(r.priorN, 40);
    assert.strictEqual(r.fires, true);                // regressing AND currShare ≥ minCurrShare(10)
    // The raw engine result is passed through for the coach panel/narrator to consume.
    assert.ok(r.trend);
    assert.strictEqual(r.trend.statKind, 'share');
    // The 2N daily buckets of the compared span: 1 Jan to Sun 25 Feb = 31 + 25 = 56 days.
    assert.strictEqual(r.trend.sparkBuckets.length, 56);
    // MUTATION: bucketing on the wrong date field, or mis-counting isBug, moves currShare off 50.
  });

  test('constant share does not fire (20% flat both windows)', () => {
    const r = detect([W(10, 2), W(10, 2), W(10, 2), W(10, 2), W(10, 2), W(10, 2), W(10, 2), W(10, 2)]);
    assert.notStrictEqual(r, null);
    closeTo(r.currShare, 20, 6);
    assert.strictEqual(r.direction, 'flat');          // |Δ| 0 < flatTolPp
    assert.strictEqual(r.fires, false);
    // MUTATION: a non-zero flatTol bug, or a spurious 'up', would flip fires.
  });

  test('falling share reads as improving, never fires (50% → 10%)', () => {
    const r = detect([W(10, 5), W(10, 5), W(10, 5), W(10, 5), W(10, 1), W(10, 1), W(10, 1), W(10, 1)]);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.direction, 'down');
    assert.strictEqual(r.sentiment, 'improving');     // goodWhenDown:true → falling is good
    assert.strictEqual(r.fires, false);
    // MUTATION: dropping goodWhenDown:true paints a falling failure-demand share as regressing → fires.
  });

  test('fires at exactly the minCurrShare floor (rising 0% → 10%, inclusive boundary)', () => {
    // currShare lands exactly on minCurrShare(10): proves the gate is `>=`, not `>`.
    const r = detect([W(10, 0), W(10, 0), W(10, 0), W(10, 0), W(10, 1), W(10, 1), W(10, 1), W(10, 1)]);
    assert.notStrictEqual(r, null);
    closeTo(r.currShare, 10, 6);
    assert.strictEqual(r.sentiment, 'regressing');
    assert.strictEqual(r.fires, true);
    // MUTATION: a strict `currStat > minCurrShare` makes exactly-10% not fire.
  });

  test('rising but below the minCurrShare floor does NOT fire (0% → 5%)', () => {
    // 20 created/week, current 1 bug/week = 5% — a real rise (5pp > flatTolPp) but the
    // current share is below the non-trivial floor, so the spike card stays quiet.
    const r = detect([W(20, 0), W(20, 0), W(20, 0), W(20, 0), W(20, 1), W(20, 1), W(20, 1), W(20, 1)]);
    assert.notStrictEqual(r, null);
    closeTo(r.currShare, 5, 6);
    closeTo(r.deltaPp, 5, 6);
    assert.strictEqual(r.direction, 'up');
    assert.strictEqual(r.sentiment, 'regressing');    // it IS rising…
    assert.strictEqual(r.fires, false);               // …but 5% < minCurrShare(10) → not a spike
    // MUTATION: dropping `&& currStat >= minCurrShare` makes this fire on a trivial share.
  });

  test('too little history → null (7 weeks < 2×window)', () => {
    // Cutoff Mon 19 Feb 00:00: the daily axis runs 1 Jan to Sun 18 Feb = 31 + 18 = 49 days < 2 × 28 = 56.
    const r = detect([W(10, 1), W(10, 1), W(10, 1), W(10, 1), W(10, 5), W(10, 5), W(10, 5)]);
    assert.strictEqual(r, null);
    // MUTATION: lowering the 2×window floor lets 49 days through → not null.
  });

  test('too little intake → null (8 weeks × 1 created = 4 pooled/side < minPoolN)', () => {
    const r = detect([W(1, 0), W(1, 0), W(1, 0), W(1, 0), W(1, 1), W(1, 1), W(1, 1), W(1, 1)]);
    assert.strictEqual(r, null);
    // MUTATION: removing the minPoolN gate surfaces a verdict from 4 items/side.
  });

  test('universal: fires on snapshot-shaped rows carrying only type + created (no flow/TiS)', () => {
    // The detector reads ONLY row.type (isBug) + r.created — never row.flow / transitions /
    // timeInStatus. Drive the rising shape on plain rows that lack any timeline (a [CHART]/
    // no-TiS snapshot) and confirm it still fires, so it degrades to every import path.
    const r = detect(
      [W(10, 1), W(10, 1), W(10, 1), W(10, 1), W(10, 5), W(10, 5), W(10, 5), W(10, 5)],
      { inputFormat: 'snapshot' });
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.fires, true);
    // MUTATION: sourcing the numerator from a transition-only field (e.g. r.flow.reopenCount)
    // instead of isBug(type) would under-count these flow-less rows → fires:false.
  });
});

// ── buildFailureDemandBuckets — intake bucketing (partial drop + interior gap-fill) ──
describe('buildFailureDemandBuckets — intake axis', () => {
  beforeEach(freshState);

  test('flags a trailing INCOMPLETE intake period as partial (past data is not)', () => {
    context.state.throughputPeriod = 'week';
    const DAY = 86400000;
    const now = Date.now();
    // (a) latest created is TODAY → the trailing week is still running → partial.
    const recent = [];
    for (let w = 0; w < 10; w++) recent.push({ created: new Date(now - w * 7 * DAY), type: 'Story' });
    // (b) all of 2024 → every period fully elapsed → not partial.
    const past = [];
    for (let w = 0; w < 10; w++) past.push({ created: new Date(2024, 0, 1 + w * 7), type: 'Story' });
    const r = { recent: buildFailureDemandBuckets(recent).partial, past: buildFailureDemandBuckets(past).partial };
    assert.strictEqual(r.recent, true);   // dropped before windowing so a half-week's low intake can't depress currShare
    assert.strictEqual(r.past, false);    // fully-elapsed periods are kept
    // MUTATION: dropping the `lastBucketIsPartial` call (partial always false) makes r.recent false.
  });

  test('gap-fills an interior quiet week with a zero-intake bucket', () => {
    context.state.throughputPeriod = 'week';
    // weeks 0 and 2 have items; week 1 is skipped → gap-fill must insert a {den:0} bucket
    // (else the prior/current window boundaries shift and the share misaligns).
    const rows = [
      { created: new Date(2024, 0, 1), type: 'Bug' },    // wk0: 1/1
      { created: new Date(2024, 0, 15), type: 'Story' }, // wk2: 0/1
    ];
    const r = plain(buildFailureDemandBuckets(rows).buckets.map(b => ({ num: b.num, den: b.den, n: b.n })));
    assert.strictEqual(r.length, 3);                          // wk0, the manufactured gap, wk2
    assert.deepStrictEqual(r[0], { num: 1, den: 1, n: 1 });
    assert.deepStrictEqual(r[1], { num: 0, den: 0, n: 0 });    // interior zero — a real quiet week
    assert.deepStrictEqual(r[2], { num: 0, den: 1, n: 1 });
    // MUTATION: skipping gap-fill yields length 2 with the interior zero absent.
  });
});

// ── N-day comparison windows (Fixture D) ─────────────────────────────
// Fixture D: 40 bugs created Thu 8 Jan 2026 and two features created per weekday Mon 12 Jan to Fri 6 Mar, each at
// 12:00 local. Every row was last updated at the coverage cutoff, which the detector reads from state.rows.
function fixtureD(cutoff) {
  const rows = Array.from({ length: 40 }, () => ({ created: new Date(2026, 0, 8, 12), type: 'Bug', updated: cutoff }));
  for (let day = new Date(2026, 0, 12, 12); day <= new Date(2026, 2, 6, 12); day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 12)) {
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    rows.push({ created: day, type: 'Story', updated: cutoff }, { created: day, type: 'Story', updated: cutoff });
  }
  Object.assign(context.state, { throughputPeriod: 'week', dateRange: null, rows });
  return rows;
}

describe('computeFailureDemand — N-day windows', () => {
  beforeEach(freshState);

  test('failure-demand share ignores a partial first week', () => {
    const rows = fixtureD(new Date(2026, 2, 7));
    assert.equal(rows.length, 120);
    const r = plain(computeFailureDemand(rows, { windowDays: 14 }));

    // Recent [21 Feb, 7 Mar) and prior [7 Feb, 21 Feb) each hold 10 weekdays × 2 features = 20 created, no bugs:
    // 0% vs 0%, flat. The 8 Jan bugs fall before both windows.
    assert.notStrictEqual(r, null);
    assert.deepStrictEqual(
      { currShare: r.currShare, priorShare: r.priorShare, deltaPp: r.deltaPp, direction: r.direction,
        currN: r.currN, priorN: r.priorN, fires: r.fires, window: r.trend.window },
      { currShare: 0, priorShare: 0, deltaPp: 0, direction: 'flat', currN: 20, priorN: 20, fires: false, window: 14 });
  });

  test('failure-demand trend needs arrivals in the recent window', () => {
    const rows = fixtureD(new Date(2026, 3, 4));
    const r = plain(computeFailureDemand(rows, { windowDays: 14 }));

    // The intake axis runs to the cutoff Sat 4 Apr 00:00, so the recent window [21 Mar, 4 Apr) holds no arrivals:
    // 0 created < minPoolN 8, no comparison.
    assert.strictEqual(r, null);
  });
});
