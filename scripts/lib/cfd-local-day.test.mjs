import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Asia/Kolkata';   // UTC+5:30 — a completion at 03:00 local is the prior UTC day

// The CFD must bucket completions by the LOCAL calendar day, exactly like the
// Throughput and Monte Carlo charts. A UTC-day floor would put a completion near a day boundary east/west of
// UTC on a DIFFERENT column in the CFD than on
// the throughput chart. Invisible at the UTC CI runner, so this test pins a non-UTC zone.

const sources = pageSource([
  '02c-transition-flow', '02g-workflow-classification', '02h-normalized-issues', '04b-work-item-types',
  '05-filtering', '05b-throughput-pool', '06a-metric-results', '18a-cfd',
]);

function load() {
  const { context, page } = loadPage(sources,
    ['cfdDailyBuckets', 'cfdBandReconstruct', 'throughputBucketsForRows', 'getCompleted'],
    { state: {} });
  return { context, ...page };
}

describe('CFD buckets by local day, agreeing with throughput', () => {
  test('a completion near a day boundary lands on the same local day in the CFD and throughput', () => {
    assert.strictEqual(new Date(2025, 0, 15).getTimezoneOffset(), -330);
    const { context: { state }, cfdDailyBuckets, cfdBandReconstruct, throughputBucketsForRows, getCompleted } = load();

    state.completionRule = 'default';     // resolved !== null → completed
    state.statusCategoriesById = {};
    state.inferredCategoryBaseline = {};
    // 2025-01-15 03:00 local (IST) === 2025-01-14 21:30 UTC. UTC-day floor → Jan 14;
    // local-day floor → Jan 15. Throughput buckets by local day → Jan 15.
    const created = new Date(2025, 0, 10, 9, 0, 0);
    const resolved = new Date(2025, 0, 15, 3, 0, 0);
    const row = {
      key: 'A', type: 'Story', resolution: 'Done', status: 'Done', statusCategory: 'Done',
      created, resolved, labels: [],
    };

    // 2-band path (snapshot/[CHART]).
    const cfd = cfdDailyBuckets([row], { from: null, to: null });
    const cfdDoneBucket = cfd.find(b => b.done === 1);

    // Throughput (the chart we must agree with).
    const tp = throughputBucketsForRows(getCompleted([row]), 'day');
    const tpBucket = tp.find(b => b.count === 1);

    // Multi-band path (transition CFD) — the sibling calendar-walk edit.
    const flowRow = {
      key: 'A', created,
      flow: { intervals: [
        { status: 'Backlog', start: +created, end: +resolved },
        { status: 'Done', start: +resolved, end: +resolved },
      ] },
    };
    const bandIndexOf = s => (s === 'Done' ? 1 : 0);
    const bands = cfdBandReconstruct([flowRow], { from: null, to: null }, bandIndexOf, 2, 1);
    const bandDoneBucket = bands.find(b => b.levels[1] === 1);

    const r = {
      cfdDay: cfdDoneBucket.date.toLocaleDateString('en-CA'),
      tpDay: tpBucket.date.toLocaleDateString('en-CA'),
      bandDay: bandDoneBucket.date.toLocaleDateString('en-CA'),
    };

    // All three attribute the completion to the SAME local day (2025-01-15).
    // Mutation: revert (UTC-day floor) → the CFD bucket dates are UTC midnights, so
    // cfdDay/bandDay read 2025-01-14 while throughput stays 2025-01-15 → these go red.
    assert.strictEqual(r.tpDay, '2025-01-15');
    assert.strictEqual(r.cfdDay, r.tpDay);
    assert.strictEqual(r.bandDay, r.tpDay);
  });
});
