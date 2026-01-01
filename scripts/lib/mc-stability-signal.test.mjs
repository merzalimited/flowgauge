import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// ── Throughput-stability chip — the pure grading functions ──────────────────
// Counterpart of tests/mc-stability-signal.spec.ts; the chip's rendered and interaction tests stay
// in the browser there.
//
// The chip grades the CoV (coefficient of variation = σ/μ) of WEEKLY throughput: the daily MC pool is
// summed into 7-day buckets (bucketDailyToWeekly — aligned to the array's end, oldest partial week
// dropped) and the weekly array is graded against the FlowViz-derived thresholds (<25% = stable).
// Grading the raw DAILY pool against those thresholds would be wrong: weekend zeros put a hard floor
// under daily CoV, so a metronome-perfect weekday team would read "Unstable" red and the green band
// would be mathematically unreachable.
//   <25%   = stable
//   25–49% = variable
//   ≥50%   = unstable
//   mean = 0 → stalled
//   < 7 full weeks → null (insufficient data)

const sources = PIECES.filter(name => [
  'script/00-safe-html.js', 'script/10b-mc-presentation.js', 'script/19-cycle-time-card.js', 'script/20-helpers.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const context = vm.createContext({});
vm.runInContext(sources, context);
const { computeMCThroughputCoV, bucketDailyToWeekly, computeWeeklyThroughputStability } = vm.runInContext(
  '({ computeMCThroughputCoV, bucketDailyToWeekly, computeWeeklyThroughputStability })', context);

const plain = value => structuredClone(value);

describe('throughput stability chip', () => {
  // computeMCThroughputCoV is basis-agnostic (pure CoV over whatever array it's fed); these arrays are
  // abstract periods, NOT daily pools.

  test('computeMCThroughputCoV: uniform pool → stable, CoV = 0%', () => {
    const r = computeMCThroughputCoV([4, 4, 4, 4, 4, 4, 4, 4, 4, 4]);
    assert.strictEqual(r.level, 'stable');
    assert.strictEqual(r.cov, 0);
  });

  test('computeMCThroughputCoV: alternating pool → variable (CoV ≈ 33%)', () => {
    // [4,4,4,4,8,8,8,8]: mean=6, σ=2, CoV=33.3% → variable (25–50%)
    const r = computeMCThroughputCoV([4, 4, 4, 4, 8, 8, 8, 8]);
    assert.strictEqual(r.level, 'variable');
    assert.ok(r.cov >= 25, `${r.cov} should be >= 25`);
    assert.ok(r.cov < 50, `${r.cov} should be < 50`);
  });

  test('computeMCThroughputCoV: spike pool → unstable (CoV > 50%)', () => {
    // [0,0,0,0,0,0,0,10]: mean=1.25, σ≈3.31, CoV≈265%
    const r = computeMCThroughputCoV([0, 0, 0, 0, 0, 0, 0, 10]);
    assert.strictEqual(r.level, 'unstable');
    assert.ok(r.cov > 50, `${r.cov} should be > 50`);
  });

  test('computeMCThroughputCoV: all-zero pool → stalled', () => {
    const r = computeMCThroughputCoV([0, 0, 0, 0, 0, 0, 0]);
    assert.strictEqual(r.level, 'stalled');
    assert.strictEqual(r.cov, null);
  });

  test('computeMCThroughputCoV: too few periods (< 7) → null', () => {
    const r = computeMCThroughputCoV([4, 4, 4, 4, 4, 4]); // 6 < 7
    assert.strictEqual(r.level, null);
    assert.strictEqual(r.cov, null);
  });

  test('computeMCThroughputCoV: exactly 7 periods → not null', () => {
    const r = computeMCThroughputCoV([4, 4, 4, 4, 4, 4, 4]); // exactly 7
    assert.strictEqual(r.level, 'stable');
    assert.strictEqual(r.cov, 0);
  });

  test('computeMCThroughputCoV: bands follow the DISPLAYED %, so the level never contradicts the number', () => {
    // A raw cov of 24.7% rounds to "25% CV" — it must read VARIABLE, not stable,
    // or the stable chip would show the variable-band threshold. Bands key off pct.
    const r = {
      // [7.53×4, 12.47×4]: mean 10, σ 2.47 → cov 24.7% → round 25 → variable
      boundary: computeMCThroughputCoV([7.53, 7.53, 7.53, 7.53, 12.47, 12.47, 12.47, 12.47]),
      // [7.6×4, 12.4×4]: mean 10, σ 2.4 → cov 24.0% → round 24 → stable
      justUnder: computeMCThroughputCoV([7.6, 7.6, 7.6, 7.6, 12.4, 12.4, 12.4, 12.4]),
    };
    assert.strictEqual(r.boundary.pct, 25);
    assert.strictEqual(r.boundary.level, 'variable'); // NOT 'stable' — the rounding edge
    assert.strictEqual(r.justUnder.pct, 24);
    assert.strictEqual(r.justUnder.level, 'stable');
  });

  test('bucketDailyToWeekly: sums 7-day chunks in chronological order', () => {
    const r = bucketDailyToWeekly([1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2]); // two exact weeks
    assert.deepStrictEqual(plain(r), [7, 14]);
  });

  test('bucketDailyToWeekly: aligns to the END — the oldest partial week is dropped, recent weeks stay whole', () => {
    // 16 days = 2 days remainder + 2 full weeks. The remainder must come off the
    // OLDEST end; a partial bucket would fake a slow week and recency matters.
    const r = bucketDailyToWeekly([9, 9, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2]);
    assert.deepStrictEqual(plain(r), [7, 14]); // the two leading 9s (oldest partial) are gone
  });

  test('bucketDailyToWeekly: fewer than 7 days → empty array', () => {
    const r = bucketDailyToWeekly([4, 4, 4, 4, 4, 4]);
    assert.deepStrictEqual(plain(r), []);
  });

  test('a metronome weekday team is STABLE weekly even though its daily CoV reads unstable', () => {
    // 2 items every workday, 0 at weekends, 10 weeks. Daily CoV ≈ 63% ("Unstable"
    // red); weekly the team is a flat [10,10,…] → CoV 0%, stable.
    const daily = [];
    for (let w = 0; w < 10; w++) daily.push(2, 2, 2, 2, 2, 0, 0);
    const r = {
      daily: computeMCThroughputCoV(daily),
      weekly: computeMCThroughputCoV(bucketDailyToWeekly(daily)),
    };
    assert.strictEqual(r.daily.level, 'unstable');   // the daily basis reads unstable
    assert.strictEqual(r.weekly.level, 'stable');    // the weekly basis must read stable
    assert.strictEqual(r.weekly.cov, 0);
  });

  // ── computeWeeklyThroughputStability — the ONE entry point (owns the basis) ──
  // It takes the raw DAILY pool, buckets it, detects stalled on the 7-DAY floor,
  // and grades the weekly CoV — so no consumer can re-feed daily counts and
  // recreate the mis-grade. (Mutation proof: drop the bucketing and feed
  // computeMCThroughputCoV the daily pool → the metronome case returns unstable.)

  test('computeWeeklyThroughputStability: owns the basis — a daily metronome pool grades STABLE', () => {
    const daily = [];
    for (let w = 0; w < 10; w++) daily.push(2, 2, 2, 2, 2, 0, 0); // daily CoV ≈ 63%
    const r = computeWeeklyThroughputStability(daily);
    assert.strictEqual(r.level, 'stable');
    assert.strictEqual(r.pct, 0);
    assert.deepStrictEqual(plain(r.weeks), Array(10).fill(10)); // 10 weekly buckets of 10
  });

  test('computeWeeklyThroughputStability: stalled on the DAILY 7-day floor (10 all-zero days)', () => {
    const r = computeWeeklyThroughputStability(Array(10).fill(0));
    assert.strictEqual(r.level, 'stalled');
    assert.strictEqual(r.pct, null);
  });

  test('computeWeeklyThroughputStability: a young ACTIVE board (10 non-zero days) has no graded verdict yet → null', () => {
    const r = computeWeeklyThroughputStability(Array(10).fill(3));
    assert.strictEqual(r.level, null); // < 7 full weeks
  });

  test('computeWeeklyThroughputStability: empty / sub-7-day pool → null level, empty weeks', () => {
    const r = {
      empty: computeWeeklyThroughputStability([]),
      tiny: computeWeeklyThroughputStability([3, 3, 3]),
    };
    assert.strictEqual(r.empty.level, null);
    assert.deepStrictEqual(plain(r.empty.weeks), []);
    assert.strictEqual(r.tiny.level, null); // 3 days: not stalled (non-zero), not gradeable
  });
});
