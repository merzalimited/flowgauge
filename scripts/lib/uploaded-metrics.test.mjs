import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { figure } from './figure.mjs';
import { loadPage, pageSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

// Flow Efficiency, the headline figures, Throughput, abandonment and the exported
// figures, read from the shipped functions after an upload or over hand-built rows. Results cross the vm
// boundary, so an object or array is cloned into this realm before it is compared.

const uploadFixture = (name) => loadUploadedPage(readFileSync(`fixtures/${name}`, 'utf8'), name);

// ── AI Flow Coach — Layer-1 detector `computeFlowEfficiency` ──────
// Flags low Flow Efficiency (active work as a share of cycle time): fires below FLOW_EFF.watch
// (15%), graded Act below FLOW_EFF.act (10%) / Watch in [10, 15), and does NOT fire at or above
// 15%. flowEfficiencyAggregate is STUBBED, so the detector's own gating/grading arithmetic is
// what's exercised (each assertion names the line that goes red if reverted).
// existing behaviour
describe('computeFlowEfficiency — threshold mapping (aggregate stubbed)', () => {
  // Stub the shared aggregate to a fixed { computable, n, pct }, then run the real detector.
  function detect(agg) {
    const page = loadUploadedPage(null);
    page.flowEfficiencyAggregate = () => agg;
    return page.computeFlowEfficiency();
  }

  test('below 10% fires as Act (level "act"), echoing the aggregate pct + n', () => {
    const sig = detect({ computable: true, n: 10, pct: 8 });
    assert.notStrictEqual(sig, null);
    assert.strictEqual(sig.fires, true);
    assert.strictEqual(sig.level, 'act');     // pct < FLOW_EFF.act (10) -> Act
    assert.strictEqual(sig.pct, 8);           // carried straight from the aggregate (no re-derivation)
    assert.strictEqual(sig.n, 10);
    assert.strictEqual(sig.healthy, 40);      // FLOW_EFF.healthy, the prose anchor
  });

  test('10 to <15% fires as Watch (level "watch")', () => {
    const sig = detect({ computable: true, n: 12, pct: 12 });
    assert.strictEqual(sig.fires, true);
    assert.strictEqual(sig.level, 'watch');   // 10 <= pct < 15 -> Watch
  });

  test('exactly 10% is Watch, not Act (the Act boundary is strict <10)', () => {
    const sig = detect({ computable: true, n: 12, pct: 10 });
    assert.strictEqual(sig.fires, true);
    assert.strictEqual(sig.level, 'watch');   // pct === FLOW_EFF.act -> NOT act (mutation-proves the < vs <=)
  });

  test('just below 15% still fires as Watch (the watch band reaches up to, but not, 15)', () => {
    const sig = detect({ computable: true, n: 12, pct: 14.9 });
    assert.strictEqual(sig.fires, true);
    assert.strictEqual(sig.level, 'watch');   // 14.9 in [10,15) -> Watch; a mutation firing only below 14 slips past without this
  });

  test('at or above 15% does not fire (healthy / acceptable)', () => {
    assert.strictEqual(detect({ computable: true, n: 12, pct: 15 }), null);   // boundary: 15 is not flagged
    assert.strictEqual(detect({ computable: true, n: 99, pct: 42 }), null);   // clearly healthy
  });

  test('a non-computable aggregate (cycle unavailable or n<3) does not fire', () => {
    assert.strictEqual(detect({ computable: false, n: 2, pct: null }), null);
  });
});

// ── flowEfficiencyAggregate — the formula + gates (hand-computed golden master) ──
// The detector tests above STUB this helper, so the aggregate's own math is pinned here
// independently. Drive the precomputed-maps path (the shape renderKPIs feeds it) with
// hand-built cohorts whose answer is known exactly. Mutation-proven: break the sum/sum
// ratio, the skip guard, or either gate in flowEfficiencyAggregate -> the named case goes red.
// existing behaviour
describe('flowEfficiencyAggregate — formula + gates', () => {
  function agg(items, cycleAvailable = true) {
    const completed = items.map((_, i) => ({ _idx: i }));   // identity rows, the Map key
    const activeByRow = new Map(), cycleByRow = new Map();
    completed.forEach((r, i) => { activeByRow.set(r, items[i].active); cycleByRow.set(r, items[i].cycle); });
    return loadUploadedPage(null).flowEfficiencyAggregate({ completed, activeByRow, cycleByRow, cycleAvailable });
  }

  test('pct = sum(active)/sum(cycle)*100 — aggregate ratio, NOT mean-of-ratios', () => {
    // A 1/4, B 2/8, C 0.5/10 -> sum 3.5/22 = 15.909%. Mean-of-ratios would be 18.33% (the wrong
    // method) — pinning both proves the aggregation is sum/sum, the documented choice.
    const r = agg([{ active: 1, cycle: 4 }, { active: 2, cycle: 8 }, { active: 0.5, cycle: 10 }]);
    assert.strictEqual(r.computable, true);
    assert.strictEqual(r.n, 3);
    closeTo(r.pct, (3.5 / 22) * 100, 6);   // 15.90909...
    assert.ok(Math.abs(r.pct - (0.55 / 3) * 100) > 1);   // not mean-of-ratios (18.33%)
  });

  test('null active, null cycle, or cycle<=0 are skipped from both sums AND n', () => {
    const r = agg([
      { active: 2, cycle: 10 }, { active: 3, cycle: 10 }, { active: 1, cycle: 10 },   // 3 valid -> 6/30
      { active: null, cycle: 10 }, { active: 5, cycle: 0 }, { active: 5, cycle: null },   // all skipped
    ]);
    assert.strictEqual(r.n, 3);
    closeTo(r.pct, (6 / 30) * 100, 6);   // 20% — the skipped rows changed neither sum nor n
  });

  test('fewer than 3 valid items -> not computable (null pct), even with cycle available', () => {
    const r = agg([{ active: 1, cycle: 10 }, { active: 1, cycle: 10 }]);   // only 2 valid
    assert.strictEqual(r.computable, false);
    assert.strictEqual(r.pct, null);
    assert.strictEqual(r.n, 2);
  });

  test('cycleAvailable=false -> not computable (FE never contradicts an "unavailable" Cycle card)', () => {
    const r = agg([{ active: 1, cycle: 10 }, { active: 1, cycle: 10 }, { active: 1, cycle: 10 }], false);
    assert.strictEqual(r.computable, false);
    assert.strictEqual(r.pct, null);
  });
});

// ── computeKpiContext() — pure metric compute extracted from renderKPIs ──────
// renderKPIs() writes the #kpiRow DOM; computeKpiContext() is the pure half: no DOM, no state mutation.

// existing behaviour
describe('computeKpiContext — pure compute, partial TiS below the availability gate', () => {
  test('Cycle/SLE/Wait are null and Flow Efficiency reads "—" at 20% Cycle Time coverage, while Lead stays computed', () => {
    const { getCycleTimeSeries, computeKpiContext } = uploadFixture('jira_partial_tis.csv');
    const cycle = getCycleTimeSeries();
    const result = {
      ctx: computeKpiContext(),
      availability: cycle.availability,
      available: cycle.available,
      seriesLength: cycle.series.length,
    };
    // Non-vacuous: 2 of the 10 completed items carry a Cycle Time, so Cycle
    // values exist and the 0.2 share is truthy; only the 30% gate keeps them
    // out of the headline figures.
    closeTo(result.availability, 0.2, 10);
    assert.strictEqual(result.seriesLength, 2);
    assert.strictEqual(result.available, false);
    assert.strictEqual(result.ctx.cycleMedian, null);
    assert.strictEqual(result.ctx.sleDays, null);
    assert.strictEqual(result.ctx.waitMedian, null);
    assert.strictEqual(result.ctx.flowEffPct, '—');
    assert.notStrictEqual(result.ctx.leadMedian, null);
    // MUTATION: reading the numeric availability share as the gate in
    // computeKpiContext (0.2 is truthy) turns these null assertions red.
  });
});

// existing behaviour
describe('computeHeadlineFigures: a hand-built cohort, no board loaded', () => {
  test('computes the tile figures from the work items, settings, clock and coverage cutoff handed in', () => {
    const { state, computeHeadlineFigures, headlineItemCounts, headlineDurationFigures } = loadUploadedPage(null);
    const DAY = 86400000;
    const at = (day) => new Date(2024, 5, day, 12); // noon local time, June 2024
    const now = at(22);
    const base = (key) => ({ key, type: 'Story', labels: [], timeInStatus: {}, flagged: false });
    // Each flow is the short timeline the headline figures read, not the full TransitionFlow.
    const delivered = (key, day, lead, cycle, active, reopened = false) => ({
      ...base(key), status: 'Done', statusCategory: 'Done', resolution: 'Done',
      created: new Date(at(day).getTime() - lead * DAY), resolved: at(day), leadTime: lead,
      flow: { completedMs: at(day).getTime(), cycleDays: cycle, activeDays: active, enteredActive: true, reopened, intervals: [] },
    });
    const openFlow = () => ({ completedMs: null, cycleDays: null, activeDays: null, enteredActive: true, reopened: false, intervals: [] });
    const inProgress = (key, created, flagged) => ({
      ...base(key), flagged, status: 'In Progress', statusCategory: 'In Progress', resolution: '',
      created, resolved: null, leadTime: null, flow: openFlow(),
    });
    const cancelled = (key) => ({
      ...base(key), status: 'Cancelled', statusCategory: 'Done', resolution: "Won't Do",
      created: at(17), resolved: at(20), leadTime: 3, flow: openFlow(),
    });
    const rows = [
      delivered('D-1', 17, 2, 1, 0.5), delivered('D-2', 17, 4, 2, 1), delivered('D-3', 19, 6, 3, 1.5, true),
      delivered('D-4', 20, 8, 4, 2), delivered('D-5', 20, 10, 5, 2.5),
      inProgress('W-1', new Date(now.getTime() - 10 * DAY), true), inProgress('W-2', at(18), false),
      cancelled('A-1'),
    ];
    const allRows = [...rows, cancelled('X-1')];
    const settings = {
      throughputPeriod: 'day', sleConfidence: 70, inputFormat: 'transitions', isGithubProject: false,
      dcWindow: 4, dcGreenRatio: 0.95, dcAmberRatio: 0.8, abandonedConcentrationThreshold: 50,
    };
    const project = (ctx) => ({
      completedN: ctx.completed.length, bucketCounts: Array.from(ctx.buckets, (b) => b.count),
      dcArrival: ctx.dc.arrivalRate, dcThroughput: ctx.dc.throughputRate, dcRatio: ctx.dc.ratio,
      wip: ctx.wip, abandoned: ctx.abandoned, discarded: ctx.discarded, committedTotal: ctx.committedTotal,
      abandonedCaption: ctx.abandonedCaption, abandonedDiag: String(ctx.abandonedDiag),
      leadN: ctx.leadN, leadUnit: ctx.leadUnit, leadMedian: ctx.leadMedian, leadP85: ctx.leadP85, leadDist: ctx.leadDist,
      cycleN: ctx.cycleN, cycleUnit: ctx.cycleUnit, cycleAllZero: ctx.cycleAllZero, cycleMedian: ctx.cycleMedian,
      cycleP85: ctx.cycleP85, cycleDist: ctx.cycleDist,
      sleConf: ctx.sleConf, sleDays: ctx.sleDays, sleN: ctx.sleN, sleUnderDay: ctx.sleUnderDay,
      flowEffPct: ctx.flowEffPct, flowEffN: ctx.flowEffN, flowEffComputable: ctx.flowEffComputable,
      waitMedian: ctx.waitMedian, waitN: ctx.waitN, waitPctOfLead: ctx.waitPctOfLead,
      avgTput: ctx.avgTput, periodLabel: ctx.periodLabel, wipCaption: ctx.wipCaption, dcCaption: ctx.dcCaption,
      blockedCount: ctx.blockedCount, blockedCaption: ctx.blockedCaption, blockedContext: ctx.blockedContext,
      reopenAvailable: ctx.reopenAvailable, reopenedItems: ctx.reopenedItems, reopenedRate: ctx.reopenedRate,
    });
    // The shared row resolvers read the workflow configuration from the dashboard, not from the
    // arguments. Set every value they read on this path, so the figures asserted below belong to
    // this test and cannot drift with a default. inputFormat is set to the opposite of the setting
    // handed in for the full cohort, so a figure that read it from the dashboard would show.
    Object.assign(state, {
      completionRule: 'statusCategory', abandonedRule: 'name', inputFormat: 'snapshot',
      statusCategoriesById: {}, statusCategoriesKeyedByName: false, inferredCategoryBaseline: {},
    });
    // workflowConfig and coverageFloorMs are left out on purpose, so
    // the shared row rules read the dashboard values set above.
    const full = project(computeHeadlineFigures({
      rows, allRows, settings, now, coverageCutoffMs: new Date(2024, 5, 22).getTime(),
    }));
    // The unavailable path: the same items as a snapshot export with no flow timeline and no Time in Status.
    const bare = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'flow'));
    const snapshotInputs = { rows: rows.map(bare), allRows: allRows.map(bare), inputFormat: 'snapshot' };
    const degraded = project(computeHeadlineFigures({
      rows: snapshotInputs.rows, allRows: snapshotInputs.allRows,
      settings: { ...settings, inputFormat: 'snapshot' }, now,
      coverageCutoffMs: new Date(2024, 5, 20, 18).getTime(),
    }));
    // The Work in Progress trend reads the occupancy timeline of the work items handed in. T-1 anchors
    // the day grid on 10 June. T-2 was in flight from noon on 10 June to its delivery at noon on 12 June.
    // T-3, T-4 and T-5 have been in flight since the start of 14 June.
    const midnight = (day) => new Date(2024, 5, day).getTime();
    const inFlight = (row, start, end) => ({
      ...row, flow: { ...row.flow, intervals: [{ status: 'In Progress', start, end }] },
    });
    const trendRows = [
      delivered('T-1', 10, 2, 1, 0.5),
      inFlight(delivered('T-2', 12, 2, 2, 2), at(10).getTime(), at(12).getTime()),
      ...['T-3', 'T-4', 'T-5'].map(key => inFlight(inProgress(key, new Date(midnight(14)), false), midnight(14), midnight(18))),
    ];
    const wipTrendCopy = computeHeadlineFigures({
      rows: trendRows, allRows: trendRows, settings, now, coverageCutoffMs: midnight(18),
    }).wipTrendCopy;
    const { delivered: deliveredCount, inProgress: inProgressCount } = headlineItemCounts(rows);
    const result = {
      stateRows: state.rows.length, counts: { delivered: deliveredCount, inProgress: inProgressCount },
      degradedCycleReason: headlineDurationFigures(snapshotInputs).cycleReason,
      wipTrendCopy: { ...wipTrendCopy, caption: String(wipTrendCopy.caption) },
    };

    // No board is loaded, so nothing can come from the dashboard.
    assert.strictEqual(result.stateRows, 0);
    assert.deepStrictEqual(result.counts, { delivered: 5, inProgress: 2 });
    // Five delivered, two in progress, one cancelled after commitment in the selection.
    assert.strictEqual(full.completedN, 5);
    assert.strictEqual(full.wip, 2);
    assert.strictEqual(full.abandoned, 1);
    assert.strictEqual(full.discarded, 0);
    assert.strictEqual(full.committedTotal, 6);
    assert.strictEqual(full.abandonedCaption, '16.7% of committed');
    // The whole export holds two cancellations, so cancellations are tracked.
    assert.ok(full.abandonedDiag.includes('low signal'));
    assert.ok(!full.abandonedDiag.includes('not tracked'));
    // Lead Times 2, 4, 6, 8, 10; linear interpolation at index (p / 100)(n - 1).
    assert.strictEqual(full.leadN, 5);
    assert.strictEqual(full.leadUnit, 'days');
    assert.strictEqual(full.leadMedian, 6);
    closeTo(full.leadP85, 8.8, 6);
    closeTo(full.leadDist.p50, 6, 6);
    closeTo(full.leadDist.p70, 7.6, 6);
    closeTo(full.leadDist.p85, 8.8, 6);
    closeTo(full.leadDist.p95, 9.6, 6);
    closeTo(full.leadDist.p98, 9.84, 6);
    // Cycle Times 1, 2, 3, 4, 5.
    assert.strictEqual(full.cycleN, 5);
    assert.strictEqual(full.cycleUnit, 'days');
    assert.strictEqual(full.cycleAllZero, false);
    assert.strictEqual(full.cycleMedian, 3);
    closeTo(full.cycleP85, 4.4, 6);
    closeTo(full.cycleDist.p50, 3, 6);
    closeTo(full.cycleDist.p70, 3.8, 6);
    closeTo(full.cycleDist.p85, 4.4, 6);
    closeTo(full.cycleDist.p95, 4.8, 6);
    closeTo(full.cycleDist.p98, 4.92, 6);
    // ceil(70th percentile 3.8) = 4; the default confidence 85 would give ceil(4.4) = 5.
    assert.strictEqual(full.sleConf, 70);
    assert.strictEqual(full.sleDays, 4);
    assert.strictEqual(full.sleN, 5);
    assert.strictEqual(full.sleUnderDay, false);
    // Active 0.5 + 1 + 1.5 + 2 + 2.5 = 7.5 over cycle 15.
    assert.strictEqual(full.flowEffPct, '50.0');
    assert.strictEqual(full.flowEffN, 5);
    assert.strictEqual(full.flowEffComputable, true);
    // Waits 0.5, 1, 1.5, 2, 2.5; 1.5 / 6.
    assert.strictEqual(full.waitMedian, 1.5);
    assert.strictEqual(full.waitN, 5);
    assert.strictEqual(full.waitPctOfLead, 25);
    // Deliveries on 17, 19 and 20 June; the cutoff at the start of 22 June adds the complete, empty 21 June.
    assert.deepStrictEqual(full.bucketCounts, [2, 0, 1, 2, 0]);
    assert.strictEqual(full.avgTput, 1);
    assert.strictEqual(full.periodLabel, '/day avg');
    assert.strictEqual(full.wipCaption, '≈ 2.0 days at this pace');
    // Last four days 18 to 21 June, up to the 22 June cutoff. Arrivals by creation 1, 0, 0, 0: W-2 on 18 June.
    // Deliveries 0, 1, 2, 0: D-3 on 19 June and D-4 and D-5 on 20 June; cancelled A-1 is not a delivery. 21 June
    // is empty and counts as zero. Arrival rate 1 / 4 = 0.25, throughput 3 / 4 = 0.75, ratio 0.75 / 0.25 = 3.
    // 3 clears the 0.95 green ratio, so the caption reads 'Backlog shrinking'.
    assert.strictEqual(full.dcArrival, 0.25);
    assert.strictEqual(full.dcThroughput, 0.75);
    assert.strictEqual(full.dcRatio, 3);
    assert.strictEqual(full.dcCaption, 'Backlog shrinking');
    // One flagged item of two, created ten days before `now`.
    assert.strictEqual(full.blockedCount, 1);
    assert.strictEqual(full.blockedCaption, '50% in progress');
    assert.strictEqual(full.blockedContext, 'of 2 WIP · 50% · oldest 10d');
    // One reopened delivery; a rate needs eight deliveries.
    assert.strictEqual(full.reopenAvailable, true);
    assert.strictEqual(full.reopenedItems, 1);
    assert.strictEqual(full.reopenedRate, null);

    // Lead Time needs no commitment signal, so it stays computed; Cycle Time never falls back to it.
    assert.strictEqual(degraded.leadN, 5);
    assert.strictEqual(degraded.leadMedian, 6);
    assert.strictEqual(degraded.cycleN, 0);
    assert.strictEqual(degraded.cycleMedian, null);
    assert.strictEqual(degraded.cycleP85, null);
    assert.strictEqual(degraded.cycleDist, null);
    assert.strictEqual(degraded.sleDays, null);
    assert.strictEqual(degraded.waitMedian, null);
    assert.strictEqual(degraded.flowEffComputable, false);
    // A snapshot export carries no reopen history.
    assert.strictEqual(degraded.reopenAvailable, false);
    // The cutoff at 18:00 on 20 June adds no period.
    assert.deepStrictEqual(degraded.bucketCounts, [2, 0, 1, 2]);
    // 20 June is partial under this cutoff and is dropped; 16 to 19 June: arrivals 0, 1, 1, 0 and deliveries 0, 2, 0, 1.
    assert.strictEqual(degraded.dcRatio, 1.5);
    assert.strictEqual(result.degradedCycleReason, 'below-coverage');
    // Eight complete days, 10 to 17 June. Earlier four: one item in flight for half of 10 June, all of
    // 11 June and half of 12 June, 2 item-days over 4 days = 0.5. Later four: three items in flight on
    // all four days, 12 item-days over 4 days = 3. Up 2.5, past the 0.5 tolerance; a stock has no good direction.
    assert.deepStrictEqual(result.wipTrendCopy, { context: '↑ 2.5 vs prior 4 days', caption: '<span class="delta">↑2.5</span>' });
    // MUTATION: reading any input back from the dashboard (the setting, the clock, the coverage cutoff,
    // or the rows) turns at least one assertion above red; the board is empty and its defaults differ.
  });

  test('follows the import format and the Time in Status presence handed in when the work items are the selection the dashboard holds', () => {
    const { state, getCycleTimeSeries, cycleUnavailableReason, headlineDurationFigures } = loadUploadedPage(null);
    const DAY = 86400000;
    const done = new Date(2024, 5, 20, 12); // noon local time, 20 June 2024
    const delivered = (key, cycleDays, timeline) => ({
      key, type: 'Story', labels: [], timeInStatus: {}, flagged: false,
      status: 'Done', statusCategory: 'Done', resolution: 'Done',
      created: new Date(done.getTime() - 2 * cycleDays * DAY), resolved: done, leadTime: 2 * cycleDays,
      ...(timeline ? { flow: { completedMs: done.getTime(), cycleDays, activeDays: cycleDays / 2, enteredActive: true, reopened: false, intervals: [] } } : {}),
    });
    // Only the presence of a Time in Status entry is read on this path, never its value.
    const withTimeInStatus = { ...delivered('S-1', 3, false), timeInStatus: { 'In Progress': 3 * DAY } };
    const cycleFigures = (f) => ({ cycleN: f.cycleN, cycleMedian: f.cycleMedian, cycleP85: f.cycleP85, cycleReason: f.cycleReason });
    Object.assign(state, {
      completionRule: 'statusCategory', abandonedRule: 'name', inputFormat: 'snapshot',
      statusCategoriesById: {}, statusCategoriesKeyedByName: false, inferredCategoryBaseline: {},
    });

    // Import format. The dashboard holds a snapshot export with Time in Status and no status categorised
    // To Do, so its own Cycle Time is unavailable. The caller hands in the same selection as a transition import.
    const timelineRows = [1, 2, 3, 4, 5].map(days => delivered(`T-${days}`, days, true));
    state.filtered = timelineRows;
    state.rows = [...timelineRows, withTimeInStatus];
    const own = getCycleTimeSeries();
    const dashboardFormat = cycleUnavailableReason(own);
    const ownFactsServed = headlineDurationFigures({ rows: state.filtered, allRows: state.rows, inputFormat: 'snapshot' }).cycleStats === own;
    const handedFormat = cycleFigures(headlineDurationFigures({ rows: state.filtered, allRows: state.rows, inputFormat: 'transitions' }));

    // Time in Status presence. The dashboard holds a snapshot export without Time in Status. The whole
    // export the caller hands in has one item that carries it.
    const plainRows = [delivered('P-1', 1, false), delivered('P-2', 2, false)];
    const callerExport = [...plainRows, withTimeInStatus];
    state.filtered = plainRows;
    state.rows = plainRows;
    const dashboardPresence = cycleUnavailableReason(getCycleTimeSeries());
    const handedPresence = headlineDurationFigures({ rows: state.filtered, allRows: callerExport, inputFormat: 'snapshot' }).cycleReason;

    // The other direction: an answer worked out for the caller's facts never becomes the dashboard's.
    state.filtered = plainRows.slice();
    const handedFirst = headlineDurationFigures({ rows: state.filtered, allRows: callerExport, inputFormat: 'snapshot' }).cycleReason;
    const dashboardAfter = cycleUnavailableReason(getCycleTimeSeries());
    const result = { dashboardFormat, ownFactsServed, handedFormat, dashboardPresence, handedPresence, handedFirst, dashboardAfter };

    const { cycleP85, ...handedRest } = handedFormat;
    closeTo(cycleP85, 4.4, 6);
    assert.deepStrictEqual({ ...result, handedFormat: handedRest }, {
      // Snapshot format, Time in Status present, no To Do status: the dashboard's own answer.
      dashboardFormat: 'no-todo-category',
      // The dashboard's own facts handed back in are served the series already built.
      ownFactsServed: true,
      // A transition import reads each item's own timeline: Cycle Times 1, 2, 3, 4, 5.
      handedFormat: { cycleN: 5, cycleMedian: 3, cycleReason: null },
      // No Time in Status anywhere the dashboard looks, so no item has a Cycle Time.
      dashboardPresence: 'below-coverage',
      // The caller's export has Time in Status and no To Do status.
      handedPresence: 'no-todo-category',
      handedFirst: 'no-todo-category',
      dashboardAfter: 'below-coverage',
    });
    // MUTATION: serving or keeping the per-refresh Cycle Time series without comparing the facts handed in
    // with the dashboard's own turns handedFormat, handedPresence or dashboardAfter red; never serving a
    // call that hands facts in turns ownFactsServed red.
  });
});

