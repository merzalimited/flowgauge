import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// ── AI Flow Coach — Layer-1 detector `agingBeyondSle` ─────
// Counterpart of tests/aging-beyond-sle.spec.ts and tests/aging-fast-units.spec.ts; the shared-helper
// wiring on the real fixture, the below-the-gate rendering and the hours and days chart tests stay in
// the browser specs.
// Flags in-flight (WIP) items whose commitment age has passed the 85th/95th percentile
// of historical cycle time — the SAME reference bands the Aging WIP chart draws
// (agingReferenceBands(), shared so the card and the chart can never disagree).
//   • Watch = age in [p85, p95)   • Act = age at/above p95   • fires when watch+act > 0
//
//   1. computeAgingBeyondSle — the band-comparison counting. Driven with agingReferenceBands /
//      isWIP / getCommitmentAge STUBBED, so the boundary arithmetic is what's exercised. All
//      assertions are mutation-proven (a >= flipped to > turns a NAMED boundary row red).
//   2. agingReferenceBands — Cycle Time or nothing, with the Cycle and Lead series stubbed.

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02d-percentiles.js', 'script/02e-completion-reopen.js',
  'script/02f-date-calculations.js', 'script/02g-workflow-classification.js',
  'script/02h-normalized-issues.js', 'script/02i-duration-calculations.js', 'script/02l-duration-display.js',
  'script/04-csv-parsing.js', 'script/04b-work-item-types.js', 'script/05-filtering.js',
  'script/06-metrics.js', 'script/06a-metric-results.js', 'script/07b-coach.js', 'script/12a-aging-results.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
// 07b supplies coachDuration to the card's sentence; its top-level media query
// (07b:1354-1357) is stubbed as in scripts/lib/sync-seam-lockstep.test.mjs:7-13.
const context = vm.createContext({ state: {}, window: { matchMedia: () => ({ addEventListener() {} }) } });
vm.runInContext(sources, context);
const real = vm.runInContext(
  '({ computeAgingBeyondSle, agingBeyondSleDetail, agingReferenceBands, isWIP, getCommitmentAge, getCycleTimeSeries, getLeadTimeSeries })', context);

// Each test below starts from the default fields the cycle resolvers read (the page's defaults are an empty
// map and list), as a fresh page would.
beforeEach(() => {
  context.state = { statusCategoriesById: {}, rows: [] };
  Object.assign(context, {
    agingReferenceBands: real.agingReferenceBands, isWIP: real.isWIP, getCommitmentAge: real.getCommitmentAge,
    getCycleTimeSeries: real.getCycleTimeSeries, getLeadTimeSeries: real.getLeadTimeSeries,
  });
});
const plain = value => structuredClone(value);

// Run the detector with the bands + WIP gate + age clock stubbed. Each input row is a
// plain {age, wip?} marker: getCommitmentAge returns {days: age} (or {days:null} to force
// the calendar-age fallback, in which case `created` drives it), isWIP returns row.wip.
function detect(bands, items) {
  context.agingReferenceBands = () => bands;
  context.isWIP = r => r.__wip !== false;
  context.isParkedAgingItem = r => r.__parked === true;
  context.getCommitmentAge = r => ({ days: r.__age });
  context.state.filtered = items.map(it => ({
    __age: it.age,
    __wip: it.wip,
    __parked: it.parked,
    created: it.created != null ? new Date(it.created) : new Date(2024, 0, 1),
  }));
  return plain(real.computeAgingBeyondSle(context.state.filtered));
}

const BANDS = { p50: 5, p85: 10, p95: 20 };

