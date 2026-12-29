import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';

process.env.TZ = 'Europe/London';

// The Lead/Cycle scatters' pure geometry: clustering, label tiers, gutter width and the shared cap.
// Clustering checks `x instanceof Date`, so the page is given this realm's Date.
const { clusterScatterPoints, scatterLabelTier, scatterGutterFor, sharedScatterCap, pointClipped } = loadPage(
  pageSource(['02d-percentiles', '18c-time-charts']),
  ['clusterScatterPoints', 'scatterLabelTier', 'scatterGutterFor', 'sharedScatterCap', 'pointClipped'],
  { Date },
).page;

// Results cross the vm boundary, so each is cloned into this realm before it is compared.

// ── Clustering (wiring: tests/scatter-clustering.spec.ts) ─────────────────────
// The Lead/Cycle scatters collapse co-located completions (same local calendar
// day, durations within ~one dot diameter) into a single count-badged dot so
// stacked items stay reachable. These tests pin the clustering algorithm itself
// (buildScatterOverlays is tested in chart-payloads.test.mjs):
//
//   - same-day points within thr merge into ONE cluster at the centroid
//     (kills: clustering removed / count never set)
//   - equal-y points on DIFFERENT days never merge (kills: dropped day bucket)
//   - anchor-bounded merging, NOT gap-chaining: ys [0, 0.9thr, 1.8thr] on one
//     day form clusters of [2, 1] — a chain-merge regression (each point within
//     thr of its PREDECESSOR) would smear all 3 into one and go red here
//   - conservation: sum(count) === input length and the flattened `items`
//     set-equals the input (kills: item loss / double counting)
//   - determinism: a shuffled (fixed permutation, no RNG) input produces
//     deep-equal output (kills: input-order-dependent bucketing)
//   - edges: [], single point, and degenerate ySpan (0/undefined) never throw;
//     degenerate ySpan merges only EXACT stacks.
//
// thr = ySpan / 60, so ySpan: 60 gives thr = 1 — the test values below are chosen against that.

