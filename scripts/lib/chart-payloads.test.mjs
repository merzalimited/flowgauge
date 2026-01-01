import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

process.env.TZ = 'Europe/London';

// pctHex (06b) only colours the bands; none of these cases asserts a colour, so it is stubbed.
const source = ['02d-percentiles', '19b-chart-payloads']
  .map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { buildScatterOverlays } = vm.runInNewContext(
  `const pctHex = () => '#000000';\n${source}\n;({ buildScatterOverlays })`,
);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const run = (fn, ...args) => structuredClone(fn(...args));
// Playwright's toBeCloseTo(x, n): the difference is under 10 ** -n / 2.
const closeTo = (actual, expected, digits = 2) => assert.ok(Math.abs(actual - expected) < 10 ** -digits / 2, `${actual} is not close to ${expected}`);
const notCloseTo = (actual, expected, digits = 2) => assert.ok(!(Math.abs(actual - expected) < 10 ** -digits / 2), `${actual} is close to ${expected}`);

// ── breakdown scatter overlays (wiring: tests/breakdown-overlays.spec.ts) ─────
// buildScatterOverlays is the pure, script-scope core shared by the Lead and
// Cycle scatters (one copy, so the two cannot diverge). The scatter ALWAYS draws ONE pooled overlay
// (50/70/85/95 bands over the visible selection) — matching the
// histogram and "breakdown by none" — with NO per-type legend (to read one type's
// percentiles you select just that type). These tests pin: the pooled bands equal
// the pooled percentiles over the whole selection, and the overlay never carries a
// per-type legend.
describe('Breakdown scatter overlays', () => {
  // INDEPENDENT percentile — a re-implementation of the code's linear-interpolation
  // quantile (idx = (p/100)*(n-1)), kept HERE in the test on purpose. The mutation we
  // mutation-prove against lives in the band-value assignment inside buildScatterOverlays;
  // re-calling the page's percentile()/percentiles() (which the production path also
  // calls) would make the band-value<->percentile assertion vacuous — both sides would
  // move together. So expected values come from this in-test computation, not the SUT.
  const pctile = (vals, p) => {
    const s = [...vals].sort((a, b) => a - b);
    const idx = (p / 100) * (s.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
  };

  test('unsplit → one aggregate overlay, monotonic 50/70/85/95 bands', () => {
    const YS = [5, 10, 15, 20, 25, 30, 40, 60, 80, 120];
    const D = (d) => new Date(Date.UTC(2025, 0, d));
    const pts = YS.map((y, i) => ({ x: D(i + 1), y }));
    const r = run(buildScatterOverlays, [{ key: '__all', points: pts }]);
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].aggregate, true);
    assert.deepStrictEqual(r[0].bands.map(b => b.p), [50, 70, 85, 95]);
    const v = r[0].bands.map(b => b.val);
    // Each band's VALUE is the corresponding percentile of the input — computed
    // independently above. This pins the band<->percentile correspondence (the 85th
    // line shows the 85th-pct value), not just that the four numbers ascend. For
    // [5,10,15,20,25,30,40,60,80,120]: 50th=27.5, 70th=46, 85th=73, 95th=102.
    const [e50, e70, e85, e95] = [pctile(YS, 50), pctile(YS, 70), pctile(YS, 85), pctile(YS, 95)];
    closeTo(e50, 27.5, 9);   // anchor the hand-computed answers
    closeTo(e70, 46, 9);
    closeTo(e85, 73, 9);
    closeTo(e95, 102, 9);
    closeTo(v[0], e50, 9);   // 50th band == 50th pctile
    closeTo(v[1], e70, 9);   // 70th band == 70th pctile
    closeTo(v[2], e85, 9);   // 85th band == 85th pctile (mutation: would read 27.5)
    closeTo(v[3], e95, 9);   // 95th band == 95th pctile
    // Still strictly ordered — distinct percentiles of a strictly-increasing input,
    // so a mutated duplicate slot (no longer strict somewhere) is caught here too.
    assert.ok(v[0] < v[1]);    // 50th < 70th (strict)
    assert.ok(v[1] < v[2]);    // 70th < 85th (strict)
    assert.ok(v[2] < v[3]);    // 85th < 95th (strict)
  });

  test('split (2+ groups) → still ONE pooled overlay over the whole selection, NO per-type legend', () => {
    const D = (d) => new Date(Date.UTC(2025, 0, d));
    const big = Array.from({ length: 12 }, (_, i) => ({ x: D(i + 1), y: (i + 1) * 2 }));
    const small = [{ x: D(1), y: 5 }, { x: D(2), y: 9 }];
    const r = run(buildScatterOverlays, [
      { key: 'Story', label: 'Story', color: '#aaa', points: big },
      { key: 'Bug', label: 'Bug', color: '#bbb', points: small },
    ]);
    // ONE pooled overlay (not per-group): 50/70/85/95 bands over BOTH groups.
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].aggregate, true);
    assert.deepStrictEqual(r[0].bands.map(b => b.p), [50, 70, 85, 95]);
    // No per-type legend — it just duplicated the chips above and ate the gutter.
    assert.strictEqual(r[0].legend, undefined);
  });

  // Value pin that isn't vacuous: the drawn bands are the POOLED percentiles over
  // the WHOLE selection (per-group bands would instead show ONE group's values). Expected
  // values come from the in-test `pctile`, independent of the SUT's own percentiles().
  test('split → the drawn bands are the POOLED percentiles over the whole selection', () => {
    const DAY_MS = 86400000;
    const STORY_YS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    const OTHER_YS = [5, 6, 7, 8, 9, 10, 11, 12];
    const base = Date.UTC(2025, 0, 1);
    const big = STORY_YS.map((y, i) => ({ x: new Date(base + i * DAY_MS), y }));
    const other = OTHER_YS.map((y, i) => ({ x: new Date(base + i * DAY_MS), y }));
    const r = run(buildScatterOverlays, [
      { key: 'Story', label: 'Story', color: '#aaa', points: big },
      { key: 'Task', label: 'Task', color: '#ccc', points: other },
    ]);

    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].aggregate, true);
    assert.strictEqual(r[0].legend, undefined);   // no per-type legend

    // The drawn bands are the POOLED percentiles over BOTH groups (per-group bands would
    // instead show Story-only values). Hand-computed over the union, distinct slots.
    const pooled = [...STORY_YS, ...OTHER_YS];
    const e50 = pctile(pooled, 50), e70 = pctile(pooled, 70), e85 = pctile(pooled, 85), e95 = pctile(pooled, 95);
    notCloseTo(e50, e85, 6);   // the slots are distinguishable
    closeTo(r[0].bands[0].val, e50, 9);   // 50th band == pooled 50th
    closeTo(r[0].bands[1].val, e70, 9);   // 70th band == pooled 70th
    closeTo(r[0].bands[2].val, e85, 9);   // 85th band == pooled 85th (mutation: 50th->85th slot caught)
    closeTo(r[0].bands[3].val, e95, 9);   // 95th band == pooled 95th
    assert.ok(r[0].bands[0].val < r[0].bands[1].val);
    assert.ok(r[0].bands[1].val < r[0].bands[2].val);
    assert.ok(r[0].bands[2].val < r[0].bands[3].val);
  });

  // Multi-label dedupe. A Label breakdown is many-to-many: a 2-label item appears
  // in BOTH its labels' groups, so a naive flatMap would weight it once PER label in the pooled
  // bands. The histogram already dedupes by row._idx (visibleBreakdownValues); the
  // scatter bands must read the SAME population. We pass two groups that SHARE rows _idx 3 & 4
  // and pin the bands to the DEDUPED percentiles — not the double-counted concat.
  test('shared (multi-label) points are deduped by row._idx in the pooled bands', () => {
    const A = [[0, 10], [1, 20], [2, 30], [3, 40], [4, 50]];
    const B = [[3, 40], [4, 50], [5, 60], [6, 70]];   // _idx 3 & 4 SHARED with A (a 2-label item)
    const D = (d) => new Date(Date.UTC(2025, 0, d + 1));
    const mk = (arr) => arr.map(([idx, y]) => ({ x: D(idx), y, row: { _idx: idx } }));
    const r = run(buildScatterOverlays, [
      { key: 'a', label: 'a', color: '#aaa', points: mk(A) },
      { key: 'b', label: 'b', color: '#bbb', points: mk(B) },
    ]);

    // Unique-by-_idx union (first-wins): _idx 0..6 → [10,20,30,40,50,60,70].
    const deduped = [10, 20, 30, 40, 50, 60, 70];
    // The double-counted concat (the bug): 40 & 50 appear twice.
    const concat = [10, 20, 30, 40, 50, 40, 50, 60, 70];
    const bands = r[0].bands.map(b => b.val);
    // Every band equals the DEDUPED percentile.
    [50, 70, 85, 95].forEach((p, i) => closeTo(bands[i], pctile(deduped, p), 9));
    // Mutation-proof: removing the dedupe makes the bands match `concat`, which DIFFERS at the
    // 70th (deduped 52 vs concat 50). Pin that the populations are distinguishable AND the band
    // tracks the deduped one — reverting `pts` to the naive flatMap turns bands[1] into 50 → red.
    notCloseTo(pctile(deduped, 70), pctile(concat, 70), 6);
    notCloseTo(bands[1], pctile(concat, 70), 6);
  });
});