// existing behaviour
describe('throughputCoverageCutoffMs: one clock reading', () => {
  test('bounds the cutoff by the clock reading handed in and the evidence reach, whatever the wall clock reads', () => {
    const DAY = 86400000;
    const noon = (day) => Date.UTC(2024, 5, day, 12); // an instant, so no calendar or time zone enters
    const juneDay = (ms) => (ms - noon(0)) / DAY;
    const item = (updatedDay) => ({
      key: 'W-1', type: 'Story', labels: [], timeInStatus: {}, flagged: false,
      status: 'In Progress', statusCategory: 'In Progress', resolution: '',
      created: new Date(noon(10)), resolved: null, leadTime: null, updated: new Date(noon(updatedDay)),
    });
    // The wall clock reads 15 June, earlier than the reading handed in: a second look at the clock can
    // change the cutoff only when the clock has stepped back since the reading was taken.
    const { state, throughputCoverageCutoffMs } = loadUploadedPage(null, undefined, { now: noon(15) });
    Object.assign(state, {
      completionRule: 'statusCategory', abandonedRule: 'name', inputFormat: 'snapshot',
      statusCategoriesById: {}, statusCategoriesKeyedByName: false, inferredCategoryBaseline: {},
      dateRange: { from: null, to: null },
    });
    state.rows = [item(30)];
    const noReading = juneDay(throughputCoverageCutoffMs());
    const readingBeforeEvidence = juneDay(throughputCoverageCutoffMs(noon(22)));
    state.rows = [item(18)];
    const evidenceBeforeReading = juneDay(throughputCoverageCutoffMs(noon(22)));

    assert.deepStrictEqual({ noReading, readingBeforeEvidence, evidenceBeforeReading }, {
      // No reading handed in: the clock is read, and it caps evidence dated 30 June at 15 June.
      noReading: 15,
      // Reading 22 June, evidence to 30 June: the reading is the bound.
      readingBeforeEvidence: 22,
      // Reading 22 June, evidence to 18 June: the evidence reach is the bound.
      evidenceBeforeReading: 18,
    });
    // MUTATION: capping the evidence reach at a second read of the clock instead of the reading handed
    // in turns the last two red (both read 15).
  });
});