// existing behaviour
describe('clusterScatterPoints — pure clustering algorithm', () => {
  test('same-day points within thr merge into one centroid cluster; items preserved', () => {
    const d = (h) => new Date(2026, 3, 10, h, 0, 0);
    const pts = [
      { x: d(9), y: 10, key: 'A-1', row: { key: 'A-1' } },
      { x: d(15), y: 10.5, key: 'A-2', row: { key: 'A-2' } },
    ];
    const out = clusterScatterPoints(pts, 60); // thr = 1
    const r = structuredClone({
      n: out.length,
      count: out[0].count,
      y: out[0].y,
      xMs: +out[0].x,
      itemKeys: out[0].items.map((p) => p.key),
      itemYs: out[0].items.map((p) => p.y),
      dayStart: +new Date(2026, 3, 10),
      dayEnd: +new Date(2026, 3, 11),
    });
    assert.strictEqual(r.n, 1);
    assert.strictEqual(r.count, 2);
    closeTo(r.y, 10.25, 10); // centroid, not min/max
    assert.ok(r.xMs >= r.dayStart);
    assert.ok(r.xMs < r.dayEnd);
    // Members keep their exact original values — zero information loss.
    assert.deepStrictEqual(r.itemKeys.sort(), ['A-1', 'A-2']);
    assert.deepStrictEqual(r.itemYs.sort(), [10, 10.5]);
  });

  test('equal y on different days never merges (day bucket is load-bearing)', () => {
    const pts = [
      { x: new Date(2026, 3, 10, 12), y: 10, key: 'A-1', row: { key: 'A-1' } },
      { x: new Date(2026, 3, 11, 12), y: 10, key: 'A-2', row: { key: 'A-2' } },
    ];
    const out = clusterScatterPoints(pts, 60);
    const r = structuredClone({ n: out.length, counts: out.map((c) => c.count) });
    assert.strictEqual(r.n, 2);
    assert.deepStrictEqual(r.counts, [1, 1]);
  });

  test('anchor-bounded merge, not gap-chaining: [0, 0.9·thr, 1.8·thr] → clusters [2, 1]', () => {
    const d = (h) => new Date(2026, 3, 10, h);
    // ySpan 60 → thr 1. Each consecutive gap (0.9) is within thr, but 1.8 is
    // beyond thr of the ANCHOR (0) — chaining would merge all three.
    const pts = [
      { x: d(9), y: 0, key: 'A-1', row: { key: 'A-1' } },
      { x: d(10), y: 0.9, key: 'A-2', row: { key: 'A-2' } },
      { x: d(11), y: 1.8, key: 'A-3', row: { key: 'A-3' } },
    ];
    const out = clusterScatterPoints(pts, 60);
    const r = structuredClone({ counts: out.map((c) => c.count), firstKeys: out[0].items.map((p) => p.key) });
    assert.deepStrictEqual(r.counts, [2, 1]); // a gap-chain regression yields [3] → red
    assert.deepStrictEqual(r.firstKeys.sort(), ['A-1', 'A-2']);
  });

  test('conservation: sum(count) equals input length, flattened items set-equal input', () => {
    const pts = [];
    // 3 days × 4 points with mixed gaps, distinct keys.
    for (let day = 0; day < 3; day++) {
      [0, 0.4, 5, 5.2].forEach((y, i) => {
        pts.push({ x: new Date(2026, 3, 10 + day, 9 + i), y: y + day, key: `D${day}-${i}`, row: { key: `D${day}-${i}` } });
      });
    }
    const out = clusterScatterPoints(pts, 60);
    const r = structuredClone({
      inputLen: pts.length,
      sumCount: out.reduce((s, c) => s + c.count, 0),
      flatKeys: out.flatMap((c) => c.items.map((p) => p.key)).sort(),
      inputKeys: pts.map(p => p.key).sort(),
    });
    assert.strictEqual(r.sumCount, r.inputLen);
    assert.deepStrictEqual(r.flatKeys, r.inputKeys);
  });

  test('deterministic: a fixed shuffled permutation produces deep-equal output', () => {
    // Serializable shape of a cluster for deep-equals.
    const snap = (out) => out.map((c) => ({
      x: +c.x, y: c.y, key: c.key, count: c.count,
      items: c.items.map((p) => p.key),
    }));
    const pts = [];
    for (let day = 0; day < 2; day++) {
      [3, 3.5, 9, 9.1, 20].forEach((y, i) => {
        pts.push({ x: new Date(2026, 3, 10 + day, 8 + i), y, key: `D${day}-${i}`, row: { key: `D${day}-${i}` } });
      });
    }
    // Fixed permutation — NO randomness (suite rule).
    const shuffled = [...pts.slice(7), ...pts.slice(3, 7).reverse(), ...pts.slice(0, 3)];
    const a = snap(clusterScatterPoints(pts, 60));
    const b = snap(clusterScatterPoints(shuffled, 60));
    const r = { a: JSON.stringify(a), b: JSON.stringify(b) };
    assert.strictEqual(r.a, r.b);
  });

  test('edges: empty input, single point, degenerate ySpan — no throw, exact-only merge', () => {
    const d = new Date(2026, 3, 10, 12);
    const one = [{ x: d, y: 7, key: 'A-1', row: { key: 'A-1' } }];
    const stack = [
      { x: d, y: 5, key: 'B-1', row: { key: 'B-1' } },
      { x: new Date(2026, 3, 10, 14), y: 5, key: 'B-2', row: { key: 'B-2' } },
      { x: new Date(2026, 3, 10, 16), y: 5.0001, key: 'B-3', row: { key: 'B-3' } },
    ];
    const empty = clusterScatterPoints([], 60);
    const single = clusterScatterPoints(one, 60);
    // ySpan 0 and undefined → thr 0 → only EXACT stacks merge.
    const zeroSpan = clusterScatterPoints(stack, 0);
    const noSpan = clusterScatterPoints(stack, undefined);
    const r = structuredClone({
      emptyLen: empty.length,
      single: { count: single[0].count, y: single[0].y, items: single[0].items.length },
      zeroCounts: zeroSpan.map((c) => c.count),
      noSpanCounts: noSpan.map((c) => c.count),
    });
    assert.strictEqual(r.emptyLen, 0);
    assert.deepStrictEqual(r.single, { count: 1, y: 7, items: 1 });
    // Exact-equal B-1/B-2 merge; B-3 (off by 1e-4) stays separate.
    assert.deepStrictEqual(r.zeroCounts, [2, 1]);
    assert.deepStrictEqual(r.noSpanCounts, [2, 1]);
  });
});

