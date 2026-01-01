import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// Guards the Monte Carlo sample pool's COVERAGE boundary (RESEARCH-monte-carlo.md §2.1-2).
// Counterpart of tests/monte-carlo-partial-bucket.spec.ts, which keeps the mid-period final week
// test; that test is copied here unchanged, first, as it ran first on the browser's shared page.
//
//   1. A trailing PARTIAL period (export captured mid-period) is dropped — its low
//      count is an artifact, and sampling it biases every forecast.
//   2. A fully-elapsed final period is KEPT. A predicate comparing the bucket end
//      against min(now, maxCompletion-of-the-cohort) would be a TAUTOLOGY (the latest
//      completion always lies inside the last bucket), so EVERY dataset would silently lose
//      its freshest period.
//   3. The boundary is the dataset's evidence COVERAGE (Updated / transition timestamps /
//      completion anchors, capped at now, narrowed by the global date-filter TO bound),
//      via datasetCoverageEnd → throughputCoverageCutoffMs.
//   4. The pool EXTENDS to coverage with trailing zero periods (extendToCoverage), so a
//      stalled cohort samples honest zeros instead of a pool ending at its last
//      completion (optimistic bias). Interior gap zeros stay in the pool.
//
// Mutation-proof anchors: remove the `buckets.pop()` → test 1's counts gain the partial
// week; restore the maxCompletion cutoff → test 3's full final week is dropped again;
// drop the Date.now() cap or use bare now as the cutoff → test 2 arms flip; filter zeros
// out of the pool → test 4 fails; drop the TO-bound +1ms exclusivity → test 6 pops the
// fully-selected week.

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02d-percentiles.js', 'script/02e-completion-reopen.js',
  'script/02f-date-calculations.js', 'script/02g-workflow-classification.js',
  'script/02h-normalized-issues.js', 'script/02i-duration-calculations.js', 'script/02l-duration-display.js',
  'script/04-csv-parsing.js', 'script/04b-work-item-types.js', 'script/05-filtering.js', 'script/05b-throughput-pool.js',
  'script/06-metrics.js', 'script/06a-metric-results.js', 'script/08-mc-forecast-group.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
// The browser tests shared ONE page, so they shared one `state`: it starts from the page defaults the
// completion chain and the forecast pool read before a test sets anything, and each test then sets its
// own fields in the browser order.
const context = vm.createContext({ state: { statusCategoriesById: {}, inputFormat: 'snapshot', mcSamplingWindow: null } });
vm.runInContext(sources, context);
const {
  getCompleted, throughputBucketsForRows, lastBucketIsPartial, buildMCPoolCounts, getMCForecastCounts, startOfWeek,
} = vm.runInContext(
  '({ getCompleted, throughputBucketsForRows, lastBucketIsPartial, buildMCPoolCounts, getMCForecastCounts, startOfWeek })',
  context);
const state = context.state;
const plain = value => structuredClone(value);

