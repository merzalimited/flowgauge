import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';

// Hand-computed golden masters for the shared percentile engine in 02d-percentiles.js.
// Off-rank values distinguish interpolation defects from caller-wiring defects.
const source = pageSource(['02d-percentiles']);
const { percentile, percentiles, censoredPercentile } = loadPage(
  source, ['percentile', 'percentiles', 'censoredPercentile'],
).page;

// Preserve the numeric-only contract and tolerance of Playwright's toBeCloseTo.
test('on-rank ranks of [10,20,30,40,50] land exactly on the data points', () => {
  // N=5, so idx = (p/100)*4. p in {0,25,50,75,100} gives integer idx -> no interp.
  const a = [10, 20, 30, 40, 50];
  const r = { p0: percentile(a, 0), p25: percentile(a, 25), p50: percentile(a, 50),
           p75: percentile(a, 75), p100: percentile(a, 100) };
  assert.equal(r.p0, 10);    // idx 0
  assert.equal(r.p25, 20);   // idx 1
  assert.equal(r.p50, 30);   // idx 2
  assert.equal(r.p75, 40);   // idx 3
  assert.equal(r.p100, 50);  // idx 4
});

test('interpolated ranks of [10,20,30,40,50] match the by-hand linear blend', () => {
  const a = [10, 20, 30, 40, 50];
  const r = { p10: percentile(a, 10), p85: percentile(a, 85), p95: percentile(a, 95) };
  closeTo(r.p10, 14, 9);   // idx 0.4 -> 10 + (20-10)*0.4
  closeTo(r.p85, 44, 9);   // idx 3.4 -> 40 + (50-40)*0.4
  closeTo(r.p95, 48, 9);   // idx 3.8 -> 40 + (50-40)*0.8
});

test('interpolation on an even-length array [10,20,30,40] (idx = (p/100)*3)', () => {
  const a = [10, 20, 30, 40];
  const r = { p50: percentile(a, 50), p85: percentile(a, 85) };
  closeTo(r.p50, 25, 9);    // idx 1.5  -> 20 + (30-20)*0.5
  closeTo(r.p85, 35.5, 9);  // idx 2.55 -> 30 + (40-30)*0.55
});

test('percentile() sorts its input, so order does not matter', () => {
  const p50 = percentile([50, 10, 40, 20, 30], 50);
  assert.equal(p50, 30); // identical to the sorted array's P50 above
});

test('percentiles() is aligned to the requested ranks (one sort, same values)', () => {
  const r = percentiles([10, 20, 30, 40, 50], [50, 85, 95]);
  assert.equal(r.length, 3);
  closeTo(r[0], 30, 9);
  closeTo(r[1], 44, 9);
  closeTo(r[2], 48, 9);
});

test('empty / singleton contract matches the documented degrade', () => {
  const r = {
    empty1: percentile([], 50),            // -> 0
    emptyN: percentiles([], [50, 85]),     // -> [0, 0]
    single: percentile([42], 37),          // single element -> that element at any rank
  };
  assert.equal(r.empty1, 0);
  assert.deepEqual(Array.from(r.emptyN), [0, 0]);
  assert.equal(r.single, 42);
});

// Guards the percentiles(arr, ps) one-sort invariant.
// percentile() re-sorts the array on every call; the histograms, scatters and aging
// chart each ask for p50/p85/p95 (the distribution tile five) back-to-back, so they
// call percentiles(), which sorts once and indexes per requested p.
//
// Two independent oracles so a bug can't hide:
//   1. EQUIVALENCE — percentiles(arr, ps) must equal ps.map(p => percentile(arr, p))
//      element-for-element. This is what every converted call site relies on. A
//      mis-index in percentiles() diverges from percentile() -> fails.
//   2. KNOWN VALUES — hand-computed interpolation, so a bug in the SHARED
//      quantileOfSorted (which would corrupt percentile() AND percentiles() equally,
//      leaving the equivalence check green) is still caught.
test('percentiles(): matches percentile() per element and hand-computed values', () => {
  const cases = [
    [10, 20, 30, 40],          // even length, interpolation needed
    [1, 2, 3, 4, 5],           // odd length
    [5],                       // singleton
    [40, 10, 30, 20],          // UNSORTED — helper must sort
    [],                        // empty -> zeros contract
  ];
  const ps = [50, 85, 95, 70, 98];
  const equivalence = cases.map(arr => ({
    helper: percentiles(arr, ps),
    perCall: ps.map(p => percentile(arr, p)),
  }));
  const r = {
    equivalence,
    // Known interpolation values for [10,20,30,40]: idx=(p/100)*(n-1), n=4.
    even: percentiles([10, 20, 30, 40], [50, 85, 95]),  // -> 25, 35.5, 38.5
    // ps ORDER must be preserved (not re-sorted to 50,95).
    orderPreserved: percentiles([10, 20, 30, 40], [95, 50]),  // -> 38.5, 25
    singleton: percentiles([5], [50, 99]),               // -> 5, 5
    empty: percentiles([], [50, 85, 95]),                // -> 0, 0, 0
  };

  for (const c of r.equivalence) {
    assert.deepEqual(Array.from(c.helper), Array.from(c.perCall));
  }
  assert.deepEqual(Array.from(r.even), [25, 35.5, 38.5]);
  assert.deepEqual(Array.from(r.orderPreserved), [38.5, 25]);
  assert.deepEqual(Array.from(r.singleton), [5, 5]);
  assert.deepEqual(Array.from(r.empty), [0, 0, 0]);
});