test('splits the WIP cohort into Watch [p85,p95) and Act >= p95, with the boundaries inclusive', () => {
  // ages: 9 (fast, excluded) | 10,15,19 (watch) | 20,30 (act)
  const sig = detect(BANDS, [{ age: 9 }, { age: 10 }, { age: 15 }, { age: 19 }, { age: 20 }, { age: 30 }]);
  assert.notStrictEqual(sig, null);
  assert.strictEqual(sig.fires, true);
  // MUTATION: age 10 lands in Watch (d >= p85). Flip `>= bands.p85` to `> bands.p85` -> watch becomes 2.
  // MUTATION: age 20 lands in Act, NOT Watch (d >= p95). Flip `>= bands.p95` to `> bands.p95` -> act 1 / watch 4.
  assert.strictEqual(sig.watch, 3);
  assert.strictEqual(sig.act, 2);
  assert.strictEqual(sig.wipCount, 6);          // the 9-day item is in the cohort, just not at-risk
  assert.strictEqual(sig.oldest, 30);
  // at-risk ages are the >= p85 set, oldest-first (the sparkline source) — the 9 is NOT in it.
  assert.deepStrictEqual(sig.atRiskAges, [30, 20, 19, 15, 10]);
  assert.strictEqual(sig.p85, 10);
  assert.strictEqual(sig.p95, 20);
});

test('fires watch-only (act 0) when items pass p85 but none reach p95', () => {
  const sig = detect(BANDS, [{ age: 12 }, { age: 15 }]);
  assert.strictEqual(sig.fires, true);
  assert.strictEqual(sig.watch, 2);
  assert.strictEqual(sig.act, 0);   // the registry grades this to a 'warn'; act>0 would grade to 'alert'
});

test('returns null when nothing has aged past p85 (does not fire)', () => {
  // MUTATION: drop the `if (watch + act === 0) return null` guard -> this returns a fires:true with watch 0.
  const sig = detect(BANDS, [{ age: 3 }, { age: 5 }, { age: 9 }]);
  assert.strictEqual(sig, null);
});

test('returns null when there is no delivered distribution (p85/p95 null)', () => {
  // No completed work yet -> no bands to compare against, even with a very old WIP item.
  const sig = detect({ p50: null, p85: null, p95: null }, [{ age: 999 }]);
  assert.strictEqual(sig, null);
});

test('returns null when the WIP cohort is empty', () => {
  const sig = detect(BANDS, []);
  assert.strictEqual(sig, null);
});

test('excludes non-WIP items from the cohort (isWIP gate)', () => {
  // The only aged item is NOT in progress -> nothing at-risk -> null. Mark a young item WIP
  // so the cohort isn't simply empty (proving the gate, not the empty-cohort path).
  const sig = detect(BANDS, [{ age: 50, wip: false }, { age: 4, wip: true }]);
  assert.strictEqual(sig, null);
});

test('falls back to calendar age when getCommitmentAge has no days (the chart fallback)', () => {
  // age:null -> getCommitmentAge returns {days:null} -> detector uses (now - created)/day. A row
  // created ~25 days ago lands in Act (>= p95=20). MUTATION: drop the calendar fallback -> NaN
  // comparisons make watch+act 0 -> null instead of this Act.
  const created = Date.now() - 25 * 86400000;
  const sig = detect(BANDS, [{ age: null, created }]);
  assert.notStrictEqual(sig, null);
  assert.strictEqual(sig.act, 1);
  assert.strictEqual(sig.watch, 0);
});

const daysAgo = days => Date.now() - days * 86400000;
// The card as the reader gets it: the detector's counts and the local Coach sentence.
function card(items) {
  const sig = detect(BANDS, items);
  const { watch, act, wipCount, estimatedCount, oldestEstimated } = sig;
  return { watch, act, wipCount, estimatedCount, oldestEstimated, detail: real.agingBeyondSleDetail(sig, true) };
}

