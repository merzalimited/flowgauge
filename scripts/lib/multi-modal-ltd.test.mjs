import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// ── AI Flow Coach — Layer-1 detector `multiModalLTD` ───────
// Counterpart of tests/multi-modal-ltd.spec.ts; the one test that stays in the browser there
// (the rows wrapper's heavy-tail end-to-end test) is copied here unchanged.
//
// A pure SHAPE read of the whole lead-time distribution (NOT a trend like the two
// sibling detectors). It flags two distinct pathologies the canon (Vacanti/AA "Lead
// Time Distributions") teaches to read off the histogram, each routed to its own move:
//   • BIMODAL (>=2 humps + a real valley) -> "you are mixing populations: split by type"
//   • HEAVY-TAIL (one hump, a FEW items far past the body) -> "chase the variability"
// primary='bimodal' takes precedence (disaggregate before hunting special-cause).
//
// Two structural correctness points proven below:
//   • The right-skew guard is STRUCTURAL: a smoothed monotone-non-increasing histogram has
//     exactly one local max -> bimodal can NEVER fire on a healthy right-skewed LTD (case A).
//   • Heavy-tail needs the THIRD (concentration) gate: ratio AND share rise together on
//     ordinary fat skew, so only tailCountFrac discriminates the "few items dominate" case
//     (C fires) from broad fat skew (D stays null — the dedicated mutation proof of the gate).
//
// All goldens are HAND-COMPUTED against the real percentile/computeAdaptiveHistogram and
// mutation-proven (a broken src line turns a NAMED assertion red — see the // MUTATION notes).
// The pure core detectMultiModalShape(values) is driven directly (the hand-goldenable bar);
// the wrapper tests confirm the rows->getLeadTimeSeries->core wiring end-to-end.

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02d-percentiles.js', 'script/02e-completion-reopen.js',
  'script/02f-date-calculations.js', 'script/02g-workflow-classification.js',
  'script/02h-normalized-issues.js', 'script/02i-duration-calculations.js', 'script/02l-duration-display.js',
  'script/04-csv-parsing.js', 'script/04b-work-item-types.js', 'script/05-filtering.js', 'script/05b-throughput-pool.js',
  'script/06-metrics.js', 'script/06a-metric-results.js', 'script/07-breakdown.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const context = vm.createContext({ state: {} });
vm.runInContext(sources, context);
const { detectMultiModalShape, computeMultiModalLTD } = vm.runInContext(
  '({ detectMultiModalShape, computeMultiModalLTD })', context);

// A fresh page per browser test meant a fresh `state`; each wrapper test below starts from the default fields the
// lead-time resolvers read (the page's defaults are an empty map and list).
const freshState = () => { context.state = { statusCategoriesById: {}, rows: [] }; return context.state; };
const plain = value => structuredClone(value);