// ── Label tier and gutter width (wiring: tests/scatter-label-gutter.spec.ts) ──
// existing behaviour
describe('scatter-label-gutter', () => {
  const NEEDS = { full: 100, rank: 40 };

  test('scatterLabelTier: boundaries at needs.full and needs.rank are inclusive (>=, not >)', () => {
    const r = {
      atFull: scatterLabelTier(100, NEEDS),
      justUnderFull: scatterLabelTier(99.9, NEEDS),
      atRank: scatterLabelTier(40, NEEDS),
      justUnderRank: scatterLabelTier(39.9, NEEDS),
    };
    // Red if the >= boundary is ever weakened to a plain >.
    assert.strictEqual(r.atFull, 'full');
    assert.strictEqual(r.justUnderFull, 'rank');
    assert.strictEqual(r.atRank, 'rank');
    assert.strictEqual(r.justUnderRank, 'none');
  });

  test('scatterGutterFor: budgets at GUTTER_MAX_SHARE (0.22), fail-safe on unknown/0 width', () => {
    const r = {
      wide: scatterGutterFor(1000, NEEDS),     // budget 220 covers needs.full (100)
      mid: scatterGutterFor(300, NEEDS),       // budget 66 covers needs.rank (40), not needs.full
      narrow: scatterGutterFor(100, NEEDS),    // budget 22 covers neither
      unknown: scatterGutterFor(0, NEEDS),     // unknown width earns at most needs.rank
      // The SHARE-discriminating case. The four widths above are all insensitive to
      // the exact constant (at 0.30 they return 300/90/30 → the same 100/40/0 tiers),
      // so on their own they pin the tier LADDER, not the 0.22 itself. 400 is chosen
      // to straddle needs.full: 400*0.22 = 88 → rank (40), but 400*0.30 = 120 → full
      // (100). Red the moment the 0.22 drifts upward.
      shareBoundary: scatterGutterFor(400, NEEDS),
    };
    // Red if the fail-safe is dropped, a tier boundary moves, or 0.22 itself drifts.
    assert.strictEqual(r.wide, 100);
    assert.strictEqual(r.mid, 40);
    assert.strictEqual(r.narrow, 0);
    assert.strictEqual(r.unknown, 40);
    assert.strictEqual(r.shareBoundary, 40);
  });

  test('scatterGutterFor -> scatterLabelTier: hand-computed oracle table (never re-derived from the rule)', () => {
    // Every row worked out BY HAND against the rule (budget = availWidth * 0.22;
    // full if budget >= needs.full; else rank if budget >= needs.rank; else none —
    // and capTier === 'rank' skips the full check entirely) and written as a
    // literal, never recomputed from GUTTER_MAX_SHARE or by restating
    // scatterGutterFor's body. needs = {full: 100, rank: 40} throughout (= NEEDS).
    const cases = [
      { availWidth: 1000, gutter: 100, tier: 'full' },               // budget 220 >= 100 -> full
      { availWidth: 400, gutter: 40, tier: 'rank' },                 // budget 88: < 100, >= 40 -> rank
      { availWidth: 150, gutter: 0, tier: 'none' },                  // budget 33: < 40 -> none
      { availWidth: 0, gutter: 40, tier: 'rank' },                    // unknown width -> needs.rank, uncapped or not
      { availWidth: 1000, capTier: 'rank', gutter: 40, tier: 'rank' },   // cap skips the full check despite budget 220
      { availWidth: 400, capTier: 'rank', gutter: 40, tier: 'rank' },    // budget 88 clears needs.rank regardless of cap
      { availWidth: 150, capTier: 'rank', gutter: 0, tier: 'none' },     // budget 33 < 40 -> none even capped
      { availWidth: 0, capTier: 'rank', gutter: 40, tier: 'rank' },      // capped unknown width -> needs.rank (unchanged: already the point)
    ];

    const r = cases.map((c) => ({
      gutter: scatterGutterFor(c.availWidth, NEEDS, c.capTier),
      tier: scatterLabelTier(scatterGutterFor(c.availWidth, NEEDS, c.capTier), NEEDS),
    }));

    cases.forEach((c, i) => {
      assert.strictEqual(r[i].gutter, c.gutter, `case ${i}: width ${c.availWidth} cap ${c.capTier}`);
      assert.strictEqual(r[i].tier, c.tier, `case ${i}: width ${c.availWidth} cap ${c.capTier}`);
    });
  });

  test('scatterGutterFor: needs.full is only ever returned when the width affords it', () => {
    // An unknown-width branch returning needs.full unconditionally would break
    // this implication at width 0 (0 * 0.22 = 0, not >= needs.full).
    // Written as an IMPLICATION, never a recomputation of the budget formula (that
    // would just restate scatterGutterFor's body and could never catch this bug) —
    // the literal 0.22 is intentional, mirroring the shareBoundary spec above; do
    // not read GUTTER_MAX_SHARE back out of the source.
    // Mutation proof: reverting the unknown-width branch to
    // `capTier === 'rank' ? needs.rank : needs.full` makes width 0 return needs.full
    // (100) while 0 * 0.22 = 0 < 100, so the assertion below reddens.
    const widths = [0, 1, 50, 100, 150, 300, 400, 454, 455, 1000, 2560];
    const capTiers = [undefined, 'rank'];

    const r = widths.flatMap((width) =>
      capTiers.map((capTier) => ({
        width,
        capTier,
        gutter: scatterGutterFor(width, NEEDS, capTier),
      })));

    r.forEach(({ width, capTier, gutter }) => {
      if (gutter === NEEDS.full) {
        assert.ok(width * 0.22 >= NEEDS.full, `width ${width} cap ${capTier}`);
      }
    });
  });
});