test('counts the estimated ages past the 85th and words an estimated oldest age as time since created', () => {
  assert.deepStrictEqual(card([
    { age: 9 }, { age: 12 }, { age: 22 },
    { age: null, created: daysAgo(15) }, { age: null, created: daysAgo(30) }, { age: null, created: daysAgo(4) },
  ]), {
    watch: 2, act: 2, wipCount: 6, estimatedCount: 2, oldestEstimated: true,
    detail: '4 started and unfinished items have aged past your 85th percentile cycle time of 10 days, and 2 are past the 95th of 20 days. '
      + '2 of these ages are estimated from the creation date (work start unknown). The oldest was created about 30 days ago.',
  });
});

test('words a recorded oldest age as time since work started beside one estimated age', () => {
  assert.deepStrictEqual(card([{ age: 30, parked: true }, { age: 12 }, { age: null, created: daysAgo(15) }, { age: 4, parked: true }]), {
    watch: 2, act: 1, wipCount: 4, estimatedCount: 1, oldestEstimated: false,
    detail: '3 started and unfinished items have aged past your 85th percentile cycle time of 10 days, and 1 is past the 95th of 20 days. '
      + '1 of these items is parked in a To Do stage. 1 of these ages is estimated from the creation date (work start unknown). The oldest started about 30 days ago.',
  });
});

test('states when every counted age is an estimate and adds no estimate sentence when none is', () => {
  assert.deepStrictEqual({
    allEstimated: card([{ age: null, created: daysAgo(12) }, { age: null, created: daysAgo(25) }]),
    oneEstimated: card([{ age: null, created: daysAgo(12) }, { age: 3 }]),
    // A creation date 3 days ahead (a mis-dated export) gives a negative calendar age, so it is never counted.
    noneCounted: card([{ age: 12 }, { age: 30 }, { age: null, created: daysAgo(5) }, { age: null, created: daysAgo(-3) }]),
  }, {
    allEstimated: { watch: 1, act: 1, wipCount: 2, estimatedCount: 2, oldestEstimated: true,
      detail: '2 started and unfinished items have aged past your 85th percentile cycle time of 10 days, and 1 is past the 95th of 20 days. '
        + 'All of these ages are estimated from the creation date (work start unknown). The oldest was created about 25 days ago.' },
    oneEstimated: { watch: 1, act: 0, wipCount: 2, estimatedCount: 1, oldestEstimated: true,
      detail: '1 started and unfinished item has aged past your 85th percentile cycle time of 10 days. '
        + 'This age is estimated from the creation date (work start unknown). The oldest was created about 12 days ago.' },
    noneCounted: { watch: 1, act: 1, wipCount: 4, estimatedCount: 0, oldestEstimated: false,
      detail: '2 started and unfinished items have aged past your 85th percentile cycle time of 10 days, and 1 is past the 95th of 20 days. '
        + 'The oldest started about 30 days ago.' },
  });
});

