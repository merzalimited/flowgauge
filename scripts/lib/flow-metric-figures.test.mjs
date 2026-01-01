import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// ── Flow Efficiency and Net Flow figures — skew cap, degenerate-input honesty, partial period ──
// Counterpart of tests/flow-efficiency-skew-cap.spec.ts, tests/metric-degenerate-honesty.spec.ts and
// tests/net-flow-partial-period.spec.ts; the rendered Flow Efficiency tile, the Flow Efficiency
// aggregate on the real fixture, the Net Flow tile and the draining-board copy stay in the browser specs.
//
// • Flow Efficiency = Active / Cycle, and Active is a SUBSET of Cycle, so FE > 100% is
//   impossible by the metric's own definition. The trend buckets (buildKpiTrendBuckets' 'ratio' path)
//   are the twin of flowEfficiencyAggregate and must exclude the same skewed row, never clamp it; an
//   Active Time no more than one minute above Cycle Time counts as the whole Cycle Time.
// • Degenerate-input honesty: when the data is
//   all-corrupt or too thin the metric returns null, never a fabricated number.
// • Net Flow (computeDemandCapability) counts a trailing PARTIAL week by its covered days. Coverage
//   is controlled by one row's `updated` timestamp, not by mocking Date.now().

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02d-percentiles.js', 'script/02e-completion-reopen.js',
  'script/02f-date-calculations.js', 'script/02g-workflow-classification.js',
  'script/02h-normalized-issues.js', 'script/02i-duration-calculations.js', 'script/02l-duration-display.js',
  'script/04-csv-parsing.js', 'script/04b-work-item-types.js', 'script/05-filtering.js', 'script/05b-throughput-pool.js',
  'script/06-metrics.js', 'script/06a-metric-results.js', 'script/07a-demand-capability.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const context = vm.createContext({ state: {} });
vm.runInContext(sources, context);
const {
  flowEfficiencyAggregate, buildKpiTrendBuckets, bucketDate, computeDemandCapability,
} = vm.runInContext(
  '({ flowEfficiencyAggregate, buildKpiTrendBuckets, bucketDate, computeDemandCapability })',
  context);

// A fresh page per browser test meant a fresh `state`; each test below starts from the page defaults the
// figures read (an empty status map and row list, the weekly period) before the test sets anything.
beforeEach(() => { context.state = { statusCategoriesById: {}, rows: [], throughputPeriod: 'week' }; });
const plain = value => structuredClone(value);