// existing behaviour
describe('SCC-only completion fallback', () => {
  test('Throughput counts SCC-only completions (blank Resolved), matching Delivered/getCompleted: calculation', () => {
    const { throughputBucketsForRows } = loadUploadedPage(null);
    // Headline-metric guard. throughputBucketsForRows must not hard-gate on
    // r.resolved and bucket on r.resolved only, or a Done item with a blank
    // Resolved but a populated Status Category Changed counting in Delivered /
    // Lead / Cycle (getCompleted accepts `resolved || SCC`) would vanish from
    // the Throughput chart, the Throughput KPI average, and the Monte Carlo
    // throughput history it samples — Delivered > throughput-integrated, the
    // forecast under-counting capability. The code mirrors getCompleted's
    // acceptance rule. Mutation proof: reintroduce `if (!r.resolved) return;`
    // (and bucket on r.resolved) → the sum below reads 1.

    // Direct unit on the bucketing core: a two-row completed cohort — one
    // with Resolved, one SCC-only (blank Resolved). Both must land in a bucket;
    // under a hard Resolved gate the SCC-only row drops and the sum is 1.
    const day = 86400000;
    const base = new Date('2025-03-03').getTime(); // a Monday → stable week bucket
    const cohort = [
      { resolved: new Date(base),  statusCategoryChanged: new Date(base) },            // has Resolved
      { resolved: null,            statusCategoryChanged: new Date(base + 1 * day) },   // SCC-only completion
    ];
    const buckets = throughputBucketsForRows(cohort, 'week');
    const unitSum = buckets.reduce((a, b) => a + b.count, 0);
    assert.strictEqual(unitSum, 2); // the SCC-only completion is counted, not dropped
  });
});