// The bands are Cycle Time's or absent: below the availability gate the helper returns no figure
// and the unit days, whatever Lead Time holds. Stub series of 5 days against 0.1 days sit either
// side of the one-day threshold.
describe('agingReferenceBands reads Cycle Time or nothing', () => {
  test('below the gate there are no bands and the unit reads days; above it the unit is the Cycle series\'', () => {
    const slow = [5, 5, 5, 5].map(value => ({ value }));
    const fast = [0.1, 0.1, 0.1, 0.1].map(value => ({ value }));
    const run = (available, cycle, lead) => {
      context.getCycleTimeSeries = () => ({ available, series: cycle, totalCompleted: cycle.length, noTodoCategorised: false });
      context.getLeadTimeSeries = () => ({ series: lead });
      return plain(context.agingReferenceBands([]));
    };
    const out = (() => {
      try {
        return {
          belowGate: run(false, slow, fast),
          empty: run(false, [], []),
          slowCycle: run(true, slow, fast),
          fastCycle: run(true, fast, slow),
        };
      } finally {
        context.getCycleTimeSeries = real.getCycleTimeSeries;
        context.getLeadTimeSeries = real.getLeadTimeSeries;
      }
    })();
    assert.deepStrictEqual(out.belowGate, { p50: null, p85: null, p95: null, unit: 'days', unavailableReason: 'below-coverage' });
    assert.deepStrictEqual(out.empty, { p50: null, p85: null, p95: null, unit: 'days', unavailableReason: 'no-completions' });
    assert.deepStrictEqual(out.slowCycle, { p50: 5, p85: 5, p95: 5, unit: 'days', unavailableReason: null });
    assert.deepStrictEqual(out.fastCycle, { p50: 0.1, p85: 0.1, p95: 0.1, unit: 'hours', unavailableReason: null });

    // A To Do time in status of Infinity and -Infinity sums to NaN, so the item has no Cycle Time
    // and never reaches the series. Beside a valid 5-day item the bands stay at 5; alone nothing
    // is computable, so there are no bands rather than 0 / 0 / 0.
    const corrupt = (() => {
      const state = context.state;
      const categories = state.statusCategoriesById;
      state.statusCategoriesById = { backlog: 'todo', triage: 'todo', doing: 'active' };
      const delivered = (timeInStatus) => ({
        statusCategory: 'Done',
        created: new Date(2025, 0, 1),
        resolved: new Date(2025, 0, 6),
        timeInStatus,
      });
      const rows = [delivered({ doing: 1 }), delivered({ backlog: Infinity, triage: -Infinity })];
      const onlyCorrupt = rows.slice(1);
      try {
        const { p50, p85, p95, unavailableReason } = context.agingReferenceBands(rows);
        return plain({
          seriesValues: context.getCycleTimeSeries({ rows }).series.map(s => String(s.value)),
          bands: { p50, p85, p95, unavailableReason },
          onlyCorruptAvailable: context.getCycleTimeSeries({ rows: onlyCorrupt }).available,
          onlyCorruptSeriesValues: context.getCycleTimeSeries({ rows: onlyCorrupt }).series.map(s => String(s.value)),
          onlyCorruptBands: context.agingReferenceBands(onlyCorrupt),
        });
      } finally {
        state.statusCategoriesById = categories;
      }
    })();
    assert.deepStrictEqual(corrupt.seriesValues, ['5']);
    assert.deepStrictEqual(corrupt.bands, { p50: 5, p85: 5, p95: 5, unavailableReason: null });
    assert.strictEqual(corrupt.onlyCorruptAvailable, false);
    assert.deepStrictEqual(corrupt.onlyCorruptSeriesValues, []);
    assert.deepStrictEqual(corrupt.onlyCorruptBands, { p50: null, p85: null, p95: null, unit: 'days', unavailableReason: 'below-coverage' });
  });
});

// Hand-derived: sorted 1..10, rank (p/100) x 9 with linear interpolation (PERCENTILE.INC):
// p50 rank 4.5 -> 5.5, p85 rank 7.65 -> 8 + 0.65 = 8.65, p95 rank 8.55 -> 9 + 0.55 = 9.55.
// The Lead series (20, 30, 40) would give far larger figures, so reading it goes red.
test('above the gate the aging bands are the 50th, 85th and 95th percentiles of the Cycle series, never Lead', () => {
  context.getCycleTimeSeries = () => ({
    available: true, series: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(value => ({ value })), totalCompleted: 10, noTodoCategorised: false,
  });
  context.getLeadTimeSeries = () => ({ series: [20, 30, 40].map(value => ({ value })) });
  const bands = plain(context.agingReferenceBands([]));
  assert.ok(Math.abs(bands.p50 - 5.5) < 1e-9, `p50 ${bands.p50}`);
  assert.ok(Math.abs(bands.p85 - 8.65) < 1e-9, `p85 ${bands.p85}`);
  assert.ok(Math.abs(bands.p95 - 9.55) < 1e-9, `p95 ${bands.p95}`);
  assert.strictEqual(bands.unit, 'days');
  assert.strictEqual(bands.unavailableReason, null);
});