describe('Monte Carlo pool coverage boundary', () => {
  test('a mid-period final week is excluded from the forecast sample pool', () => {
    state.completionRule = 'resolutionDone';
    state.throughputPeriod = 'week';
    state.breakdownBy = 'none';
    state.mcForecastGroup = '__all';
    state.dateRange = { from: null, to: null };
    const mk = (resolved) => ({
      type: 'Story', resolution: 'Done', created: new Date(2024, 11, 1), resolved,
    });
    // 2 full weeks then a partial final week (Wed only): counts [2, 2, 1]. The rows
    // carry NO evidence past the last completion (no Updated), so coverage ends at
    // the Wednesday completion — mid-week — and the final bucket is genuinely partial.
    state.rows = state.filtered = [
      mk(new Date(2025, 0, 6)), mk(new Date(2025, 0, 7)),   // week of Jan 6
      mk(new Date(2025, 0, 13)), mk(new Date(2025, 0, 14)), // week of Jan 13
      mk(new Date(2025, 0, 22)),                            // week of Jan 20 — partial (Wed)
    ];

    const completed = getCompleted();
    const raw = throughputBucketsForRows(completed, 'week');
    const r = {
      rawCounts: raw.map(b => b.count),
      partial: lastBucketIsPartial(raw, 'week'),
      counts: buildMCPoolCounts(completed, 'week'),
      // PRODUCTION basis is fixed DAILY regardless of the toggle (set to 'week'
      // above): getMCForecastCounts must equal the day-built pool. A mutant that
      // threads state.throughputPeriod back in returns the weekly pool instead.
      productionIsDaily: JSON.stringify(getMCForecastCounts())
        === JSON.stringify(buildMCPoolCounts(completed, 'day')),
    };

    // Non-vacuity + precondition: three weekly buckets, the last one partial.
    assert.deepStrictEqual(plain(r.rawCounts), [2, 2, 1]);
    assert.strictEqual(r.partial, true);
    // THE FIX: the partial final week is dropped from the MC sample pool.
    assert.deepStrictEqual(plain(r.counts), [2, 2]);
    assert.strictEqual(r.productionIsDaily, true);
  });

  test('the coverage cutoff — not maxCompletion, not bare now — governs the partial boundary', () => {
    const DAY = 86400000;
    const now = Date.now();
    state.dateRange = { from: null, to: null };
    // Reset explicitly — this test's rows carry no `resolution` field (only
    // statusCategory), so they depend on the page-default 'statusCategory' completion
    // rule; a prior test in this shared group leaves completionRule='resolutionDone',
    // which would silently read both rows as NOT completed.
    state.completionRule = 'statusCategory';

    // Arm 1 — the now CAP: future-dated "evidence" must not lift the cutoff past
    // now. The current calendar week extends past now → partial, even though the
    // evidence claims coverage to now+10d. A mutant without the Date.now() cap
    // reads the cutoff as now+10d and calls this week full.
    // statusCategory:'Done' makes the row a genuine completion, so its Resolved
    // reaches coverage as an anchor (getDateWindowAnchor gates the Resolved arm on
    // isCompleted); a bare {resolved} would anchor to null and never test the cap.
    state.rows = [{ resolved: new Date(now + 10 * DAY), statusCategory: 'Done' }];
    const futurePartial = lastBucketIsPartial(
      [{ date: startOfWeek(new Date(now)), count: 1 }], 'week');

    // Arm 2 — COVERAGE governs in the past: evidence ends 14d ago, so the week
    // CONTAINING that evidence is only partially covered (partial), while the
    // week BEFORE it is fully covered (full). A mutant using bare Date.now() as
    // the cutoff calls the evidence week full (its end is well before now).
    // statusCategory:'Done' as in Arm 1: a genuine completion so its Resolved is
    // the coverage anchor (a bare {resolved} anchors to null → coverage
    // slides to now and the evidence week reads full, defeating the arm).
    state.rows = [{ resolved: new Date(now - 14 * DAY), statusCategory: 'Done' }];
    const evidenceWeekStart = startOfWeek(new Date(now - 14 * DAY));
    const weekBefore = new Date(evidenceWeekStart);
    weekBefore.setDate(weekBefore.getDate() - 7);
    const evidenceWeekPartial = lastBucketIsPartial(
      [{ date: evidenceWeekStart, count: 1 }], 'week');
    const coveredWeekPartial = lastBucketIsPartial(
      [{ date: weekBefore, count: 1 }], 'week');

    const r = { futurePartial, evidenceWeekPartial, coveredWeekPartial };
    assert.strictEqual(r.futurePartial, true);
    assert.strictEqual(r.evidenceWeekPartial, true);
    assert.strictEqual(r.coveredWeekPartial, false);
  });

  test('a fully-elapsed final week is KEPT, and the pool extends to coverage with trailing zeros', () => {
    state.completionRule = 'resolutionDone';
    state.throughputPeriod = 'week';
    state.breakdownBy = 'none';
    state.mcForecastGroup = '__all';
    state.dateRange = { from: null, to: null };
    const mk = (resolved) => ({
      type: 'Story', resolution: 'Done', created: new Date(2024, 11, 1), resolved,
    });
    // Same cohort as test 1, but one row carries Updated = Feb 15 — the export
    // provably covers three weeks past the last completion. The week of Jan 20
    // (ends Jan 27) is now fully elapsed → KEPT; weeks of Jan 27 and Feb 3 are
    // covered, completion-free → honest trailing ZEROS. (The week of Feb 10 is
    // cut by the Feb 15 coverage edge → excluded as partial.)
    state.rows = state.filtered = [
      mk(new Date(2025, 0, 6)), mk(new Date(2025, 0, 7)),
      mk(new Date(2025, 0, 13)), mk(new Date(2025, 0, 14)),
      { ...mk(new Date(2025, 0, 22)), updated: new Date(2025, 1, 15) },
    ];

    const completed = getCompleted();
    const raw = throughputBucketsForRows(completed, 'week');
    const r = {
      rawCounts: raw.map(b => b.count),
      partial: lastBucketIsPartial(raw, 'week'),
      counts: buildMCPoolCounts(completed, 'week'),
    };

    // The unextended buckets are unchanged…
    assert.deepStrictEqual(plain(r.rawCounts), [2, 2, 1]);
    // …and the final week is not mislabelled partial.
    assert.strictEqual(r.partial, false);
    // THE FIX, both halves: full final week kept + trailing zeros to coverage.
    assert.deepStrictEqual(plain(r.counts), [2, 2, 1, 0, 0]);
  });

  test('interior zero-throughput weeks stay in the sample pool', () => {
    state.completionRule = 'resolutionDone';
    state.throughputPeriod = 'week';
    state.breakdownBy = 'none';
    state.mcForecastGroup = '__all';
    state.dateRange = { from: null, to: null };
    const mk = (resolved) => ({
      type: 'Story', resolution: 'Done', created: new Date(2024, 11, 1), resolved,
    });
    // Completions in week 1 and week 4 only — the two idle weeks between are REAL
    // zero-throughput periods and must be sampled (excluding zeros is the classic
    // MC inflation bug the canon warns about). Coverage (Updated Feb 9) keeps the
    // week of Jan 27 fully elapsed.
    state.rows = state.filtered = [
      mk(new Date(2025, 0, 8)),                                          // week of Jan 6
      { ...mk(new Date(2025, 0, 29)), updated: new Date(2025, 1, 9) },   // week of Jan 27
    ];
    const r = { counts: buildMCPoolCounts(getCompleted(), 'week') };

    assert.deepStrictEqual(plain(r.counts), [1, 0, 0, 1]);
  });

  test('a >1000-day daily pool keeps the most recent window and FLAGS the omission', () => {
    // The fixed daily basis makes MAX_PERIOD_BUCKETS=1000 (~2.7y) reachable on long
    // exports. The cap itself is right (recent history is what you want to sample) —
    // but it must be disclosed: buildMCPoolCounts propagates the axis's .dropped
    // flag so the basis subtitle can say how much history fell outside the window.
    state.completionRule = 'resolutionDone';
    state.breakdownBy = 'none';
    state.mcForecastGroup = '__all';
    state.dateRange = { from: null, to: null };
    const mk = (resolved) => ({
      type: 'Story', resolution: 'Done', created: new Date(2021, 0, 1), resolved,
    });
    // ~4 years between the first and last completion → the daily axis exceeds
    // the 1000-bucket cap and left-truncates (keeping the most recent days).
    state.rows = state.filtered = [
      mk(new Date(2022, 0, 10)),
      { ...mk(new Date(2026, 0, 5)), updated: new Date(2026, 0, 8) },
    ];
    const counts = buildMCPoolCounts(getCompleted(), 'day');
    const r = { len: counts.length, dropped: counts.dropped || 0 };

    assert.strictEqual(r.len, 1000);
    assert.ok(r.dropped > 0, `${r.dropped} should be > 0`);
  });

  test('a global date-filter TO bound keeps the fully-selected final week (the 1ms boundary)', () => {
    state.completionRule = 'resolutionDone';
    state.throughputPeriod = 'week';
    state.breakdownBy = 'none';
    state.mcForecastGroup = '__all';
    const mk = (resolved) => ({
      type: 'Story', resolution: 'Done', created: new Date(2024, 11, 1), resolved,
    });
    // All completions inside the week of Jan 6; coverage evidence runs to Jan 20.
    state.rows = state.filtered = [
      mk(new Date(2025, 0, 7)), mk(new Date(2025, 0, 8)),
      { ...mk(new Date(2025, 0, 9)), updated: new Date(2025, 0, 20) },
    ];
    // TO = Sunday Jan 12, end of day — the filter's inclusive last instant. The
    // week of Jan 6 ends at Mon Jan 13 00:00:00.000, exactly 1ms past the bound;
    // the +1ms exclusivity in throughputCoverageCutoffMs must keep it FULL. A
    // mutant without the +1 drops the fully-selected week and empties the pool.
    state.dateRange = { from: null, to: new Date(2025, 0, 12, 23, 59, 59, 999) };
    const completed = getCompleted();
    const raw = throughputBucketsForRows(completed, 'week');
    const r = {
      partial: lastBucketIsPartial(raw, 'week'),
      counts: buildMCPoolCounts(completed, 'week'),
    };

    assert.strictEqual(r.partial, false);
    assert.deepStrictEqual(plain(r.counts), [3]);
  });
});