function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} should be close to ${expected}`);
}

// The headline FE % excludes active>cycle skew; the FE TREND/sparkline buckets must apply the SAME skip
// rule, or the tile shows a ≤100% headline next to a >100% sparkline — the single-source mismatch.
// buildKpiTrendBuckets' 'ratio' path is the twin of flowEfficiencyAggregate and must
// exclude the same skewed row.
describe('Flow Efficiency TREND buckets also exclude active>cycle skew', () => {
  test('a bucket containing a skewed row excludes it, so an FE sparkline bucket never exceeds 100%', () => {
    const D = new Date(2025, 5, 15); // all complete the same day → one populated bucket
    const series = [
      { row: { resolved: D }, active: 40, cycle: 5 }, // skewed (active>cycle) → must be excluded
      { row: { resolved: D }, active: 1, cycle: 2 },  // clean
      { row: { resolved: D }, active: 2, cycle: 3 },  // clean
    ];
    // The grid is normally built from state's throughput; pass one covering D directly
    // (via the app's own bucketDate) so the test drives buildKpiTrendBuckets in isolation.
    const bd = bucketDate(D, context.state.throughputPeriod);
    const { buckets } = buildKpiTrendBuckets(series, { statKind: 'ratio', grid: [{ date: bd, count: 3 }] });
    const bk = buckets.find(b => b.n > 0);
    const r = { n: bk.n, pct: (bk.activeMs / bk.cycleMs) * 100 };
    assert.strictEqual(r.n, 2);                    // only the two clean rows entered the bucket
    assert.ok(r.pct <= 100);
    // Independent hand-count: clean rows only → (1+2)/(2+3) = 3/5 = 60%. With the skew row
    // included (the bug) it would be (40+1+2)/(5+2+3) = 43/10 = 430%.
    closeTo(r.pct, 60, 1);
  });
});

// An Active Time no more than one minute above Cycle Time is export rounding, not skew: the item counts with its Active Time capped at its Cycle Time. Beyond one minute the rule above is unchanged.
describe('Flow Efficiency allowance for minute-rounded dates', () => {
  test('an Active Time up to one minute above Cycle Time counts as the whole Cycle Time in the aggregate and its trend bucket and one millisecond more is left out of both', () => {
    const DAY = 86400000;
    const D = new Date(2025, 5, 15);
    const rows = [
      { resolved: D, active: 1, cycle: 4 },                 // counted
      { resolved: D, active: 2, cycle: 4 },                 // counted
      { resolved: D, active: 5 + 60000 / DAY, cycle: 5 },   // exactly one minute over: counted as 5
      { resolved: D, active: 5 + 60001 / DAY, cycle: 5 },   // one millisecond more: left out
    ];
    const activeByRow = new Map(rows.map(x => [x, x.active]));
    const cycleByRow = new Map(rows.map(x => [x, x.cycle]));
    const agg = plain(flowEfficiencyAggregate({ completed: rows, activeByRow, cycleByRow, cycleAvailable: true }));
    const series = rows.map(x => ({ row: { resolved: x.resolved }, active: x.active, cycle: x.cycle }));
    const bd = bucketDate(D, context.state.throughputPeriod);
    const { buckets } = buildKpiTrendBuckets(series, { statKind: 'ratio', grid: [{ date: bd, count: 4 }] });
    const bk = buckets.find(b => b.n > 0);
    const r = { agg, bucketN: bk.n, bucketPct: (bk.activeMs / bk.cycleMs) * 100 };
    // Hand count: (1 + 2 + 5) / (4 + 4 + 5) = 8 / 13 = 61.5385%. Counting row C's raw Active Time gives 61.5438%.
    assert.strictEqual(r.agg.n, 3);
    assert.strictEqual(r.agg.skewExcludedCount, 1);
    assert.strictEqual(r.agg.computable, true);
    closeTo(r.agg.pct, 800 / 13, 4);
    assert.strictEqual(r.bucketN, 3);
    closeTo(r.bucketPct, 800 / 13, 4);
  });
});

// Degenerate-input honesty guards.
// The happy-path specs pin the values (66.7% FE, 4.0/week Net Flow); these pin the DEGRADE:
// when the data is all-corrupt or too thin, the metric must return null — never a fabricated
// number. Mutation-relevant: reverting the FE skew-exclusion makes all-skewed read 200% (not
// null); reverting the Net Flow partial-drop makes a lone partial period read ratio 0 (not null).
test('degenerate: ALL completed rows skewed (active>cycle) -> FE not-computable, no false number', () => {
  const rows = [{ k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }]; // 4 completed, all skewed
  const activeByRow = new Map(rows.map(x => [x, 10]));   // active 10d
  const cycleByRow = new Map(rows.map(x => [x, 5]));     // cycle 5d  -> active>cycle for every row
  const r = plain(flowEfficiencyAggregate({ completed: rows, activeByRow, cycleByRow, cycleAvailable: true }));
  assert.strictEqual(r.skewExcludedCount, 4); // all four excluded
  assert.strictEqual(r.n, 0);
  assert.strictEqual(r.computable, false);
  assert.strictEqual(r.pct, null);            // NOT 0, NOT NaN, NOT a fabricated number
});

test('degenerate: single partial period -> Net Flow returns null, no false rate', () => {
  const DAY = 86400000;
  const now = Date.now();
  const state = context.state;
  // One arrival THIS week only (a lone partial bucket): created 1 day ago.
  state.inputFormat = 'snapshot';
  state.throughputPeriod = 'week';
  state.rows = [{ created: new Date(now - 1 * DAY), resolved: null, status: 'In Progress', statusCategory: 'In Progress' }];
  state.filtered = state.filteredNoDate = state.rows;
  const dc = plain(computeDemandCapability());
  // The lone bucket is the current (partial) week -> dropped -> aligned empty -> null.
  assert.strictEqual(dc, null);
});

// Net Flow counts a trailing PARTIAL week by its covered days. Week buckets would either average it at full weight (a
// mid-week "now" shows 2 days of arrivals as if they were a whole week, understating the delivery rate and able to
// flip a healthy board to a false "arrivals outpacing delivery" read) or, once dropped, leave those days out of the
// figure altogether. The window is dcWindow × 7 days ending at the coverage cutoff, clamped at the first covered
// day (computeDemandCapability, src/script/07a-demand-capability.js).
//
// Coverage control mirrors monte-carlo-partial-bucket.test.mjs: rather than mocking
// Date.now(), give one row an `updated` timestamp that lands the dataset's evidence
// coverage (datasetCoverageEnd) mid-way through the would-be-current week, so
// throughputCoverageCutoffMs reads that week as genuinely partial — no real "now"
// or system-clock dependency, fully deterministic.
describe('Net Flow — trailing partial week counted by its covered days', () => {
  test('mutation check — a regression to week buckets reads 4.0/week at balance, or 3.0 against 3.5 with the partial week at full weight', () => {
    const state = context.state;
    state.completionRule = 'resolutionDone';
    state.throughputPeriod = 'week';
    state.breakdownBy = 'none';
    state.dcWindow = 4;
    state.dateRange = { from: null, to: null };

    const mkDone = (created, resolved) => ({
      type: 'Story', resolution: 'Done', created, resolved,
    });
    const mkOpen = (created) => ({
      type: 'Story', resolution: '', created, resolved: null,
    });

    const rows = [];
    const weekStarts = [
      new Date(2025, 0, 6), new Date(2025, 0, 13), new Date(2025, 0, 20),
    ];
    weekStarts.forEach(ws => {
      for (let i = 0; i < 4; i++) {
        const d = new Date(ws);
        d.setDate(d.getDate() + i);
        rows.push(mkDone(d, d));
      }
    });
    rows.push(mkOpen(new Date(2025, 0, 27)));
    const evidenceRow = mkOpen(new Date(2025, 0, 28));
    evidenceRow.updated = new Date(2025, 0, 29);
    rows.push(evidenceRow);

    state.rows = state.filtered = state.filteredNoDate = rows;

    const dc = plain(computeDemandCapability());

    // Hand count. The coverage cutoff is the evidence row's `updated`, Wed 29 Jan 2025 00:00; the first covered day is
    // the start of the earliest creation or delivery day, Mon 6 Jan. The covered days are 6 to 28 Jan inclusive: 23,
    // fewer than the 28 a 4-week window asks for, so the window clamps to 23 days. In it: 12 deliveries (4 on each of
    // the weeks of 6, 13 and 20 Jan) and 14 arrivals (those 12 plus the items created on 27 and 28 Jan). Per week:
    // 12 / 23 × 7 = 3.652 delivered, 14 / 23 × 7 = 4.261 arriving, ratio 12 / 14 = 0.857.
    closeTo(dc.throughputRate, (12 / 23) * 7, 9);
    closeTo(dc.arrivalRate, (14 / 23) * 7, 9);
    closeTo(dc.ratio, 12 / 14, 9);
    assert.equal(dc.window, 23);

    // The function must disagree with both week-bucket readings, which a regression to buckets would return:
    // the partial week dropped, (4 + 4 + 4) / 3 = 4.0 on both sides, ratio 1.0 (the 2 arrivals of the partial
    // week left out); and the partial week kept at full weight, 12 / 4 = 3.0 against 14 / 4 = 3.5, ratio 0.857.
    assert.ok(Math.abs(dc.throughputRate - 4.0) > 0.1 && Math.abs(dc.arrivalRate - 4.0) > 0.1, 'not the whole-weeks reading');
    assert.ok(Math.abs(dc.ratio - 1.0) > 0.1, 'not the whole-weeks ratio');
    assert.ok(Math.abs(dc.throughputRate - 3.0) > 0.1 && Math.abs(dc.arrivalRate - 3.5) > 0.1, 'not the partial-week-at-full-weight reading');
  });
});

// ── Demand vs capability counted per day ──
// The comparison window is dcWindow × periodDays whole days ending at the coverage cutoff (a week is 7 days), clamped
// at the first covered day, so a partial first week or a quiet tail never counts as a whole week. A rate is the
// count in the window divided by its days, times periodDays. Quiet trailing days count as zero on both sides.
//
// Fixture C (2026, Europe/London, no clock change before 29 Mar; Mondays are 26 Jan and 2, 9, 16, 23 Feb; every
// item is created at 12:00 local, and a delivered item is delivered at 12:00 the day it arrives):
//   • Wed 28, Thu 29 and Fri 30 Jan: 5 items arrive each day, 1 of them delivered (15 arrivals, 3 deliveries).
//   • Each weekday Mon 2 to Fri 27 Feb (20 days): 1 item arrives, and is delivered.
//   • Cutoff Sat 28 Feb 00:00; dcWindow 4, week mode → 28 days [Sat 31 Jan, Sat 28 Feb).
const fixtureCutoffMs = new Date(2026, 1, 28).getTime();

function fixtureCRows({ lastArrival = new Date(2026, 1, 27, 12), lastDelivery = new Date(2026, 1, 27, 12) } = {}) {
  const rows = [];
  for (let day = new Date(2026, 0, 28, 12); day <= new Date(2026, 1, 27, 12); day.setDate(day.getDate() + 1)) {
    if (day.getDay() === 0 || day.getDay() === 6 || day > lastArrival) continue;
    const arriving = day.getMonth() === 0 ? 5 : 1;
    for (let i = 0; i < arriving; i++) {
      const delivered = i === 0 && day <= lastDelivery;
      rows.push({
        type: 'Story', resolution: delivered ? 'Done' : '', created: new Date(day), resolved: delivered ? new Date(day) : null,
      });
    }
  }
  return rows;
}

// The count of the fixture itself, from the row dates alone, so a wrong fixture fails here and not as a wrong figure.
function countsBetween(rows, fromMs, endMs) {
  const inside = date => date != null && date.getTime() >= fromMs && date.getTime() < endMs;
  return {
    arrivals: rows.filter(row => inside(row.created)).length,
    deliveries: rows.filter(row => inside(row.resolved)).length,
  };
}

function demandCapabilityOn(rows, { cutoffMs = fixtureCutoffMs, dcWindow = 4, from = null, rowsBeforeDateFilter = rows } = {}) {
  const state = context.state;
  state.completionRule = 'resolutionDone';
  state.throughputPeriod = 'week';
  state.breakdownBy = 'none';
  state.dateRange = { from, to: null };
  state.rows = state.filtered = rows;
  state.filteredNoDate = rowsBeforeDateFilter;
  return plain(computeDemandCapability({ rows, cutoffMs, dcWindow }));
}

describe('Demand vs capability counted per day', () => {
  const windowStartMs = new Date(2026, 0, 31).getTime();

  test('demand vs capability ignores a partial first week', () => {
    const rows = fixtureCRows();
    // Window [31 Jan, 28 Feb): the 20 Feb weekdays (1 arrival and 1 delivery each) over 28 days. The 3 January
    // days before it do not count (their arrivals and deliveries sit before 31 Jan).
    assert.deepEqual(countsBetween(rows, windowStartMs, fixtureCutoffMs), { arrivals: 20, deliveries: 20 });
    const dc = demandCapabilityOn(rows);
    // 20 / 28 days × 7 = 5.0 per week on both sides, ratio 1.0. The week-bucket arithmetic read 7.5, 4.5 and 0.6.
    closeTo(dc.arrivalRate, 5, 9);
    closeTo(dc.throughputRate, 5, 9);
    closeTo(dc.ratio, 1, 9);
    assert.equal(dc.window, 28);
  });

  test('demand vs capability counts stalled deliveries as zero', () => {
    // Deliveries stop after Fri 13 Feb; arrivals carry on to Fri 27 Feb.
    const rows = fixtureCRows({ lastDelivery: new Date(2026, 1, 13, 12) });
    // Window [31 Jan, 28 Feb): 20 arrivals; deliveries on the 10 weekdays 2 to 13 Feb only.
    assert.deepEqual(countsBetween(rows, windowStartMs, fixtureCutoffMs), { arrivals: 20, deliveries: 10 });
    const dc = demandCapabilityOn(rows);
    // Arrivals 20 / 28 × 7 = 5.0 per week, deliveries 10 / 28 × 7 = 2.5 per week, ratio 0.5. The week-bucket
    // arithmetic read (3 + 5 + 5 + 0) / 4 = 3.25 against 7.5, ratio 0.433.
    closeTo(dc.arrivalRate, 5, 9);
    closeTo(dc.throughputRate, 2.5, 9);
    closeTo(dc.ratio, 0.5, 9);
  });

  test('demand vs capability counts a quiet tail on both sides', () => {
    // Arrivals and deliveries both stop after Fri 13 Feb.
    const rows = fixtureCRows({ lastArrival: new Date(2026, 1, 13, 12), lastDelivery: new Date(2026, 1, 13, 12) });
    // Window [31 Jan, 28 Feb): 10 arrivals and 10 deliveries on the weekdays 2 to 13 Feb, and nothing on the quiet
    // days 14 to 27 Feb, which count as zero.
    assert.deepEqual(countsBetween(rows, windowStartMs, fixtureCutoffMs), { arrivals: 10, deliveries: 10 });
    const dc = demandCapabilityOn(rows);
    // 10 / 28 × 7 = 2.5 per week each, ratio 1.0. The week-bucket arithmetic ended its tail at the week of 9 Feb
    // and read (15 + 5 + 5) / 3 arrivals against (3 + 5 + 5) / 3 deliveries.
    closeTo(dc.arrivalRate, 2.5, 9);
    closeTo(dc.throughputRate, 2.5, 9);
    closeTo(dc.ratio, 1, 9);
  });

  test('demand vs capability needs a week of covered days in week mode', () => {
    const delivered = day => ({
      type: 'Story', resolution: 'Done', created: new Date(2026, 1, day, 12), resolved: new Date(2026, 1, day, 12),
    });
    const cutoffMs = new Date(2026, 1, 9).getTime();
    // One item per weekday Tue 3 to Fri 6 Feb 2026, created and delivered at 12:00 the same day. Cutoff Mon 9 Feb 00:00
    // covers Tue 3 to Sun 8 Feb: 6 days, under a week, so no figure. (The week of 2 Feb is a complete week bucket
    // by then, so the week-bucket arithmetic still read 4.0 per week.)
    const sixDays = [3, 4, 5, 6].map(delivered);
    assert.equal(countsBetween(sixDays, new Date(2026, 1, 3).getTime(), cutoffMs).arrivals, 4);
    assert.equal(demandCapabilityOn(sixDays, { cutoffMs }), null);
    // Adding Mon 2 Feb covers Mon 2 to Sun 8 Feb: 7 days, a whole week. The window of 28 days clamps to those 7,
    // and 5 / 7 × 7 = 5.0 per week on both sides.
    const sevenDays = [2, 3, 4, 5, 6].map(delivered);
    assert.equal(countsBetween(sevenDays, new Date(2026, 1, 2).getTime(), cutoffMs).arrivals, 5);
    const week = demandCapabilityOn(sevenDays, { cutoffMs });
    closeTo(week.arrivalRate, 5, 9);
    closeTo(week.throughputRate, 5, 9);
  });

  test('demand vs capability counts quiet days after FROM when history precedes it', () => {
    const item = (created, delivered) => ({
      type: 'Story', resolution: delivered ? 'Done' : '', created, resolved: delivered ? new Date(created) : null,
    });
    // History before FROM: one item a day created and delivered at 12:00 on Mon 12 to Wed 14 Jan 2026.
    const history = [12, 13, 14].map(day => item(new Date(2026, 0, day, 12), true));
    // In view: each weekday Mon 23 Feb to Fri 6 Mar, 2 items created at 12:00, 1 of them delivered at 12:00 the same day.
    const inView = [];
    for (let day = new Date(2026, 1, 23, 12); day <= new Date(2026, 2, 6, 12); day.setDate(day.getDate() + 1)) {
      if (day.getDay() === 0 || day.getDay() === 6) continue;
      inView.push(item(new Date(day), true), item(new Date(day), false));
    }
    const from = new Date(2026, 1, 7);
    const cutoffMs = new Date(2026, 2, 7).getTime();
    // FROM Sat 7 Feb 00:00 and cutoff Sat 7 Mar 00:00 give the 28 days [7 Feb, 7 Mar); the January history lies before it.
    assert.deepEqual(countsBetween(inView, from.getTime(), cutoffMs), { arrivals: 20, deliveries: 10 });
    assert.deepEqual(countsBetween(history, from.getTime(), cutoffMs), { arrivals: 0, deliveries: 0 });
    // The coach's default path: the selection holds the in-view rows and the selection before date filtering holds both.
    const dc = demandCapabilityOn(inView, { cutoffMs, from, rowsBeforeDateFilter: [...history, ...inView] });
    // 20 / 28 × 7 = 5.0 arriving and 10 / 28 × 7 = 2.5 delivering per week, ratio 0.5, over 28 days. Opening the window at
    // the first in-view sample, Mon 23 Feb, read 12 days: 11.666667 arriving and 5.833333 delivering.
    closeTo(dc.arrivalRate, 5, 9);
    closeTo(dc.throughputRate, 2.5, 9);
    closeTo(dc.ratio, 0.5, 9);
    assert.equal(dc.window, 28);
  });
});