function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} should be close to ${expected}`);
}

const rep = (v, k) => Array(k).fill(v);
const shape = values => plain(detectMultiModalShape(values));

// ── Golden inputs (exact, deterministic; see the per-case hand computation) ───
// A — clean right-skewed unimodal: monotone-decaying counts, n=45. THE #1 false-positive trap.
const A = [...rep(1, 10), ...rep(2, 8), ...rep(3, 6), ...rep(4, 5), ...rep(5, 4), ...rep(6, 3),
  ...rep(7, 2), ...rep(8, 2), ...rep(9, 1), ...rep(10, 1), ...rep(11, 1), ...rep(12, 1), ...rep(13, 1)];
// B — clean well-separated bimodal (tent clusters at 3 and 23, empty gap 5..21), n=44.
const B = [...rep(2, 6), ...rep(3, 10), ...rep(4, 6), ...rep(22, 6), ...rep(23, 10), ...rep(24, 6)];
// C — heavy-tailed unimodal, a FEW dominant outliers (35@4d + 5@60d), n=40.
const C = [...rep(4, 35), ...rep(60, 5)];
// D — broad fatter-than-exponential skew (mass SPREAD across many tail items), n=60.
const D = [...rep(2, 30), ...rep(6, 12), ...rep(12, 8), ...rep(22, 6), ...rep(40, 4)];
// E — trimodal (tent clusters at 2, 12, 24), n=42.
const E = [...rep(1, 4), ...rep(2, 6), ...rep(3, 4), ...rep(11, 4), ...rep(12, 6), ...rep(13, 4),
  ...rep(23, 4), ...rep(24, 6), ...rep(25, 4)];
// F — minN boundary: SAME clearly-bimodal shape at n=39 (null) vs n=40 (fires).
const F40 = [...rep(2, 5), ...rep(3, 10), ...rep(4, 5), ...rep(12, 5), ...rep(13, 10), ...rep(14, 5)];
const F39 = [...rep(2, 5), ...rep(3, 10), ...rep(4, 5), ...rep(12, 5), ...rep(13, 9), ...rep(14, 5)];
// G — single-fluke tail (39@5d + 1@200d), n=40.
const G = [...rep(5, 39), 200];
// M — masking trimodal: two TALL humps (bins ~2 and ~12) with a MEDIUM hump on a raised floor
// between them, + 2@20 to lift visibleMax so no hump clips. The medium hump raises both ADJACENT
// valleys above valleyFrac; only the well-separated OUTER pair has a real deep valley. Fires under
// all-pairs; would be MISSED by adjacent-only pairing.
const M = [...rep(1, 10), ...rep(2, 7), ...rep(3, 4), ...rep(4, 4), ...rep(5, 4), ...rep(6, 5),
  ...rep(7, 5), ...rep(8, 5), ...rep(9, 4), ...rep(10, 4), ...rep(11, 4), ...rep(12, 7), ...rep(13, 10), ...rep(20, 2)];
// I — BOTH pathologies fire: a bimodal body (humps ~3 and ~23, median in the gap) PLUS a few
// extreme outliers (5@150) that clear the heavy-tail gates. Proves primary='bimodal' precedence.
const I = [...rep(2, 7), ...rep(3, 11), ...rep(4, 7), ...rep(22, 6), ...rep(23, 8), ...rep(24, 6), ...rep(150, 5)];
// NEAR — a right-skewed body + a real secondary cluster (14@45d) that lands in the LAST VISIBLE bin
// (just below visibleMax, NOT overflow). Pins the right=-Infinity endpoint: a genuine high-lead-time
// CLUSTER reads as a 2nd population (bimodal), and the concentration gate correctly keeps it OUT of
// heavy-tail (a cluster is too many items to be "a few dominating outliers").
const NEAR = [...rep(2, 20), ...rep(5, 12), ...rep(9, 8), ...rep(14, 5), ...rep(20, 3), ...rep(45, 14)];

describe('detectMultiModalShape — the pure shape core', () => {
  test('A: clean right-skewed unimodal does NOT fire (structural right-skew guard)', () => {
    // binSize=1; smoothed counts are monotone non-increasing after the bin-0 ramp -> exactly ONE
    // local max (bin2) -> zero peak-pairs -> bimodal=false INDEPENDENT of every threshold.
    // Heavy-tail: p50=3, p95=10.8 -> tailRatio=3.6 < 7.0 -> false. Neither fires -> null.
    assert.strictEqual(shape(A), null);
    // MUTATION (structural guard): mishandle the monotone case and a healthy right-skew false-fires bimodal.
  });

  test('B: clean well-separated bimodal FIRES (peaks at 3 and 23)', () => {
    const r = shape(B);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.fires, true);
    assert.strictEqual(r.primary, 'bimodal');
    assert.strictEqual(r.bimodal.is, true);
    assert.strictEqual(r.bimodal.modeCount, 2);
    assert.deepStrictEqual(r.bimodal.peakDays, [3, 23]);   // tent-cluster smoothed peaks (lower-bound days)
    closeTo(r.bimodal.antimodeDepthRatio, 0, 6); // empty gap between clusters -> antimode 0
    assert.strictEqual(r.heavyTail.is, false);
    closeTo(r.p50, 13, 6);              // median lands in the empty gap (the bimodal artifact)
    // B proves POSITIVE detection + peak tracing (two well-separated clusters register as two modes
    // at the right bins). The valley GATE's rejecting job (a shallow valley must NOT fire) is proven
    // by M's contrast and D's null, not here — B's gap is empty so it fires under any valley rule.
    // MUTATION: a wrong peak-bin trace or dropped precedence flips peakDays / primary here.
  });

  test('C: few dominant outliers FIRE heavy-tail (NOT bimodal)', () => {
    const r = shape(C);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.fires, true);
    assert.strictEqual(r.primary, 'heavy-tail');
    assert.strictEqual(r.bimodal.is, false);              // the 5@60 land in the dropped overflow bin -> single peak
    assert.strictEqual(r.bimodal.modeCount, 1);           // not-fired branch reports ONE effective mode, never kept.length
    assert.strictEqual(r.p50, 4); assert.strictEqual(r.p85, 4); assert.strictEqual(r.p95, 60); // the 50/85/95 ladder is carried
    assert.strictEqual(r.heavyTail.is, true);
    closeTo(r.heavyTail.tailRatio, 15, 6);          // p95/p50 = 60/4
    closeTo(r.heavyTail.tailShare, 300 / 440, 6);   // 0.6818 — mass beyond 3*median=12
    assert.strictEqual(r.heavyTail.tailCount, 5);
    closeTo(r.heavyTail.tailCountFrac, 0.125, 6);   // 5/40 <= 0.15 (the FEW)
    assert.strictEqual(r.heavyTail.threshold, 12);                    // 3 * p50(4)
    // MUTATION: loosen ratioGate/shareGate past the fat-tail boundary and the gate stops discriminating.
  });

  test('D: broad fat-skew does NOT fire — the tail-concentration gate is the ONLY thing holding it', () => {
    // p50=4 -> threshold=12; tail (v>12) = 6@22 + 4@40 = 10 items: tailRatio=10 (>=7), tailShare=0.5615
    // (>=0.55), tailCount=10 (>=2) ALL PASS — only tailCountFrac=10/60=0.1667 > TAIL_CONC_MAX(0.15) blocks.
    assert.strictEqual(shape(D), null);
    // MUTATION: delete or raise TAIL_CONC_MAX past 0.167 and D flips to fires=true — a healthy-but-variable
    // board false-flagged. This case exists solely to keep that gate honest.
  });

  test('E: trimodal FIRES bimodal and reports ALL THREE peaks (copy honesty)', () => {
    const r = shape(E);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.primary, 'bimodal');
    assert.strictEqual(r.bimodal.is, true);
    assert.strictEqual(r.bimodal.modeCount, 3);
    assert.deepStrictEqual(r.bimodal.peakDays, [2, 12, 24]);
    // MUTATION: a first-pair-only peakDays drops the 3rd cluster -> peakDays=[2,12] turns this red.
  });

  test('F: minN boundary — same bimodal shape is null at n=39, fires at n=40', () => {
    assert.strictEqual(shape(F39), null);     // length 39 < minN before any shape math
    const r = shape(F40);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.primary, 'bimodal');
    assert.deepStrictEqual(r.bimodal.peakDays, [3, 13]);
    // MUTATION: change minN from 40 and exactly one of the two runs flips.
  });

  test('G: a single fluke outlier does NOT fire (minTailItems floor)', () => {
    // p50=5 -> threshold=15; only the lone 200 exceeds it -> tailCount=1 < minTailItems(2) despite a huge
    // ratio. bimodal=false (the 200 is in the overflow bin). -> null.
    assert.strictEqual(shape(G), null);
    // MUTATION: drop the minTailItems floor and one fluke item fires the detector.
  });

  test('M: a tall-medium-tall trimodal FIRES via all-pairs (adjacent-only pairing would miss it)', () => {
    // The medium middle hump raises BOTH adjacent valleys above valleyFrac; only the well-separated
    // outer pair has a real deep valley. Comparing ALL kept-peak pairs catches it; comparing only
    // CONSECUTIVE kept peaks returns is:false (the masking false-negative the review found).
    const r = shape(M);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.primary, 'bimodal');
    assert.strictEqual(r.bimodal.is, true);
    assert.strictEqual(r.bimodal.modeCount, 2);
    assert.deepStrictEqual(r.bimodal.peakDays, [2, 12]);   // the two TALL humps (the medium one is not a kept mode pair)
    closeTo(r.bimodal.antimodeDepthRatio, 4 / 7, 6);
    // MUTATION: revert the pair loop to adjacent-only (kept[p], kept[p+1]) and M returns null.
  });

  test('I: when BOTH pathologies fire, primary is bimodal (disaggregate before special-cause)', () => {
    // A bimodal body PLUS a few extreme outliers (5@150) that independently clear the heavy-tail
    // gates. The precedence rule routes to "split by type", not "hunt special-cause".
    const r = shape(I);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.bimodal.is, true);               // both sub-detectors fire...
    assert.strictEqual(r.heavyTail.is, true);
    assert.strictEqual(r.primary, 'bimodal');             // ...and bimodal wins
    assert.strictEqual(r.heavyTail.tailCount, 5);
    closeTo(r.heavyTail.tailCountFrac, 0.1, 6);
    // MUTATION: flip the `bimodal.is ? 'bimodal' : 'heavy-tail'` ternary and primary becomes 'heavy-tail'.
  });

  test('NEAR: a real secondary cluster in the LAST visible bin fires bimodal, not heavy-tail', () => {
    // The 14@45d cluster lands in the last visible bin (just below visibleMax, NOT overflow), so the
    // right=-Infinity endpoint lets it register as a mode and pair with the main body -> bimodal. And
    // it must NOT read as heavy-tail: a CLUSTER carries too many items for the concentration gate
    // ("a few dominating outliers"), so this also pins that a 2nd population is split, not chased.
    const r = shape(NEAR);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.primary, 'bimodal');
    assert.strictEqual(r.bimodal.is, true);
    assert.deepStrictEqual(r.bimodal.peakDays, [2, 44]);   // body peak + the last-visible-bin cluster (bin22 * binSize2)
    assert.strictEqual(r.heavyTail.is, false);            // tailCountFrac 0.274 > 0.15 -> a cluster isn't "a few"
    // MUTATION: require a right neighbour to call a bin a peak (drop the -Infinity endpoint) and the
    // high cluster goes invisible to the bimodal read -> this no longer fires bimodal.
  });

  test('H: degenerate inputs return a clean null with no crash/NaN', () => {
    assert.strictEqual(shape(rep(5, 40)), null);   // all identical: ratio=1, single bin, no pathology
    assert.strictEqual(shape(rep(0, 40)), null);   // all zero: p50<=0 short-circuits heavy-tail cleanly
    assert.strictEqual(shape([]), null);           // empty: below minN before any math
    // What this proves: all three inputs return a clean null (the detector handles each without throwing
    // and without a NaN-driven misfire — 0/0 ratios compare false, so heavy-tail stays quiet on all-zero).
    // It does NOT independently mutation-prove the p50<=0 / counts.length guards (both yield null either
    // way here); those are defensive NaN/Infinity hygiene on the returned fields, exercised by no input.
  });
});

// ── computeMultiModalLTD — the rows wrapper (universal, reads only lead time) ──
describe('computeMultiModalLTD — rows wrapper', () => {
  beforeEach(freshState);

  test('drives getLeadTimeSeries on snapshot-shaped rows -> same verdict as the pure core', () => {
    // Build case C as completed snapshot rows (leadTime only — no flow/TiS), confirming the
    // rows->getLeadTimeSeries->detectMultiModalShape wiring matches the pure core on the same
    // values, and that the detector degrades to every import path (reads only lead time).
    const state = context.state;
    state.completionRule = 'resolution';
    state.dateRange = null;
    const rows = [];
    const push = (lt, k) => {
      for (let i = 0; i < k; i++) {
        const resolved = new Date(2024, 0, 1);
        const created = new Date(resolved.getTime() - lt * 86400000);
        rows.push({ created, resolved, leadTime: lt, resolution: 'Done', status: 'Done', type: 'Story' });
      }
    };
    push(4, 35); push(60, 5);
    state.rows = rows; state.filtered = rows;
    const r = plain(computeMultiModalLTD(state.filtered));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.primary, 'heavy-tail');
    assert.strictEqual(r.heavyTail.tailCount, 5);
    assert.strictEqual(r.n, 40);
    // MUTATION: sourcing values from a transition-only field would under-count snapshot rows -> null.
  });

  test('drives the BIMODAL path end-to-end (rows -> getLeadTimeSeries -> two modes)', () => {
    // Mirror the heavy-tail wrapper with a clearly bimodal row set (case B's distribution), so the
    // rows -> getLeadTimeSeries (the value != null filter + the cohort memo) -> core chain is
    // proven to preserve the BIMODAL signal too, not only the heavy-tail one.
    const state = context.state;
    state.completionRule = 'resolution';
    state.dateRange = null;
    const rows = [];
    const push = (lt, k) => {
      for (let i = 0; i < k; i++) {
        const resolved = new Date(2024, 0, 1);
        const created = new Date(resolved.getTime() - lt * 86400000);
        rows.push({ created, resolved, leadTime: lt, resolution: 'Done', status: 'Done', type: 'Story' });
      }
    };
    [[2, 6], [3, 10], [4, 6], [22, 6], [23, 10], [24, 6]].forEach(([lt, k]) => push(lt, k));
    state.rows = rows; state.filtered = rows;
    const r = plain(computeMultiModalLTD(state.filtered));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.primary, 'bimodal');
    assert.deepStrictEqual(r.bimodal.peakDays, [3, 23]);
    // MUTATION: a rows-path lead-time drop/distortion would shift the two peaks off [3, 23].
  });
});
