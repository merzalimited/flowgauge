import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// ── Trends on the single-value KPI tiles ────────────────
// Counterpart of tests/kpi-tile-trends.spec.ts and tests/failure-demand.spec.ts; the rendered
// tiles, the ink colour, the builders and the fixture-backed buckets stay in the browser specs.
//   1. computeKpiTrend (pure engine): window/pool gate, pooled-vs-mean-of-medians,
//      FE ratio-of-sums, sentiment-vs-direction separation, WIP-neutral, count share.
//   2. formatKpiTrend (renderer mapping): direction → arrow, and one neutral
//      `.delta` span whatever the sentiment.
//   3. wipInFlightSpans: the active|wait occupancy spans behind the WIP level series.

const sources = PIECES.filter(name => [
  'script/00-safe-html.js', 'script/02d-percentiles.js', 'script/02g-workflow-classification.js', 'script/04b-work-item-types.js',
  'script/05-filtering.js', 'script/06-metrics.js', 'script/13c-headline-tiles.js', 'script/20-helpers.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const context = vm.createContext({ state: {} });
vm.runInContext(sources, context);
const { computeKpiTrend, formatKpiTrend, wipInFlightSpans } = vm.runInContext(
  '({ computeKpiTrend, formatKpiTrend, wipInFlightSpans })', context);

// A fresh page per browser test meant a fresh `state`; each test below that sets one starts from {}.
const freshState = () => { context.state = {}; return context.state; };
const plain = value => structuredClone(value);

function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} should be close to ${expected}`);
}

// ── Layer 1: computeKpiTrend pure engine (synthetic buckets, no CSV) ──────────
describe('computeKpiTrend — pure engine gates', () => {
  // A bucket axis where the PRIOR window runs high and the CURRENT window low, so a
  // down-is-good metric reads as an improvement. `perBucket` values per bucket lets
  // us drive the per-side POOL count (= buckets × perBucket) across the minPoolN gate.
  function medianTrend(nBuckets, currVal, priorVal, perBucket, opts = {}) {
    const buckets = [];
    for (let i = 0; i < nBuckets; i++) {
      // First half = prior (high), second half = current (low).
      const v = i < nBuckets / 2 ? priorVal : currVal;
      buckets.push({ date: new Date(2024, 0, 1 + i * 7), values: Array(perBucket).fill(v), n: perBucket });
    }
    return computeKpiTrend(buckets, { statKind: 'median', goodWhenDown: true, minPoolN: 8, flatTol: 2, deltaMode: 'pct', ...opts });
  }

  test('reports a trend at the exact gate minimum (8 complete buckets, 8 pooled/side)', () => {
    const t = medianTrend(8, 5, 10, 2); // 4 buckets × 2 = 8 pooled per side
    assert.notStrictEqual(t, null);
    assert.strictEqual(t.direction, 'down');        // 10 → 5
    assert.strictEqual(t.sentiment, 'improving');   // down-is-good
    assert.strictEqual(t.currN, 8);
    assert.strictEqual(t.priorN, 8);
    // MUTATION: raising the window gate (b.length < 2*window) to 5 makes 8 buckets null.
  });

  test('suppresses below the 2×window bucket floor (7 complete buckets → null)', () => {
    const t = medianTrend(7, 5, 10, 2);
    assert.strictEqual(t, null);
    // MUTATION: lowering the floor to b.length < window (4) lets 7 buckets through → not null.
  });

  test('suppresses below minPoolN even with enough buckets (8 buckets × 1 item = 4 pooled)', () => {
    const t = medianTrend(8, 5, 10, 1); // only 4 pooled items per side
    assert.strictEqual(t, null);
    // MUTATION: removing the `currN < minPoolN || priorN < minPoolN` guard → not null.
  });

  test('a strictly-zero delta with flatTol:0 reads as flat, not down (zero-delta edge)', () => {
    // prior === current → delta 0, deltaPct 0. With flatTol:0 nothing is `< 0`, so a bare
    // `mag < flatTol ? 'flat' : (delta > 0 ? 'up' : 'down')` falls through `0 > 0`
    // (false) to a spurious 'down'. delta===0 is guarded → flat.
    const t = medianTrend(8, 5, 5, 2, { flatTol: 0 });
    assert.notStrictEqual(t, null);
    assert.strictEqual(t.direction, 'flat');
    assert.strictEqual(t.sentiment, 'flat');
    // MUTATION: drop the `|| delta === 0` guard in computeKpiTrend → direction 'down', sentiment 'improving'.
  });

  test('headline median is POOLED, not a mean of per-bucket medians', () => {
    // curr window per-bucket medians = [1, 100, 1, 1] → mean-of-medians = 25.75.
    // Pooled values = [1,1,1, 100,100,100, 1, 1] → pooled median ≈ 1.
    const curr = [
      { values: [1, 1, 1], n: 3 }, { values: [100, 100, 100], n: 3 },
      { values: [1], n: 1 }, { values: [1], n: 1 },
    ];
    const prior = [
      { values: [50, 50], n: 2 }, { values: [50, 50], n: 2 },
      { values: [50, 50], n: 2 }, { values: [50, 50], n: 2 },
    ];
    const buckets = [...prior, ...curr].map((b, i) => ({ date: new Date(2024, 0, 1 + i * 7), ...b }));
    const r = computeKpiTrend(buckets, { statKind: 'median', goodWhenDown: true, minPoolN: 8, flatTol: 0, deltaMode: 'pct' });
    assert.notStrictEqual(r, null);
    assert.ok(r.currStat <= 2);                            // the pooled median (~1)
    assert.ok(Math.abs(r.currStat - 25.75) > 1);           // NOT the mean-of-medians
    // MUTATION: switching the pool to a mean of per-bucket medians moves currStat to ~25.75.
  });

  test('Flow Efficiency uses ratio-of-sums per window, not a mean of per-bucket ratios', () => {
    // curr per-bucket ratios = 100% and ~1% → mean-of-ratios = 50.5%.
    // Ratio-of-sums = (1+1)/(1+99) = 2%.
    const buckets = [
      { activeMs: 50, cycleMs: 100, n: 5 }, { activeMs: 50, cycleMs: 100, n: 5 }, // prior → 50%
      { activeMs: 1, cycleMs: 1, n: 5 }, { activeMs: 1, cycleMs: 99, n: 5 },       // curr  → 2%
    ].map((b, i) => ({ date: new Date(2024, 0, 1 + i * 7), ...b }));
    const r = computeKpiTrend(buckets, { statKind: 'ratio', goodWhenDown: false, window: 2, minPoolN: 1, flatTol: 1, deltaMode: 'pp' });
    assert.notStrictEqual(r, null);
    closeTo(r.currStat, 2, 1);                             // ratio-of-sums
    assert.ok(Math.abs(r.currStat - 50.5) > 5);            // NOT the mean-of-ratios
    closeTo(r.priorStat, 50, 1);
    // MUTATION: averaging the per-bucket ratios moves currStat to ~50.5%.
  });

  test('drops the trailing partial period BEFORE windowing', () => {
    // 8 clean buckets (prior 10 → current 5); a 9th DIVERGENT partial bucket that
    // would wreck the current window if it leaked in.
    const base = [];
    for (let i = 0; i < 8; i++) base.push({ date: new Date(2024, 0, 1 + i * 7), values: Array(3).fill(i < 4 ? 10 : 5), n: 3 });
    const partialBucket = { date: new Date(2024, 0, 1 + 8 * 7), values: [1000, 1000, 1000], n: 3 };
    const opts = { statKind: 'median', goodWhenDown: true, minPoolN: 8, flatTol: 2, deltaMode: 'pct' };
    const r = {
      withPartial: computeKpiTrend([...base, partialBucket], { ...opts, partial: true }),
      first8: computeKpiTrend(base, { ...opts, partial: false }),
    };
    // Dropping the partial makes the 9-bucket (partial:true) trend identical to the clean first 8.
    assert.strictEqual(r.withPartial.currStat, r.first8.currStat);
    assert.strictEqual(r.withPartial.priorStat, r.first8.priorStat);
    assert.strictEqual(r.withPartial.currStat, 5);   // the divergent partial (1000) was excluded
    // MUTATION: not dropping the partial, or slicing the wrong end (slice(1)), moves currStat off 5.
  });

  test('suppresses a pct trend when the prior window is all zeros (no Infinity%)', () => {
    const mk = (deltaMode) => {
      const buckets = [];
      for (let i = 0; i < 8; i++) buckets.push({ date: new Date(2024, 0, 1 + i * 7), values: Array(3).fill(i < 4 ? 0 : 5), n: 3 });
      return computeKpiTrend(buckets, { statKind: 'median', goodWhenDown: true, minPoolN: 8, flatTol: 0, deltaMode });
    };
    const r = { pct: mk('pct'), pp: mk('pp') };
    assert.strictEqual(r.pct, null);          // prior median 0 under pct → suppressed, no Infinity%
    assert.notStrictEqual(r.pp, null);        // pp keeps the trend (absolute delta is meaningful)
    assert.strictEqual(r.pp.deltaPct, null);  // but the relative % is null
    assert.strictEqual(r.pp.delta, 5);        // the absolute pp delta survives (5 − 0)
    // MUTATION: dropping `if (priorStat === 0) return null` surfaces an Infinity% pct delta.
  });

  test('sentiment inverts with goodWhenDown while direction stays raw', () => {
    const mk = (gwd) => {
      const buckets = [];
      for (let i = 0; i < 8; i++) buckets.push({ date: new Date(2024, 0, 1 + i * 7), values: Array(3).fill(i < 4 ? 10 : 5), n: 3 });
      return computeKpiTrend(buckets, { statKind: 'median', goodWhenDown: gwd, minPoolN: 8, flatTol: 2, deltaMode: 'pct' });
    };
    const both = { down: mk(true), up: mk(false) };
    // The number FELL (10 → 5) in both — direction is the raw sign, unchanged.
    assert.strictEqual(both.down.direction, 'down');
    assert.strictEqual(both.up.direction, 'down');
    // Sentiment flips: falling is GOOD when goodWhenDown, BAD when not.
    assert.strictEqual(both.down.sentiment, 'improving');
    assert.strictEqual(both.up.sentiment, 'regressing');
    // MUTATION: dropping the `goodWhenDown ? !rose : rose` inversion collapses these to one value.
  });

  // A wrong-shape bucket is a programming error, not user data — assert it fails LOUD
  // (a NaN trend would paint a spurious arrow). MUTATION: remove the
  // `assertKpiBucketShape(statKind, b)` call in computeKpiTrend → this returns false (a NaN
  // trend object) instead of throwing → red.
  test('throws on a bucket shape that mismatches statKind (no silent NaN)', () => {
    const threw = (() => {
      // ratio reads activeMs/cycleMs, but these buckets carry the median {values,n} shape.
      const buckets = Array.from({ length: 8 }, (_, i) => ({ date: new Date(2024, 0, i + 1), values: [1, 2, 3], n: 3 }));
      try { computeKpiTrend(buckets, { statKind: 'ratio', minPoolN: 1, deltaMode: 'pp' }); return false; }
      catch (e) { return /statKind 'ratio'/.test(e.message); }
    })();
    assert.strictEqual(threw, true);
  });

  test('does NOT throw on correctly-shaped buckets (control)', () => {
    const result = (() => {
      const buckets = Array.from({ length: 8 }, (_, i) => ({ date: new Date(2024, 0, i + 1), activeMs: 5 * 86400000, cycleMs: 10 * 86400000, n: 3 }));
      try { computeKpiTrend(buckets, { statKind: 'ratio', goodWhenDown: false, minPoolN: 1, deltaMode: 'pp' }); return 'no-throw'; }
      catch (e) { return 'threw:' + e.message; }
    })();
    assert.strictEqual(result, 'no-throw');
  });
});

test('the Lead and Cycle trend pools the 85th percentile and turns at exactly the flat tolerance', () => {
  const weekly = windows => windows.map((values, i) => ({ date: new Date(2024, 0, 1 + i * 7), values, n: values.length }));
  const trendOf = windows => computeKpiTrend(weekly(windows), { statKind: 'p85', goodWhenDown: true, minPoolN: 8, flatTol: 2, deltaMode: 'pct' });
  // Pools 1..8 and 1..6,17,18: 85th percentile at rank 0.85 × 7 = 5.95, so 6 + 0.95 × (7 - 6) and 6 + 0.95 × (17 - 6).
  // Both medians are 4.5, so a median reading would call this flat.
  const regressing = trendOf([[1, 2], [3, 4], [5, 6], [7, 8], [1, 2], [3, 4], [5, 6], [17, 18]]);
  closeTo(regressing.priorStat, 6.95, 9);
  closeTo(regressing.currStat, 16.45, 9);
  assert.strictEqual(regressing.direction, 'up');
  assert.strictEqual(regressing.sentiment, 'regressing');
  const constantPools = (prior, curr) => trendOf([...Array(4).fill([prior, prior]), ...Array(4).fill([curr, curr])]);
  assert.strictEqual(constantPools(100, 102).direction, 'up');
  assert.strictEqual(constantPools(100, 101).direction, 'flat');
});

// ── Layer 1b: computeKpiTrend statKind 'level' — the WIP STOCK trend ─
// WIP is a level, not a per-completion flow: each bucket carries {wipMs, periodMs}
// and the window statistic is the time-weighted average level ΣwipMs/ΣperiodMs.
// goodWhenDown:null → NEUTRAL (a stock has no good-direction; the arrow still moves);
// deltaMode:'abs' → raw item-count delta with NO divide-by-zero suppression.
describe("computeKpiTrend — WIP 'level' stock trend", () => {
  // nBuckets on a weekly grid; prior window flat at priorLvl, current at currLvl.
  // Each bucket: periodMs = 7 days, wipMs = level × periodMs (so the per-bucket avg
  // level == level), and n is COUPLED to occupancy (n=0 when the level is 0) — exactly
  // as buildWipLevelBuckets emits it, so the drain-to-zero shape is realistic.
  function levelTrend(nBuckets, currLvl, priorLvl, opts = {}) {
    const WEEK = 7 * 86400000;
    const buckets = [];
    for (let i = 0; i < nBuckets; i++) {
      const lvl = i < nBuckets / 2 ? priorLvl : currLvl;
      buckets.push({ date: new Date(2024, 0, 1 + i * 7), wipMs: lvl * WEEK, periodMs: WEEK, n: lvl > 0 ? 2 : 0 });
    }
    return computeKpiTrend(buckets, { statKind: 'level', goodWhenDown: null, flatTol: 0.5, deltaMode: 'abs', ...opts });
  }

  test('rising WIP reads as a NEUTRAL trend with a raw ↑ arrow (no green/red verdict)', () => {
    const t = levelTrend(8, 5, 2); // prior avg 2 → current avg 5
    assert.notStrictEqual(t, null);
    assert.strictEqual(t.direction, 'up');          // 2 → 5 rose
    assert.strictEqual(t.sentiment, 'neutral');     // goodWhenDown:null → never improving/regressing
    assert.strictEqual(t.deltaMode, 'abs');
    closeTo(t.delta, 3, 5);                         // raw item-count delta
    // MUTATION: removing the `goodWhenDown === null → 'neutral'` branch makes this 'regressing'/'improving'.
  });

  test("level statistic is ratio-of-sums (ΣwipMs/ΣperiodMs), not a mean of per-bucket levels", () => {
    // current window (window:2): one long high-occupancy period + one tiny empty one.
    //   mean-of-levels = (1 + 0)/2 = 0.5 ; ratio-of-sums = (100+0)/(100+1) ≈ 0.99.
    const buckets = [
      { date: new Date(2024, 0, 1), wipMs: 50, periodMs: 100, n: 2 },  // prior → 0.5
      { date: new Date(2024, 0, 8), wipMs: 50, periodMs: 100, n: 2 },  // prior → 0.5
      { date: new Date(2024, 0, 15), wipMs: 100, periodMs: 100, n: 2 }, // curr → 1.0
      { date: new Date(2024, 0, 22), wipMs: 0, periodMs: 1, n: 0 },     // curr → 0.0 (tiny empty period: n=0)
    ];
    const r = computeKpiTrend(buckets, { statKind: 'level', goodWhenDown: null, window: 2, minPoolN: 1, flatTol: 0, deltaMode: 'abs' });
    assert.notStrictEqual(r, null);
    closeTo(r.currStat, 100 / 101, 3);                     // ratio-of-sums ≈ 0.99
    assert.ok(Math.abs(r.currStat - 0.5) > 0.4);           // NOT the mean-of-levels (0.5)
    // MUTATION: averaging per-bucket levels moves currStat to 0.5.
  });

  test('suppresses below the 2×window bucket floor (3 buckets, window 2 → null)', () => {
    const t = levelTrend(3, 5, 2, { window: 2 });
    assert.strictEqual(t, null);
    // MUTATION: lowering the `b.length < 2*window` floor lets 3 buckets through.
  });

  test('all-zero WIP on both sides → null (a flat-at-zero line is a non-signal)', () => {
    const t = levelTrend(8, 0, 0);
    assert.strictEqual(t, null);
    // MUTATION: removing `if (currStat === 0 && priorStat === 0) return null` returns a flat trend.
  });

  test("'abs' deltaMode survives a zero prior window (no divide-by-zero suppression)", () => {
    const t = levelTrend(8, 4, 0); // prior 0 → current 4
    assert.notStrictEqual(t, null);            // unlike 'pct', abs keeps the absolute move
    closeTo(t.delta, 4, 5);
    assert.strictEqual(t.deltaPct, null);      // relative % undefined from a zero base
    assert.strictEqual(t.direction, 'up');
    assert.strictEqual(t.sentiment, 'neutral');
    // MUTATION: routing 'abs' through the 'pct' branch (priorStat===0 → null) suppresses this.
  });

  test('WIP draining to ~0 in the current window STILL renders a trend (the key actionable signal)', () => {
    // The single most actionable WIP move — the board emptying out — has current-window
    // occupancy n=0. A stock must NOT gate that away as "no evidence" (the bug a naive
    // pooled-items gate would cause); period coverage + a healthy prior is the evidence.
    const t = levelTrend(8, 0, 5); // prior avg 5 → current avg 0 (drained)
    assert.notStrictEqual(t, null);
    assert.strictEqual(t.direction, 'down');
    assert.strictEqual(t.sentiment, 'neutral');
    closeTo(t.currStat, 0, 5);
    closeTo(t.priorStat, 5, 5);
    closeTo(t.delta, -5, 5);
    // MUTATION: re-adding a current-side `currN < minPoolN` gate to the 'level' branch suppresses this → null.
  });
});

// ── computeKpiTrend statKind 'share' (count share) — failure-demand intake ────
describe("computeKpiTrend — statKind 'share' (count share)", () => {
  // 4 prior buckets at 1/10 (10%), 4 current at 5/10 (50%) → ratio-of-sums per window.
  function shareBuckets(prior, curr) {
    const mk = (b, i) => ({ date: new Date(2024, 0, 1 + i * 7), ...b });
    return [
      mk(prior, 0), mk(prior, 1), mk(prior, 2), mk(prior, 3),
      mk(curr, 4), mk(curr, 5), mk(curr, 6), mk(curr, 7),
    ];
  }

  test('share is Σnum/Σden·100 per window; pp delta + regressing sentiment (golden)', () => {
    const r = computeKpiTrend(
      shareBuckets({ num: 1, den: 10, n: 10 }, { num: 5, den: 10, n: 10 }),
      { statKind: 'share', goodWhenDown: true, deltaMode: 'pp', minPoolN: 8, flatTol: 2 });
    assert.notStrictEqual(r, null);
    closeTo(r.currStat, 50, 6);     // (5+5+5+5)/(10+10+10+10)·100
    closeTo(r.priorStat, 10, 6);    // (1+1+1+1)/40·100
    closeTo(r.delta, 40, 6);        // pp delta
    assert.strictEqual(r.direction, 'up');
    assert.strictEqual(r.sentiment, 'regressing');    // goodWhenDown:true → rising share is bad
    assert.strictEqual(r.currN, 40);                  // Σn = intake evidence
    assert.strictEqual(r.priorN, 40);
    // sparkBuckets carry the per-bucket share (proves the 'share' spark branch is live).
    closeTo(r.sparkBuckets[0].stat, 10, 6);
    closeTo(r.sparkBuckets[4].stat, 50, 6);
    // MUTATION: averaging per-bucket shares, or dropping the 'share' branch, moves currStat off 50.
  });

  test('share is ratio-of-sums per window, not a mean of per-bucket shares', () => {
    // curr per-bucket shares = 100% and ~1.01% → mean-of-shares = 50.5%.
    // ratio-of-sums = (1+1)/(1+99)·100 = 2%. (Mirrors the FE 'ratio' distinguishing test.)
    const buckets = [
      { num: 1, den: 2, n: 5 }, { num: 1, den: 2, n: 5 },   // prior → 50%
      { num: 1, den: 1, n: 5 }, { num: 1, den: 99, n: 5 },  // curr  → 2% (ratio-of-sums)
    ].map((b, i) => ({ date: new Date(2024, 0, 1 + i * 7), ...b }));
    const r = computeKpiTrend(buckets, { statKind: 'share', goodWhenDown: true, window: 2, minPoolN: 1, flatTol: 1, deltaMode: 'pp' });
    assert.notStrictEqual(r, null);
    closeTo(r.currStat, 2, 1);                              // ratio-of-sums
    assert.ok(Math.abs(r.currStat - 50.5) > 5);             // NOT the mean-of-shares
    closeTo(r.priorStat, 50, 1);
    // MUTATION: averaging the per-bucket shares moves currStat to ~50.5%.
  });

  test('a zero-denominator window returns null (divide-by-zero guard, mirrors ratio)', () => {
    // n (evidence) ≥ minPoolN on both sides, but the current window has Σden = 0 — only
    // the `sd <= 0` guard can stop the 0/0. (The detector never emits n≠den, but the
    // shared engine must guard it, exactly as the 'ratio' branch guards Σcycle ≤ 0.)
    const r = computeKpiTrend(
      shareBuckets({ num: 1, den: 10, n: 10 }, { num: 0, den: 0, n: 10 }),
      { statKind: 'share', goodWhenDown: true, deltaMode: 'pp', minPoolN: 8, flatTol: 2 });
    assert.strictEqual(r, null);
    // MUTATION: dropping `if (sd <= 0 || pd <= 0) return null` yields a NaN currStat, not null.
  });

  test('below minPoolN evidence on a side → null', () => {
    const r = computeKpiTrend(
      shareBuckets({ num: 0, den: 1, n: 1 }, { num: 1, den: 1, n: 1 }), // 4 pooled per side
      { statKind: 'share', goodWhenDown: true, deltaMode: 'pp', minPoolN: 8, flatTol: 2 });
    assert.strictEqual(r, null);
    // MUTATION: removing the `currN < minPoolN || priorN < minPoolN` guard → not null.
  });
});

// ── Layer 2: formatKpiTrend renderer mapping (the backwards-colour guard) ───
describe('formatKpiTrend — direction drives the arrow, no verdict colour', () => {
  // The caption is SafeHtml markup; compare its string form.
  const plainCopy = copy => ({ context: copy.context, caption: String(copy.caption) });

  test('an improving down-is-good metric keeps its ↓ arrow in the plain delta span', () => {
    const copy = formatKpiTrend({ direction: 'down', sentiment: 'improving', delta: -2, deltaPct: -18, deltaMode: 'pct', window: 4 }, 'week');
    assert.deepStrictEqual(plainCopy(copy), {
      context: '↓ 18% vs prior 4 days',
      caption: '<span class="delta">↓18%</span>',
    });
    // MUTATION: re-emitting a sentiment class on the span (`delta good`) fails this.
  });

  test('a regressing metric keeps its ↑ arrow in the same plain delta span', () => {
    const copy = formatKpiTrend({ direction: 'up', sentiment: 'regressing', delta: 3, deltaPct: 40, deltaMode: 'pct', window: 4 }, 'week');
    assert.deepStrictEqual(plainCopy(copy), {
      context: '↑ 40% vs prior 4 days',
      caption: '<span class="delta">↑40%</span>',
    });
  });

  test('percentage-point (FE) and flat formatting', () => {
    const { pp, flat } = {
      pp: formatKpiTrend({ direction: 'up', sentiment: 'improving', delta: 4.1, deltaPct: 22, deltaMode: 'pp', window: 4 }, 'week'),
      flat: formatKpiTrend({ direction: 'flat', sentiment: 'flat', delta: 0.3, deltaPct: 1, deltaMode: 'pct', window: 4 }, 'week'),
    };
    assert.deepStrictEqual(plainCopy(pp), { context: '↑ 4.1pp vs prior 4 days', caption: '<span class="delta">↑4.1pp</span>' });
    assert.deepStrictEqual(plainCopy(flat), { context: 'flat vs prior 4 days', caption: '<span class="delta">flat</span>' });
  });

  test('WIP trend keeps its raw comparison in full context', () => {
    const copy = formatKpiTrend({ direction: 'up', sentiment: 'neutral', delta: 2.1, deltaPct: null, deltaMode: 'abs', window: 4 }, 'week');
    assert.strictEqual(copy.context, '↑ 2.1 vs prior 4 days');
    // MUTATION: dropping the deltaMode 'abs' branch formats this as `NaN%` (deltaPct is null).
  });

  test('returns empty context and caption when the trend is suppressed (null)', () => {
    const copy = formatKpiTrend(null, 'week');
    assert.deepStrictEqual(plainCopy(copy), { context: '', caption: '' });
    // The tile then keeps just its denom — no fabricated arrow.
  });

  test('kpi trend copy names the window in days', () => {
    // Every comparison window is a count of days, whatever the Throughput period: 14 → "vs prior 14 days".
    const copy = formatKpiTrend({ direction: 'flat', sentiment: 'flat', delta: 0, deltaPct: 0, deltaMode: 'pct', window: 14 }, 'week');
    assert.deepStrictEqual(plainCopy(copy), { context: 'flat vs prior 14 days', caption: '<span class="delta">flat</span>' });
  });
});

// ── Layer 7: wipInFlightSpans — the 3-rung active|wait membership (WIP f/u) ────
// The per-item occupancy spans that feed the WIP level series. Pure logic over a
// synthetic row + the category map, so the rung selection and — critically — the
// To-Do/backlog EXCLUSION are pinned deterministically.
describe('wipInFlightSpans — active|wait occupancy, To-Do excluded', () => {
  test('rung 1 (transition): keeps only active|wait intervals; To-Do, Done and null spans excluded', () => {
    const state = freshState();
    state.statusCategoriesById = { Backlog: 'todo', 'In Progress': 'active', Review: 'wait', Done: 'done' };
    const row = { flow: { intervals: [
      { status: 'Backlog', start: 0, end: 100 },        // todo — excluded
      { status: 'In Progress', start: 100, end: 300 },  // active — kept
      { status: null, start: 300, end: 320 },           // untracked — excluded
      { status: 'Review', start: 320, end: 400 },       // wait — kept
      { status: 'Done', start: 400, end: 400 },         // done — excluded
    ] } };
    const spans = plain(wipInFlightSpans(row));
    assert.deepStrictEqual(spans, [[100, 300], [320, 400]]);
    // The backlog span [0,100] is ABSENT — the exact anti-pattern (counting To-Do,
    // like the CFD's created−done band) the WIP series must avoid.
    // MUTATION: including the 'todo'/null category in the filter adds [0,100] (and [300,320]) → fails.
  });

  test('a snapshot row yields NO span — WIP-over-time is transition-only', () => {
    const state = freshState();
    state.inputFormat = 'snapshot';
    state.statusCategoriesById = { '1': 'todo', '2': 'active' };
    // Even a clearly-committed [CHART] row (To-Do + active time in status) gets no
    // span: a snapshot can't honestly place CURRENT WIP on the timeline, so no
    // [CHART] estimate rung is used (it under-counts fresh WIP).
    const row = { created: new Date(Date.UTC(2025, 0, 1)), statusCategory: 'In Progress', timeInStatus: { '1': 3 * 86400000, '2': 5 * 86400000 } };
    const spans = plain(wipInFlightSpans(row));
    assert.deepStrictEqual(spans, []);
    // MUTATION: re-adding a [CHART]/timeInStatus rung makes this non-empty.
  });

  test('a row with no transition timeline at all → no span', () => {
    const state = freshState();
    state.inputFormat = 'snapshot';
    const row = { created: new Date(Date.UTC(2025, 0, 1)), statusCategory: 'In Progress' };
    const spans = plain(wipInFlightSpans(row));
    assert.deepStrictEqual(spans, []);
  });
});