// "Reopened" rate: the share of DELIVERED items that left a Done-category status at
// least once after being completed (Done -> non-Done), a transition-only rework signal.
//
// The load-bearing fact: row.flow.decommitCount is structurally blind to this. For a done
// row the flow timeline is CAPPED at firstDoneEntryMs, so every post-Done transition is
// clamped to zero duration and excluded — a reopen-heavy board would read identically to a
// clean one. So countReopensFromDone reads the UNCAPPED raw r.transitions directly, via the
// same catOf resolver. Direct calculation proof lives in scripts/lib/completion-reopen.test.mjs.
// This integration test and the direct tests are mutation-proof against: a hardcoded 0 (REOPENED rows),
// an off-by-one / events-vs-items confusion (REOPENED-TWICE), a dropped same-instant guard
// (CONTROL), a missing born-in-Done seed (BORN-IN-DONE), and a missing abandoned guard
// (DONE->CANCELLED). The tile, and its absence on a
// snapshot import, is proven in tests/reopened-rate.spec.ts.
//
// EVERY committed transition fixture has ZERO Done->non-Done reopens (jira_transitions.csv,
// jira_transitions_rework.csv = in-process back-flow, not reopen), so a test against those
// would pass even with a hardcoded 0 — hence the hand-authored rows below.