// ── Small multiples' shared cap (wiring: tests/scatter-small-multiples.spec.ts) ─
// sharedScatterCap / pointClipped are the pure computation core for
// the small-multiples shared y-scale (shared cap at the pooled P98, points
// beyond it are DISCLOSED as clipped rather than silently hidden).
// existing behaviour
describe('scatter-small-multiples', () => {
  // INDEPENDENT percentile — re-implemented HERE, not called off the page. Calling the
  // page's own percentile() for the expected value would make cap<->percentile() drift
  // invisible (both sides move together on a mutation to percentile() itself); this
  // in-test reimplementation is a genuinely separate source of truth.
  const pctile = (vals, p) => {
    const s = [...vals].sort((a, b) => a - b);
    const idx = (p / 100) * (s.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
  };

  describe('pure cap math on one bare page', () => {
    test('cap == the pooled P98 across multiple groups (independent reimplementation)', () => {
      const A = [1, 5, 9, 20, 35, 50, 70, 90, 120, 150];   // group A ys
      const B = [2, 4, 8, 60, 200];                          // group B ys
      const mk = (ys) => ys.map(y => ({ x: new Date(2025, 0, 1), y }));
      const r = sharedScatterCap([
        { label: 'A', points: mk(A) },
        { label: 'B', points: mk(B) },
      ]);

      const pooled = [...A, ...B];
      const expectedCap = pctile(pooled, 98);
      const expectedMax = Math.max(...pooled);
      closeTo(r.cap, expectedCap, 9);
      // Sanity: the cap must sit strictly below the true max on this fixture — proves
      // it's genuinely a P98 clip, not a max()-in-disguise (a mutation collapsing cap
      // to the pool max would still pass a bare "cap is a number" check but fail this).
      assert.ok(r.cap < expectedMax);
    });

    // GOLDEN MASTER (/validate-math): expected values HAND-COMPUTED from the
    // documented interpolation idx = (p/100)·(N−1), frozen as literals — not derived
    // by any code path, in-test or on-page. [1..100]: idx = 0.98·99 = 97.02 →
    // 98 + 0.02·(99−98) = 98.02 exactly. A constant pool must return the constant
    // (zero variance → zero spread), and pooling the same values through one group
    // or two must be identical (the cap is a POOLED read, per the breakdown-lens
    // ruling: bands/caps pool over the visible selection, never per-group).
    test('golden master: hand-computed P98 cap (98.02 on 1..100), constant pool, split-invariance', () => {
      const ramp = Array.from({ length: 100 }, (_, i) => i + 1);
      const mk = (ys) => ys.map(y => ({ x: new Date(2025, 0, 1), y }));
      const one = sharedScatterCap([{ label: 'all', points: mk(ramp) }]);
      const two = sharedScatterCap([
        { label: 'a', points: mk(ramp.slice(0, 50)) },
        { label: 'b', points: mk(ramp.slice(50)) },
      ]);
      const constant = sharedScatterCap([{ label: 'c', points: mk([7, 7, 7, 7, 7, 7, 7, 7]) }]);
      const single = sharedScatterCap([{ label: 's', points: mk([42]) }]);
      // Multi-membership dedupe: under a Label breakdown the same
      // item (same row._idx) appears in several groups. Group b repeats a's
      // FIRST 50 rows. Hand-computed: deduped pool = [1..100] → 98.02; a naive
      // flatMap pool [1..100, 1..50] (150 values) → idx = 0.98·149 = 146.02 →
      // sorted[146] = 97, sorted[147] = 98 → 97.02. The cap must read the
      // DEDUPED pool — the same population the bands read (the "same read"
      // contract in buildScatterOverlays).
      const mkIdx = (ys, off) => ys.map((y, i) => ({ x: new Date(2025, 0, 1), y, row: { _idx: off + i } }));
      const multi = sharedScatterCap([
        { label: 'a', points: mkIdx(ramp, 0) },
        { label: 'b', points: mkIdx(ramp.slice(0, 50), 0) },   // same _idx 0..49 as a's first 50
      ]);
      const r = { one, two, constant, single, multi };
      closeTo(r.one.cap, 98.02, 9);        // hand-computed literal, strictly below the pool max of 100
      closeTo(r.two.cap, 98.02, 9);        // split-invariance: same pool, same cap
      assert.strictEqual(r.constant.cap, 7);                  // zero variance → the constant, no spread
      assert.strictEqual(r.single.cap, 42);                   // single observation → itself, no NaN
      closeTo(r.multi.cap, 98.02, 9);      // shared rows counted ONCE (naive double-count → 97.02)
    });

    test('pointClipped: above the cap -> true, at/below the cap -> false', () => {
      const r = {
        above: pointClipped({ y: 101 }, 100),
        atCap: pointClipped({ y: 100 }, 100),
        below: pointClipped({ y: 50 }, 100),
      };
      assert.strictEqual(r.above, true);
      assert.strictEqual(r.atCap, false);   // at the cap is NOT clipped (boundary is exclusive)
      assert.strictEqual(r.below, false);
    });

    test('empty groups -> { cap: null }', () => {
      const r = structuredClone(sharedScatterCap([]));
      assert.deepStrictEqual(r, { cap: null });
    });

    test('empty groups (all groups present but zero points) -> { cap: null }', () => {
      const r = structuredClone(sharedScatterCap([{ label: 'A', points: [] }, { label: 'B', points: [] }]));
      assert.deepStrictEqual(r, { cap: null });
    });
  });
});