// Value-pin: NaN propagation. percentiles() does NO finite-filtering,
// so a single NaN can corrupt a band. The contract is NOT "NaN-safe by
// construction" — it's EQUIVALENCE WITH percentile(): both share the identical
// sort comparator `(a,b) => a-b` and `quantileOfSorted`, so on a NaN-containing
// input they must return the byte-identical (engine-dependent) result. percentile()
// is the independent oracle here — the mutation target is percentiles()'s own sort,
// which percentile() does not touch, so the expected `perCall` is computed off a
// code path the mutation cannot alter. A mutation that gives percentiles() a
// DIFFERENT sort/index path (e.g. coercing NaN via `(a||0)-(b||0)`, which relocates
// the NaN and changes the lower band) diverges from percentile() -> this fails.
test('percentiles(): NaN propagates identically through percentiles() and percentile() (no finite-filter, equivalence holds)', () => {
  const ps = [50, 85];
  // [10, NaN, 30, 20]: under `(a,b)=>a-b` V8 leaves NaN where the comparator
  // can't order it; the SAME comparator drives percentile(), so both must agree.
  const input = [10, NaN, 30, 20];
  const r = {
    helper: percentiles(input, ps),
    // Independent oracle: percentile() per p, the path the mutation never touches.
    perCall: ps.map(p => percentile(input, p)),
    // Detection witnesses: a working helper must NOT have finite-filtered the NaN
    // away (NaN-safe-by-construction is the contract we are REJECTING) — its first
    // band must be the SAME NaN/value percentile() produces, not the finite-only
    // p50 of [10,20,30] (= 20).
    helperFirst: percentiles(input, ps)[0],
    finiteOnlyP50: percentile([10, 20, 30], 50),
  };

  // Equivalence on NaN input, element-for-element. deepEqual matches NaN structurally,
  // so a band that is NaN in BOTH (no finite-filter, contract preserved) passes, while
  // a percentiles()-only sort/filter change that relocates or drops the NaN diverges.
  assert.deepEqual(Array.from(r.helper), Array.from(r.perCall));
  // And pin that the helper did NOT silently clean the NaN to the finite-only p50.
  assert.notEqual(r.helperFirst, r.finiteOnlyP50);
});


test('censoredPercentile: matches percentile uncensored, returns Infinity in the censored tail', () => {
  const survivors = [10, 20, 30, 40, 50, 60];
  assert.equal(censoredPercentile([10, 20, 30, 40, 50], 5, 50), percentile([10, 20, 30, 40, 50], 50));
  assert.equal(censoredPercentile([10, 20, 30, 40, 50], 5, 50), 30);
  assert.equal(censoredPercentile(survivors, 10, 50), 55);
  assert.equal(censoredPercentile(survivors, 10, 85), Infinity);
  assert.equal(censoredPercentile(survivors, 10, 95), Infinity);
  closeTo(percentile(survivors, 85), 52.5, 5);
  assert.equal(censoredPercentile([], 5, 50), Infinity);
});

// existing behaviour
test('percentile edges: mixed digit lengths, two values and ties match hand values', () => {
  // Sorted by number [2,9,10,100]; idx 1.5 -> 9 + (10-9)*0.5
  closeTo(percentile([2, 10, 9, 100], 50), 9.5, 9);
  // idx 0.85 -> 10 + (20-10)*0.85
  closeTo(percentile([10, 20], 85), 18.5, 9);
  // Ties keep their ranks: idx 1.5 -> between 5 and 5; idx 2.55 -> 5 + (8-5)*0.55
  closeTo(percentile([5, 5, 5, 8], 50), 5, 9);
  closeTo(percentile([5, 5, 5, 8], 85), 6.65, 9);
});

// existing behaviour
test('an invalid value at the requested rank gives NaN, never zero or a neighbour', () => {
  // Each p50 reads a NaN at its own rank. This is not a promise that a NaN anywhere spoils every rank.
  assert.equal(percentile([NaN], 50), NaN);
  assert.equal(percentile([NaN, NaN], 50), NaN);
  assert.equal(percentile([NaN, 10], 50), NaN);
});