// The long-format transition export header, one row per transition.
const H = 'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,Status Transition.authorEmail,Status Transition.date,Status Transition.from,Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';

// 1/<day>/2025 — month-first, with some days > 12 across a fixture so date-format detection
// locks M/d: with no day above 12 the order would be ambiguous.
const dt = (day) => `1/${day}/2025 9:00:00`;
const CREATED = dt(1);

// Emit one CSV row per transition for an issue, each [from, to, day]. issue-level fields repeat on each row.
function issueRows(key, trs, opts) {
  const ids = trs.map((_, i) => `${key}-t${i + 1}`);
  const idList = `"${ids.join(',')}"`;
  return trs.map(([from, to, day], i) =>
    [
      key,
      opts.status,
      opts.resolution,
      idList,
      'Alex',
      '',
      dt(day),
      from,
      ids[i],
      to,
      '',
      opts.status,
      opts.resolved,
      CREATED,
    ].join(','),
  );
}

const DONE = { status: 'Done', resolution: 'Done', resolved: dt(28) };
const CANCELLED = { status: 'Cancelled', resolution: "Won't Do", resolved: dt(28) };

// existing behaviour
describe('reopened — engine integration + decommit non-perturbation', () => {
  // CLEAN/ONCE/TWICE/PARK/BORN/CONTROL are Done (completed); CANCEL is abandoned.
  const rows = [
    issueRows('CLEAN', [['To Do', 'In Progress', 2], ['In Progress', 'Done', 5]], DONE),
    issueRows('ONCE', [['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'In Progress', 8], ['In Progress', 'Done', 11]], DONE),
    issueRows('TWICE', [['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'In Progress', 8], ['In Progress', 'Done', 11], ['Done', 'In Progress', 14], ['In Progress', 'Done', 17]], DONE),
    // PARK: a To-Do park at day5 (post-commitment, PRE-first-Done) → decommitCount 1; a reopen
    // at days 14-17 (POST-first-Done) → reopenCount 1. The two must stay independent.
    issueRows('PARK', [['To Do', 'In Progress', 2], ['In Progress', 'To Do', 5], ['To Do', 'In Progress', 8], ['In Progress', 'Done', 11], ['Done', 'In Progress', 14], ['In Progress', 'Done', 17]], DONE),
    issueRows('BORN', [['Done', 'In Progress', 2], ['In Progress', 'Done', 5]], DONE),
    issueRows('CONTROL', [['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'To Do', 20], ['To Do', 'Done', 20]], DONE),
    issueRows('CANCEL', [['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'Cancelled', 8]], CANCELLED),
  ];

  test('row.flow attaches uncapped reopens, capped decommitment and reopened booleans', () => {
    const { state } = loadUploadedPage([H, ...rows.flat()].join('\n'), 'reopened.csv');
    const get = (k) => state.rows.find((r) => r.key === k).flow;
    const out = {
      format: state.inputFormat,
      cleanDecommit: get('CLEAN').decommitCount,
      parkReopen: get('PARK').reopenCount,
      parkDecommit: get('PARK').decommitCount,
      cleanReopened: get('CLEAN').reopened,
      onceReopened: get('ONCE').reopened,
    };
    assert.strictEqual(out.format, 'transitions');
    assert.strictEqual(out.cleanDecommit, 0);
    // Non-perturbation: the post-Done reopen did NOT leak into the capped decommitCount,
    // which still sees only the pre-Done To-Do park.
    assert.strictEqual(out.parkReopen, 1);
    assert.strictEqual(out.parkDecommit, 1);
    assert.strictEqual(out.cleanReopened, false);
    assert.strictEqual(out.onceReopened, true);
  });
});

// existing behaviour
describe('export — CSV of computed fields', () => {
  // Over-blanking guard: a Status Transition timeline measures Cycle Time from
  // the commitment point, not by subtracting To Do time, so the blank Cycle
  // Time of a snapshot export with no To Do status does not apply to it.
  test('a Status Transition export keeps its exported Cycle Time when no status is categorised To Do', () => {
    const { state, Papa, buildMetricsCsv, isCompleted, refresh } = uploadFixture('jira_transitions.csv');
    assert.strictEqual(state.inputFormat, 'transitions');
    Object.keys(state.statusCategoriesById).forEach(id => {
      if (state.statusCategoriesById[id] === 'todo') state.statusCategoriesById[id] = 'active';
    });
    refresh();

    const parsed = Papa.parse(buildMetricsCsv(), { header: false }).data;
    const cycleIdx = parsed[0].indexOf('Cycle Time (days)');
    const cells = state.filtered
      .filter((r) => isCompleted(r) && r.flow && r.flow.cycleDays != null)
      .map((r) => ({
        exported: parsed.find(p => p[0] === r.key)[cycleIdx],
        expected: String(Math.round(r.flow.cycleDays * 10) / 10),
      }));
    assert.ok(cells.length > 0, 'the fixture must hold a delivered item with a timeline Cycle Time');
    cells.forEach(c => {
      assert.notStrictEqual(c.exported, '');
      assert.strictEqual(c.exported, c.expected);
    });
  });
});

// Commitment-aware abandoned vs. discarded.
//
// The distinction is the COMMITMENT POINT, not the resolution/status NAME. An item
// that exits without delivery is:
//   • ABANDONED — waste / downstream flow leak — if it crossed commitment (ever
//     entered an active/wait category), or
//   • DISCARDED — healthy options-filtering, neutral — if it never did.
//
// Before this change, isAbandoned/isDiscarded were pure name-matching, so they got
// the meaning backwards both ways. crossedCommitment() resolves the split via a
// 3-rung degrade ladder: transition timeline → snapshot [CHART] TiS dwell → name
// chooser (state.abandonedRule) when there is no history at all.
//
// The fixture is built so the COUNTS differ old-vs-new (new: 3 abandoned / 2
// discarded; old name-matching: 2 / 3), so the per-key classification is
// mutation-proof against a revert to name-matching; tests/abandoned-commitment.spec.ts pins the rendered counts.
const COMMITMENT_FIXTURE = 'jira_abandoned_commitment.csv';

function classify() {
  const { state, isAbandoned, isDiscarded, crossedCommitment, getCompleted } = uploadFixture(COMMITMENT_FIXTURE);
  const by = {};
  for (const r of state.rows) {
    by[r.key] = { ab: isAbandoned(r), di: isDiscarded(r), crossed: crossedCommitment(r) };
  }
  return {
    inputFormat: state.inputFormat,
    by,
    completedKeys: Array.from(getCompleted(state.rows), (r) => r.key).sort(),
  };
}

// existing behaviour
describe('commitment-aware abandoned vs. discarded — transition timeline', () => {
  test('the inversion: commitment position governs the split, not the name', () => {
    const out = classify();
    assert.strictEqual(out.inputFormat, 'transitions');

    // Crossed commitment (entered active/wait) → ABANDONED, regardless of name.
    // CM-AB-REJ1/REJ2 are named "Rejected" (old code → discarded). This is the
    // headline inversion: under name-matching these assertions go red.
    assert.deepStrictEqual(out.by['CM-AB-CROSS'], { ab: true, di: false, crossed: true });
    assert.deepStrictEqual(out.by['CM-AB-REJ1'], { ab: true, di: false, crossed: true });
    assert.deepStrictEqual(out.by['CM-AB-REJ2'], { ab: true, di: false, crossed: true });

    // Never crossed commitment (closed straight from To-Do) → DISCARDED, regardless
    // of name. CM-DI-DIRECT is "Cancelled"/"Won't Do" (old code → abandoned waste).
    assert.deepStrictEqual(out.by['CM-DI-DIRECT'], { ab: false, di: true, crossed: false });
    assert.deepStrictEqual(out.by['CM-DI-REJ'], { ab: false, di: true, crossed: false });
  });

  test('isCompleted invariant: only the labels move — cancelled items never enter the delivered cohort', () => {
    const out = classify();
    // The two genuine deliveries, and ONLY those, are completed. All four
    // not-delivered items (whether re-labelled abandoned or discarded) stay out.
    assert.deepStrictEqual(out.completedKeys, ['CM-DONE-1', 'CM-DONE-2']);
  });

  test('an abandoned-after-commitment item still gets a cycle time', () => {
    const { state } = uploadFixture(COMMITMENT_FIXTURE);
    const cyc = state.rows.find((r) => r.key === 'CM-AB-CROSS').flow.cycleDays;
    closeTo(cyc, 7, 5); // commitment Jan 3 → cancelled Jan 10
  });
});

// existing behaviour
describe('commitment-aware split — snapshot degrade ladder', () => {
  test('rung 2: snapshot + [CHART] TiS uses active/wait dwell, not the name', () => {
    const { state, isAbandoned, isDiscarded, crossedCommitment } = loadUploadedPage(null);
    // Snapshot mode, no transition timeline. statusCategoriesById maps the TiS ids.
    state.inputFormat = 'snapshot';
    state.abandonedRule = 'name';
    state.statusCategoriesById = { '1': 'todo', '2': 'active' };
    const base = Date.UTC(2024, 0, 1);
    // The dates are epoch milliseconds here, not Date objects.
    const mk = (tis) => ({
      type: 'Story', labels: [],
      created: base, resolved: base + 10 * 86400000,
      statusCategoryChanged: base + 10 * 86400000, updated: base + 10 * 86400000,
      resolution: "Won't Do", status: 'Cancelled', statusCategory: 'Done',
      timeInStatus: tis,
    });
    const worked = mk({ '1': 2 * 86400000, '2': 5 * 86400000 }); // dwelt in active → crossed
    const triaged = mk({ '1': 3 * 86400000 });                    // To-Do dwell only → never crossed
    const out = {
      worked: { ab: isAbandoned(worked), di: isDiscarded(worked), crossed: crossedCommitment(worked) },
      triaged: { ab: isAbandoned(triaged), di: isDiscarded(triaged), crossed: crossedCommitment(triaged) },
    };
    // Both are "Won't Do" — old name-matching calls BOTH abandoned. The TiS-dwell
    // rung splits them: the worked one is abandoned, the triaged one is discarded.
    assert.deepStrictEqual(out.worked, { ab: true, di: false, crossed: true });
    assert.deepStrictEqual(out.triaged, { ab: false, di: true, crossed: false });
  });

  test('rung 3: no history at all → name chooser, default preserves legacy behaviour', () => {
    const { state, isAbandoned, isDiscarded, crossedCommitment } = loadUploadedPage(null);
    state.inputFormat = 'snapshot';
    state.statusCategoriesById = {};
    const wontDo = { status: 'Cancelled', resolution: "Won't Do", type: 'Story', labels: [] }; // no flow, no TiS
    const rejected = { status: 'Rejected', resolution: '', type: 'Story', labels: [] };
    const res = {};
    state.abandonedRule = 'name';
    res.nameWontDo = { ab: isAbandoned(wontDo), di: isDiscarded(wontDo), crossed: crossedCommitment(wontDo) };
    res.nameRejected = { ab: isAbandoned(rejected), di: isDiscarded(rejected) };
    // The picker re-routes the untraceable bucket.
    state.abandonedRule = 'discarded';
    res.allDiscarded = { ab: isAbandoned(wontDo), di: isDiscarded(wontDo) };
    state.abandonedRule = 'abandoned';
    res.allAbandoned = { ab: isAbandoned(rejected), di: isDiscarded(rejected) };
    const out = res;
    // crossedCommitment is unknowable with no history → null → name chooser.
    assert.deepStrictEqual(out.nameWontDo, { ab: true, di: false, crossed: null });
    assert.deepStrictEqual(out.nameRejected, { ab: false, di: true });
    // 'discarded' rule: make no waste claim without proof. 'abandoned' rule: opposite.
    assert.deepStrictEqual(out.allDiscarded, { ab: false, di: true });
    assert.deepStrictEqual(out.allAbandoned, { ab: true, di: false });
  });

  test('rung 3: the name-overlap row resolves to ONE class (abandoned-wins), never BOTH', () => {
    const { state, crossedCommitment, isAbandoned, isDiscarded } = loadUploadedPage(null);
    state.inputFormat = 'snapshot';
    state.statusCategoriesById = {};
    state.abandonedRule = 'name';
    // The STATUS reads as discarded ('Rejected' → discardedByName) while the RESOLUTION
    // reads as abandoned ('Cancelled' → abandonedByName), so the two legacy name
    // predicates BOTH match the same row. No flow, no TiS → crossedCommitment null →
    // the no-history name-chooser arm, exactly where the old independent split
    // double-counted (tallied in BOTH Waste tiles).
    const overlap = { status: 'Rejected', resolution: 'Cancelled', type: 'Story', labels: [] };
    const out = {
      crossed: crossedCommitment(overlap),
      ab: isAbandoned(overlap),
      di: isDiscarded(overlap),
      both: isAbandoned(overlap) && isDiscarded(overlap),
    };
    // The single classifyCancelled seam gives exactly one class: abandoned-wins, never both.
    // Mutation: reverting to the independent isAbandoned/isDiscarded makes isDiscarded() also
    // true here (status contains 'rejected') → both === true → this goes red.
    assert.strictEqual(out.crossed, null);
    assert.strictEqual(out.both, false);
    assert.strictEqual(out.ab, true);
    assert.strictEqual(out.di, false);
  });
});

// computeAbandonedSignals hides the abandonment-trend arrow below two gates:
//   outer (index.html ~5962): eventsWithDates.length >= 8
//   inner (index.html ~5974): prevCommitted >= 4 && currCommitted >= 4
//     where prev = sorted.slice(0, floor(len/2)), curr = sorted.slice(floor(len/2)),
//     so prevCommitted = floor(len/2) and currCommitted = ceil(len/2).
// A test in tests/dashboard.spec.ts runs 16 events in an 8-8
// split — too much margin to feel either floor. These cases pin the EXACT minimum:
//   - raising the outer gate to >=9 makes the trend vanish at len=8
//   - raising the inner gate to >=5 makes it vanish at a 4/4 split
// Both currently pass unguarded; these tests turn each red. (LOWERING the gates is
// provably masked — the >=8 outer gate already forces both halves >=4 — so only the
// raising direction is live behaviour worth pinning.)

// Build `prevTotal` events dated earliest, then `currTotal` dated latest; the first
// `*Ab` rows of each half are abandoned ("Won't Do"), the rest completed ("Done"). With
// the earliest half all-abandoned and the latest all-completed we get a real downward
// trend (100% -> 0%). Each row's event date = its resolved timestamp (getCompletionDate),
// so the function's internal sort splits the halves exactly where we placed them.
function signalsFor(prevTotal, prevAb, currTotal, currAb) {
  const { state, isAbandoned, isCompleted, getCompletionDate, computeAbandonedSignals } = loadUploadedPage(null);
  state.completionRule = 'resolutionDone';
  const base = Date.UTC(2024, 0, 1);
  let day = 0;
  const rows = [];
  const push = (ab) => {
    const resolved = base + (day++) * 86400000;
    rows.push({
      type: 'Story', labels: [],
      created: resolved - 5 * 86400000,
      resolved, statusCategoryChanged: resolved, updated: resolved,
      resolution: ab ? "Won't Do" : 'Done',
      status: 'Done', statusCategory: 'Done',
    });
  };
  for (let i = 0; i < prevTotal; i++) push(i < prevAb);
  for (let i = 0; i < currTotal; i++) push(i < currAb);
  const abCount = rows.filter(r => isAbandoned(r)).length;
  const compCount = rows.filter(r => isCompleted(r)).length;
  const withDates = rows.filter(r => getCompletionDate(r) || r.updated).length;
  const sig = computeAbandonedSignals(rows);
  return { committedTotal: abCount + compCount, eventsWithDates: withDates, abCount, compCount, trend: sig.trend };
}

// existing behaviour
describe('computeAbandonedSignals — trend gate boundaries (len=8 / 4-4)', () => {
  test('len=8 with a 4/4 split reports a trend at the exact gate minimum', () => {
    const r = signalsFor(4, 4, 4, 0);
    // Preconditions keep the test honest: the cohort genuinely sits AT the boundary
    // (exactly 8 dated events, an even 4/4 abandoned/completed split, even halves).
    assert.strictEqual(r.committedTotal, 8);
    assert.strictEqual(r.eventsWithDates, 8);
    assert.strictEqual(r.abCount, 4);
    assert.strictEqual(r.compCount, 4);
    // Invariant: at the minimum sample (len=8, prev=curr=4) the trend IS reported.
    // Raising the outer gate to >=9 OR the inner per-half gate to >=5 turns this null.
    assert.notStrictEqual(r.trend, null);
    assert.strictEqual(r.trend.direction, 'down');   // earliest half 100% abandoned -> latest 0%
    assert.strictEqual(r.trend.prevWindow, 4);
    assert.strictEqual(r.trend.currWindow, 4);
  });

  test('len=7 suppresses the trend (one event below the floor)', () => {
    const r = signalsFor(4, 4, 3, 0);
    assert.strictEqual(r.committedTotal, 7);
    assert.strictEqual(r.eventsWithDates, 7);
    assert.strictEqual(r.trend, null);   // just under the 8-event floor: no spurious arrow
  });
});

// Abandoned work is counted, never timed: Kanban defines no duration for it. The signals
// (computeAbandonedSignals) and the Coach finding carry no age at abandonment, available or
// unavailable; count, rate, trend and composition are the only figures.
// The fixture is a vanilla snapshot export with no `[CHART] Time in Status` column: 6 abandoned and 6
// delivered items across Bug, Improvement and Story (not Sub-task, which the default
// state.childSplitExclusion drops), so no single type dominates the abandoned set.
// existing behaviour
describe('Abandoned work is counted, never timed', () => {
  test('the Abandoned tile, the Coach finding and the signals carry no age at abandonment: calculation', () => {
    const { state, computeAbandonedSignals, coachSignalDetail } = uploadFixture('jira_no_tis_abandoned.csv');
    const sig = computeAbandonedSignals(state.filtered);
    assert.strictEqual(state.inputFormat, 'snapshot');
    assert.strictEqual(sig.count, 6);
    assert.strictEqual(sig.rate, 50);
    assert.strictEqual('age' in sig, false);
    assert.strictEqual(sig.primary, 'trend');
    assert.strictEqual(sig.trend.direction, 'up');
    const coach = coachSignalDetail('postCommitAbandon', sig);
    assert.match(coach, figure('6 started items'));
    assert.match(coach, figure('50%'));
    assert.match(coach, /after commitment/);
    assert.match(coach, /rising/);
    // A stale signal carrying the removed age field, passed deliberately.
    const staleAge = coachSignalDetail('postCommitAbandon', {
      count: 3, rate: 100, primary: 'age', age: { avgDays: 6, n: 3, unavailableReason: null },
      trend: null, composition: null,
    });
    assert.strictEqual(staleAge, '3 started items were cancelled after commitment (100% of committed work).', 'a stale age can never be narrated');

    // Last, because it replaces the loaded status categories and the input format. Every
    // row spans 10 calendar days from Created to cancellation. With a To Do status the
    // snapshot rows would give an available age of 6 and primary 'age'; three abandoned
    // items with no trend and no composition lead with nothing.
    state.statusCategoriesById = { '1': 'todo', '2': 'active' };
    const DAY = 86400000;
    const base = Date.UTC(2024, 0, 1);
    const mk = (i, extra) => {
      const created = base + i * DAY;
      const resolved = created + 10 * DAY;
      return {
        type: 'Story', labels: [],
        created, resolved, statusCategoryChanged: resolved, updated: resolved,
        resolution: "Won't Do", status: 'Cancelled', statusCategory: 'Done',
        ...extra,
      };
    };
    const signals = (rows) => {
      const s = computeAbandonedSignals(rows);
      return { hasAge: 'age' in s, primary: s.primary };
    };
    const snapshot = signals([6, 4, 2].map((todoDays, i) => mk(i, {
      timeInStatus: { '1': todoDays * DAY, '2': (10 - todoDays) * DAY },
    })));
    state.inputFormat = 'transitions';
    state.statusCategoriesById = { 'In Progress': 'active' };
    const timeline = signals([4, 6, 8].map((cycleDays, i) => mk(i, {
      timeInStatus: {}, flow: { enteredActive: true, cycleDays },
    })));

    assert.deepStrictEqual(snapshot, { hasAge: false, primary: 'none' });
    assert.deepStrictEqual(timeline, { hasAge: false, primary: 'none' });
  });
});

// 03-state.js must not merge TWEAK_DEFAULTS over state with a SHALLOW
// Object.assign(state, TWEAK_DEFAULTS). blockerAgeBuckets ([3,7,14]) is the
// only non-primitive in TWEAK_DEFAULTS, so state.blockerAgeBuckets would alias the
// SAME array as TWEAK_DEFAULTS.blockerAgeBuckets — a setByPath write from the
// tweaks panel would mutate the defaults that getDefault reads, so the 'edited'
// pill would never show and Reset would silently no-op for the three bucket rows.
//
// TEETH: this goes RED if 03-state.js's merge reverts to the shallow
// Object.assign(state, TWEAK_DEFAULTS) — state.blockerAgeBuckets would again
// BE the TWEAK_DEFAULTS array, so mutating it writes through and the readback
// below observes 99 instead of the untouched literal default 3.
// existing behaviour
test('mutating state.blockerAgeBuckets does not write through to TWEAK_DEFAULTS', () => {
  // 01e supplies the usage constants 03 reads; 03 also reads IS_DESKTOP, which 01-live-connect supplies on the page.
  const { state, TWEAK_DEFAULTS } = loadPage(
    pageSource(['01e-usage-model', '03-state']), ['state', 'TWEAK_DEFAULTS'], { IS_DESKTOP: false, structuredClone }).page;
  assert.deepStrictEqual(structuredClone(TWEAK_DEFAULTS.blockerAgeBuckets), [3, 7, 14]);

  state.blockerAgeBuckets[0] = 99;
  // read back after the mutation
  const after = structuredClone(TWEAK_DEFAULTS.blockerAgeBuckets);

  assert.strictEqual(after[0], 3);
  assert.deepStrictEqual(after, [3, 7, 14]);
});
