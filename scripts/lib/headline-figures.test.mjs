import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { installHeadlineFixture } from '../../tests/_headline-fixture.mjs';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';

const sources = pageSource([
  '00-safe-html', '00a-live-issue-mapping', '01-live-connect', '01e-usage-model', '02c-transition-flow',
  '02d-percentiles', '02e-completion-reopen', '02f-date-calculations', '02g-workflow-classification',
  '02h-normalized-issues', '02i-duration-calculations', '02l-duration-display', '03-state', '04-csv-parsing',
  '04b-work-item-types', '05-filtering', '05b-throughput-pool', '06-metrics', '06a-metric-results', '07-breakdown',
  '07a-demand-capability', '09-abandoned-signals', '13a-blocked-history', '13b-headline-figures',
  '13c-headline-tiles', '13d-metric-tiles', '18c-time-charts', '20-helpers',
]);

// Author the fixture in the production realm so its dates keep native instanceof semantics.
function headlineFixture(computeHeadlineFigures, getCycleTimeSeries, timeInStatusDefect, effectiveStatusCategory, isCompleted, inputs) {
  const { DAY, at, midnight, now, coverageCutoffMs, rows, configurations, settingsFor, closed } = inputs;

  // Rows with a transition timeline, used only for the Work in Progress trend.
  const timelineRow = (key, status, statusCategory, resolution, created, resolved, leadTime, flow) => ({
    key, type: 'Story', labels: [], flagged: false, status, statusCategory, resolution,
    created, resolved, leadTime, timeInStatus: {}, flow,
  });
  const openFlow = (enteredActive, status, start, end) => ({
    completedMs: null, cycleDays: null, activeDays: null, enteredActive, reopened: false,
    intervals: [{ status, start, end }],
  });
  const trendRows = [
    timelineRow('G-1', 'Done', 'Done', 'Done', at(8), at(10), 2,
      { completedMs: at(10).getTime(), cycleDays: 1, activeDays: 1, enteredActive: true, reopened: false, intervals: [] }),
    timelineRow('G-2', 'Done', 'Done', 'Done', at(10), at(12), 2,
      { completedMs: at(12).getTime(), cycleDays: 2, activeDays: 2, enteredActive: true, reopened: false, intervals: [{ status: 'Doing', start: at(10).getTime(), end: at(12).getTime() }] }),
    ...['G-3', 'G-4', 'G-5'].map(key => timelineRow(key, 'Review', 'In Progress', '', new Date(midnight(14)), null, null,
      openFlow(true, 'Review', midnight(14), midnight(18)))),
    timelineRow('G-6', 'Backlog', 'To Do', '', new Date(midnight(10)), null, null,
      openFlow(false, 'Backlog', midnight(10), midnight(14))),
  ];

  const figuresUnder = (name) => {
    const { inputFormat, workflowConfig } = configurations[name];
    const settings = settingsFor(inputFormat);
    const ruleConfig = { ...workflowConfig, inputFormat };
    const ctx = computeHeadlineFigures({ rows, allRows: rows, settings, workflowConfig, now, coverageCutoffMs });
    const trend = computeHeadlineFigures({
      rows: trendRows, allRows: trendRows, settings, workflowConfig, now, coverageCutoffMs: midnight(18),
    });
    const unreadable = closed('U-1', 'Done', 'Done', 'Done', 19, 5, { Backlog: Infinity, Doing: 1 });
    const series = getCycleTimeSeries({
      rows: [...rows, unreadable], excludeUnworked: true,
      precomputed: { hasAnyTis: true, hasTodoCategorised: true, inputFormat }, workflowConfig: ruleConfig,
    });
    const card = (status, extra = {}) => ({
      key: 'GH', github: { state: 'OPEN', stateReason: null }, status, statusCategory: '', resolution: '',
      created: at(15), resolved: null, ...extra,
    });
    return {
      completed: ctx.completed.map((r) => r.key),
      wip: ctx.wip, abandoned: ctx.abandoned, discarded: ctx.discarded, committedTotal: ctx.committedTotal,
      abandonedCaption: ctx.abandonedCaption, abandonedContext: ctx.abandonedContext, abandonedDiag: String(ctx.abandonedDiag),
      leadN: ctx.leadN, leadMedian: ctx.leadMedian,
      cycleN: ctx.cycleN, cycleMedian: ctx.cycleMedian, sleDays: ctx.sleDays,
      flowEffPct: ctx.flowEffPct, flowEffN: ctx.flowEffN, flowEffActiveDefectCounts: ctx.flowEffActiveDefectCounts,
      waitMedian: ctx.waitMedian, waitN: ctx.waitN, waitDefectCounts: ctx.waitDefectCounts,
      bucketCounts: ctx.buckets.map((b) => b.count),
      dcArrival: ctx.dc.arrivalRate, dcThroughput: ctx.dc.throughputRate,
      dcRatio: ctx.dc.ratio, dcBand: ctx.dc.band, dcPeriods: ctx.dc.window,
      dcSpark: ctx.dc.spark.map((p) => [p.date.getDate(), p.a, p.t]),
      blockedCount: ctx.blockedCount, blockedContext: ctx.blockedContext,
      wipTrendCopy: trend.wipTrendCopy,
      seriesEdge: {
        computableCount: series.computableCount, unreadableExcludedCount: series.unreadableExcludedCount,
        skewExcludedCount: series.skewExcludedCount, unworkedExcluded: series.unworkedExcluded,
      },
      ruleEdges: {
        activeDefect: timeInStatusDefect({ timeInStatus: { Doing: Infinity, Review: -DAY } }, 'active', { workflowConfig: ruleConfig }),
        githubCategory: effectiveStatusCategory(card('Review'), { workflowConfig: ruleConfig }),
        githubDelivered: isCompleted(card('Done', { resolved: at(19) }), { workflowConfig: ruleConfig }),
        statusCategoryRule: isCompleted(
          { status: 'Review', statusCategory: 'Done', resolution: '', resolved: at(19) },
          { workflowConfig: { ...ruleConfig, completionRule: 'statusCategory' } }),
        prototypeNamedStatus: effectiveStatusCategory({ status: 'constructor', statusCategory: 'Done' }, { workflowConfig: ruleConfig }),
      },
    };
  };

  const netFlowUnder = (name, settingOverrides) => {
    const { inputFormat, workflowConfig } = configurations[name];
    const { dc, dcCaption } = computeHeadlineFigures({
      rows, allRows: rows, settings: { ...settingsFor(inputFormat), ...settingOverrides }, workflowConfig, now, coverageCutoffMs,
    });
    return { ratio: dc.ratio, band: dc.band, window: dc.window, throughputRate: dc.throughputRate, caption: dcCaption };
  };

  const netFlowContextUnder = (name, settingOverrides, cutoffDay = 22) => {
    const { inputFormat, workflowConfig } = configurations[name];
    return computeHeadlineFigures({
      rows, allRows: rows, settings: { ...settingsFor(inputFormat), ...settingOverrides }, workflowConfig,
      now: at(cutoffDay), coverageCutoffMs: midnight(cutoffDay),
    }).dcContext;
  };

  return { rows, configurations, settingsFor, now, coverageCutoffMs, figuresUnder, netFlowUnder, netFlowContextUnder };
}

function freshFixture() {
  return loadPage(`${sources}\n;(${installHeadlineFixture.toString()})();`, [
    'state',
    `fixture: (${headlineFixture.toString()})(
      computeHeadlineFigures, getCycleTimeSeries, timeInStatusDefect, effectiveStatusCategory, isCompleted, globalThis.headlineFixture
    )`,
  ], { window: {}, structuredClone }).page;
}

// The hand-worked figures. Percentiles use linear interpolation at index (p / 100)(n - 1).
const EXPECTED = {
  // A: delivered is a resolution of exactly "Done" (D-1 to D-4). The status map is keyed by name
  // and only Review differs from the inferred baseline, so only Review rows take the map (wait).
  A: {
    completed: ['D-1', 'D-2', 'D-3', 'D-4'],
    wip: 2, // W-1, W-3
    // The four cancelled items with active or wait time are abandoned or not by that time; the two
    // with no history follow the abandoned rule, which files both as abandoned here.
    abandoned: 5, discarded: 1, committedTotal: 9,
    abandonedCaption: '55.6% of committed',
    abandonedContext: '55.6% of 9 committed · ↑ 100.0pp vs earlier events',
    // Types are Story 2, Bug 2, Task 1 (top share 40%, below the 50% threshold) and no labels, so
    // composition does not lead. Of 9 dated events the earlier 4 are all delivered (0%) and the later
    // 5 are all abandoned (100%), the same trend as the context above.
    abandonedDiag: /Abandonment rate rose from <strong>0\.0%<\/strong>\s+to <strong>100\.0%<\/strong> across the window\./,
    leadN: 4, leadMedian: 7,
    cycleN: 4, cycleMedian: 3.5, // Cycle Times 3, 4, 5, 1
    sleDays: 5, // ceiling of 4.55
    flowEffPct: '75.0', flowEffN: 3, // 6 active days over 8
    flowEffActiveDefectCounts: { unreadable: 0, negative: 1, contradictory: 0 },
    waitMedian: 1, waitN: 3,
    waitDefectCounts: { unreadable: 0, negative: 1, contradictory: 0 },
    bucketCounts: [2, 0, 1, 1, 0],
    // Net Flow counts the 4 days 18 to 21 Jun (the cutoff is 22 Jun 00:00). Created in them: W-3, X-4 and X-5 on
    // 18 Jun, X-1 and X-2 on 19 Jun = 5, so 5 / 4 = 1.25 a day. Delivered: D-3 on 19 Jun and D-4 on 20 Jun = 2, so
    // 2 / 4 = 0.5 a day; ratio 0.5 / 1.25 = 0.4, red.
    dcArrival: 1.25, dcThroughput: 0.5,
    dcRatio: 0.5 / 1.25, dcBand: 'red', dcPeriods: 4,
    // The last eight days as [day, created, delivered], the daily counts behind the rates above.
    dcSpark: [[13, 1, 0], [14, 0, 0], [15, 1, 0], [16, 1, 0], [17, 1, 2], [18, 3, 0], [19, 2, 1], [20, 0, 1]],
    blockedCount: 1, blockedContext: 'of 2 WIP · 50% · oldest 10d',
    wipTrendCopy: { context: '', caption: '' },
    seriesEdge: { computableCount: 4, unreadableExcludedCount: 1, skewExcludedCount: 0, unworkedExcluded: 0 },
    ruleEdges: { activeDefect: 'unreadable', githubCategory: 'wait', githubDelivered: true, statusCategoryRule: false, prototypeNamedStatus: 'done' },
  },
  // B: delivered needs a Done status category and any resolution. A transition import takes the
  // category from the status map by status name, so D-5 and D-6 qualify and D-4 (Review, active)
  // is in progress instead. The no-history cancellations are both filed as discarded.
  B: {
    completed: ['D-1', 'D-2', 'D-3', 'D-5', 'D-6'],
    wip: 4, // W-1, W-2, W-3, D-4
    abandoned: 3, discarded: 3, committedTotal: 8,
    abandonedCaption: '37.5% of committed',
    abandonedContext: '37.5% of 8 committed · ↑ 75.0pp vs earlier events',
    // Only 3 abandoned items, so there is no composition. Of 8 dated events the earlier 4 are all
    // delivered (0%) and the later 4 hold 3 abandoned (75%), the same trend as the context above.
    abandonedDiag: /Abandonment rate rose from <strong>0\.0%<\/strong>\s+to <strong>75\.0%<\/strong> across the window\./,
    leadN: 5, leadMedian: 8,
    cycleN: 5, cycleMedian: 4, // Cycle Times 3, 4, 5, 6, 2
    sleDays: 6, // ceiling of 5.4
    flowEffPct: '40.0', flowEffN: 5, // 8 active days over 20
    flowEffActiveDefectCounts: { unreadable: 0, negative: 0, contradictory: 0 },
    waitMedian: 3, waitN: 5,
    waitDefectCounts: { unreadable: 0, negative: 0, contradictory: 0 },
    bucketCounts: [2, 0, 1, 2, 0],
    // The same 4 days, 18 to 21 Jun: 5 created, 1.25 a day. Delivered: D-3 on 19 Jun and two on 20 Jun = 3, so
    // 3 / 4 = 0.75 a day; ratio 0.75 / 1.25 = 0.6, red.
    dcArrival: 1.25, dcThroughput: 0.75,
    dcRatio: 0.75 / 1.25, dcBand: 'red', dcPeriods: 4,
    // The last eight days as [day, created, delivered], the daily counts behind the rates above.
    dcSpark: [[13, 1, 0], [14, 0, 0], [15, 1, 0], [16, 1, 0], [17, 1, 2], [18, 3, 0], [19, 2, 1], [20, 0, 2]],
    blockedCount: 2, blockedContext: 'of 4 WIP · 50% · oldest 10d',
    // The trend rows' daily grid runs from the first completion, 10 Jun, to the day before the 18 Jun 00:00
    // cutoff: 10 to 17 Jun = 8 days, fewer than the 2 × 14 = 28 a 14-day comparison needs, so no WIP trend.
    wipTrendCopy: { context: '', caption: '' },
    seriesEdge: { computableCount: 5, unreadableExcludedCount: 0, skewExcludedCount: 0, unworkedExcluded: 0 },
    ruleEdges: { activeDefect: 'negative', githubCategory: 'active', githubDelivered: true, statusCategoryRule: false, prototypeNamedStatus: 'done' },
  },
};

test('computes the headline figures from hand-built work items under two workflow configurations, with no board loaded and the dashboard untouched', () => {
  const { state, fixture } = freshFixture();
  const dashboardConfig = () => structuredClone([
    state.completionRule, state.abandonedRule, state.inputFormat,
    state.statusCategoriesById, state.statusCategoriesKeyedByName, state.inferredCategoryBaseline,
  ]);
  const before = dashboardConfig();
  const A = fixture.figuresUnder('A');
  const B = fixture.figuresUnder('B');

  for (const [actual, expected] of [[A, EXPECTED.A], [B, EXPECTED.B]]) {
    const { abandonedDiag, ...figures } = actual;
    const { abandonedDiag: diagnosticPattern, ...expectedFigures } = expected;
    assert.match(abandonedDiag, diagnosticPattern);
    assert.deepStrictEqual(structuredClone(figures), expectedFigures);
  }
  // No board is loaded and the dashboard's own configuration is neither A's nor B's, so every
  // figure above came from the configuration handed in.
  assert.equal(state.rows.length, 0);
  assert.equal(state.filtered.length, 0);
  assert.equal(state.completionRule, 'statusCategory');
  assert.deepStrictEqual(dashboardConfig(), before);
});

test('gives the same figures for the same inputs whatever workflow configuration the dashboard holds', () => {
  const { state, fixture } = freshFixture();
  const { configurations, figuresUnder } = fixture;
  const hold = name => Object.assign(state, {
    ...configurations[name].workflowConfig, inputFormat: configurations[name].inputFormat,
  });
  const untouchedA = figuresUnder('A');
  const untouchedB = figuresUnder('B');
  // Each configuration is computed again while the dashboard holds the other one.
  hold('B');
  const ruleDuringA = state.completionRule;
  const underOtherA = figuresUnder('A');
  hold('A');
  const ruleDuringB = state.completionRule;
  const underOtherB = figuresUnder('B');

  assert.equal(ruleDuringA, 'both');
  assert.equal(ruleDuringB, 'resolutionDone');
  assert.deepStrictEqual(structuredClone(underOtherA), structuredClone(untouchedA));
  assert.deepStrictEqual(structuredClone(underOtherB), structuredClone(untouchedB));
  // The two configurations give different figures, so the equalities above are not two empty results.
  assert.notDeepStrictEqual(structuredClone(untouchedA), structuredClone(untouchedB));
  assert.equal(state.rows.length, 0);
  assert.equal(state.filtered.length, 0);
});

// Authored in the production realm so the rows keep native Date semantics.
function leadFiguresWithBackdatedItem(headlineLeadFigures, computeLeadTime, inputs) {
  const { configurations, closed } = inputs;
  const rows = [1, 2, 4, 8, 10].map((lead, i) => closed(`L-${i + 1}`, 'Done', 'Done', 'Done', 12 + i, lead, {}));
  const backdated = closed('R-1', 'Done', 'Done', 'Done', 12, -5, {});
  computeLeadTime(backdated);
  const workflowConfig = { ...configurations.A.workflowConfig, inputFormat: 'snapshot' };
  const { leadN, leadDist } = headlineLeadFigures([...rows, backdated], { workflowConfig });
  return { leadN, leadDist };
}

test('headline Lead figures leave out an item completed before its Created date', () => {
  const { leadN, leadDist } = loadPage(`${sources}\n;(${installHeadlineFixture.toString()})();`,
    [`...(${leadFiguresWithBackdatedItem.toString()})(headlineLeadFigures, computeLeadTime, globalThis.headlineFixture)`],
    { window: {}, structuredClone }).page;
  // Six items are delivered, but the one completed before it was created has no Lead Time, so the
  // figures are those of Lead Times 1, 2, 4, 8 and 10 by linear interpolation at index (p / 100)(n - 1).
  assert.equal(leadN, 5);
  const expected = { p50: 4, p70: 7.2, p85: 8.8, p95: 9.6, p98: 9.84 };
  for (const [name, value] of Object.entries(expected)) assert.ok(Math.abs(leadDist[name] - value) < 1e-9, `${name} ${leadDist[name]}`);
});

// Authored in the production realm so the rows keep native Date semantics.
function abandonedThresholdProbe(computeAbandonedSignals, inputs) {
  const { configurations, closed } = inputs;
  const rows = [
    ['T-1', 'Bug'], ['T-2', 'Bug'], ['T-3', 'Bug'], ['T-4', 'Story'], ['T-5', 'Story'],
  ].map(([key, type]) => closed(key, 'Cancelled', 'Done', "Won't Do", 21, 2, {}, type));
  const workflowConfig = { ...configurations.A.workflowConfig, inputFormat: 'snapshot' };
  return [50, '50', null, undefined, 70, '70', 'abc'].map(concentrationThreshold =>
    computeAbandonedSignals(rows, { concentrationThreshold, workflowConfig }));
}

test('a stored concentration threshold compares by coercion and an unreadable one never leads with composition', () => {
  const { results } = loadPage(`${sources}\n;(${installHeadlineFixture.toString()})();`,
    [`results: (${abandonedThresholdProbe.toString()})(computeAbandonedSignals, globalThis.headlineFixture)`],
    { window: {}, structuredClone }).page;
  // Five abandoned items, three of them Bugs, are 60% Bug. Five dated events sit below the trend's gate of eight.
  const composition = { kind: 'type', key: 'Bug', count: 3, share: 60, total: 5 };
  const primaries = ['composition', 'composition', 'composition', 'composition', 'none', 'none', 'none'];

  assert.deepStrictEqual(structuredClone(results), primaries.map(primary =>
    ({ count: 5, rate: 100, trend: null, composition, primary })));
});

// Authored in the production realm so the rows keep the production helpers' semantics.
function blockedHistoryProbe(headlineBlockedHistory) {
  const DAY = 86400000;
  const blockedFor = days => ({ key: `B-${days}`, flow: { blocked: { totalBlockedMs: days * DAY, totalBlockedDays: days, timesBlocked: 1 } } });
  return [
    headlineBlockedHistory([{ key: 'C-1' }], false),
    headlineBlockedHistory([{ key: 'C-1' }], true),
    headlineBlockedHistory([{ key: 'B-1', flow: { blocked: {} } }], false),
    headlineBlockedHistory([blockedFor(2), blockedFor(4), blockedFor(6)], false),
  ];
}

test('an unavailable blocked history has no context field', () => {
  const { results } = loadPage(sources,
    [`results: (${blockedHistoryProbe.toString()})(headlineBlockedHistory)`],
    { window: {}, structuredClone }).page;

  assert.deepStrictEqual(structuredClone(results), [
    { blockedHistAvailable: false, blockedHistSentence: ' Historical blocked-time per item needs live changelog data, which a CSV export doesn’t carry.' },
    { blockedHistAvailable: false, blockedHistSentence: ' GitHub label history is incomplete. Reload the Project; inspect its label timeline if this persists.' },
    { blockedHistAvailable: true, blockedHistSentence: ' No impediment-flag history was found for these items.', blockedHistContext: '' },
    { blockedHistAvailable: true, blockedHistSentence: ' Historically, items that were blocked spent a median of 4.0d blocked across 3 episodes.', blockedHistContext: '4.0d blocked (median)' },
  ]);
});

// Authored in the production realm so the records keep the production helpers' semantics.
function damagedBlockedHistoryProbe(headlineBlockedHistory) {
  const DAY = 86400000;
  const row = (key, blocked) => ({ key, flow: { blocked } });
  const healthy = row('B-4', { totalBlockedMs: 4 * DAY, totalBlockedDays: 4, timesBlocked: 1 });
  const missingDays = row('B-2', { totalBlockedMs: 2 * DAY, timesBlocked: 1 });
  const textTimes = row('B-3', { totalBlockedMs: 2 * DAY, totalBlockedDays: 2, timesBlocked: '2' });
  const contradictory = row('B-5', { totalBlockedMs: DAY, totalBlockedDays: 0, timesBlocked: 1 });
  return [
    headlineBlockedHistory([missingDays], false),
    headlineBlockedHistory([missingDays, healthy], false),
    headlineBlockedHistory([textTimes, healthy], false),
    headlineBlockedHistory([missingDays, textTimes, healthy], false),
    headlineBlockedHistory([contradictory, healthy], false),
  ];
}

test('a damaged stored blocked record makes the blocked history unavailable with its reason and next action', () => {
  const { results } = loadPage(sources,
    [`results: (${damagedBlockedHistoryProbe.toString()})(headlineBlockedHistory)`],
    { window: {}, structuredClone }).page;
  const one = {
    blockedHistAvailable: false, blockedHistDamaged: true,
    blockedHistSentence: ' Historical blocked time is unavailable: 1 saved blocked record is damaged. Load the board from Jira again to rebuild it.',
  };
  const two = {
    ...one,
    blockedHistSentence: ' Historical blocked time is unavailable: 2 saved blocked records are damaged. Load the board from Jira again to rebuild them.',
  };

  assert.deepStrictEqual(structuredClone(results), [one, one, one, two, one]);
});

// Authored in the production realm so the rows keep native Date semantics.
function damagedBlockedTipProbe(computeHeadlineFigures, inputs) {
  const { rows, configurations, settingsFor, now, coverageCutoffMs, DAY } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  const unflagged = rows.map(r => ({ ...r, flagged: false }));
  unflagged[0] = { ...unflagged[0], flow: { blocked: { totalBlockedMs: 2 * DAY, timesBlocked: 1 } } };
  const { blockedCount, blockedTip, blockedContext } = computeHeadlineFigures({
    rows: unflagged, allRows: unflagged, settings: settingsFor(inputFormat), workflowConfig, now, coverageCutoffMs,
  });
  return { blockedCount, blockedTip, blockedContext };
}

test('the currently blocked tip does not send a damaged blocked record to the CSV Flagged hint', () => {
  const { blockedCount, blockedTip, blockedContext } = loadPage(`${sources}\n;(${installHeadlineFixture.toString()})();`,
    [`...(${damagedBlockedTipProbe.toString()})(computeHeadlineFigures, globalThis.headlineFixture)`],
    { window: {}, structuredClone }).page;

  assert.equal(blockedCount, 0);
  assert.ok(blockedTip.includes('None right now.'), blockedTip);
  assert.ok(blockedTip.includes(' Historical blocked time is unavailable: 1 saved blocked record is damaged. Load the board from Jira again to rebuild it.'), blockedTip);
  assert.ok(!blockedTip.includes('Flagged” field'), blockedTip);
  assert.ok(!blockedContext.includes('NaN'), blockedContext);
  assert.ok(!blockedContext.includes('blocked (median)'), blockedContext);
});

test('gives Net Flow the band its settings choose and no ratio for a window with no arrivals', () => {
  const { fixture } = freshFixture();
  const netFlow = overrides => structuredClone(fixture.netFlowUnder('A', overrides));
  // Day mode, window 4 days = 18 to 21 Jun: 5 created and 2 delivered (see EXPECTED A), so 1.25 and 0.5 a day and a
  // ratio of 0.5 / 1.25 = 0.4. That is red by default, green once the green cutoff is 0.35 or less, and amber
  // once the amber cutoff is 0.35 or less.
  const growing = { ratio: 0.5 / 1.25, band: 'green', window: 4, throughputRate: 0.5, caption: 'Backlog growing' };

  assert.deepStrictEqual(netFlow({ dcGreenRatio: 0.35 }), growing);
  assert.deepStrictEqual(netFlow({ dcAmberRatio: 0.35 }), { ...growing, band: 'amber' });
  // A cutoff equal to the ratio itself: green is inclusive (0.4 >= 0.4) and red is strict (0.4 < 0.4 is false).
  assert.deepStrictEqual(netFlow({ dcGreenRatio: 0.4 }), growing);
  assert.deepStrictEqual(netFlow({ dcAmberRatio: 0.4 }), { ...growing, band: 'amber' });
  // Window 2 days = 20 and 21 Jun: nothing is created on either day (the last creation is 19 Jun) and D-4 is
  // delivered on 20 Jun, so 0 arrivals and 1 / 2 = 0.5 deliveries a day.
  assert.deepStrictEqual(netFlow({ dcWindow: 2 }), {
    ratio: null, band: 'unknown', window: 2, throughputRate: 0.5, caption: 'Backlog draining',
  });
});

// The Net Flow line names its window in days whatever the Throughput setting: the rates stay per day or per week,
// but the window is counted in days.
test('the Net Flow line names its window in days', () => {
  const { fixture } = freshFixture();
  const context = (overrides, cutoffDay) => fixture.netFlowContextUnder('A', overrides, cutoffDay);

  // Day mode, window 4 days: arrivals outpace deliveries (ratio 0.4).
  assert.ok(context({}).includes(' avg per day over the last 4 days'), context({}));
  // Window 2 days, 20 and 21 Jun: no arrivals and one delivery, so the board is draining.
  const draining = context({ dcWindow: 2 });
  assert.ok(draining.includes(' avg per day over the last 2 days'), draining);
  assert.ok(draining.endsWith(' backlog draining'), draining);
  // Week mode, window 1 week = 7 days, 15 to 21 Jun: 8 created and 4 delivered (rates per week).
  const week = context({ throughputPeriod: 'week', dcWindow: 1 });
  assert.ok(week.includes(' avg per week over the last 7 days'), week);
  // Cutoff 10 Jul 00:00 (day 40), week mode, window 1 week = 7 days, 3 to 9 Jul: nothing is created or delivered, so
  // the board is idle, named in days (the week-bucket copy said "1 week").
  assert.equal(context({ throughputPeriod: 'week', dcWindow: 1 }, 40), 'no arrivals or delivery in the last 7 days');
  // Day mode, same cutoff, window 1 day: the singular.
  assert.equal(context({ dcWindow: 1 }, 40), 'no arrivals or delivery in the last 1 day');
});

// Authored in the production realm so the rows keep native Date semantics. Each delivery is a
// Done item on the given June 2024 day (a day past 30 rolls into July); six items are started.
function throughputWeekRows(inputs, deliveryDays) {
  const { at, closed } = inputs;
  const delivered = deliveryDays.map((day, i) => closed(`D-${i}`, 'Done', 'Done', 'Done', day, 2, {}));
  const started = Array.from({ length: 6 }, (_, i) => ({
    key: `W-${i}`, type: 'Story', labels: [], flagged: false, status: 'Doing', statusCategory: 'In Progress',
    resolution: '', created: at(1), resolved: null, leadTime: null, timeInStatus: {},
  }));
  return [...delivered, ...started];
}

const throughputProbeSource = `${sources}\n;(${installHeadlineFixture.toString()})();\n${throughputWeekRows.toString()}`;
const inProductionRealm = (probe, call) => structuredClone(loadPage(
  throughputProbeSource, [`result: (${probe.toString()})(${call})`], { window: {}, structuredClone }).page.result);

// Weeks from Mon 3 Jun to Mon 1 Jul 2024 hold 2, 4, 0, 5 and 1 deliveries.
const FIVE_WEEK_DELIVERY_DAYS = [5, 6, 10, 11, 12, 13, 24, 25, 26, 27, 28, 32];

// Authored in the production realm so the rows keep native Date semantics.
function throughputAverageProbe(computeHeadlineFigures, rows, inputs) {
  const { configurations, settingsFor, midnight } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  const settings = { ...settingsFor(inputFormat), throughputPeriod: 'week' };
  const now = new Date(2024, 6, 15, 12);
  return [
    [midnight(5), new Date(2024, 6, 3, 12).getTime()],
    [midnight(5), new Date(2024, 6, 8).getTime()],
    [null, new Date(2024, 6, 3, 12).getTime()],
    [midnight(3), new Date(2024, 6, 8).getTime()],
    [new Date(2024, 4, 29).getTime(), new Date(2024, 6, 8).getTime()],
    [null, new Date(2024, 6, 15).getTime()],
  ].map(([coverageFloorMs, coverageCutoffMs]) => {
    const { avgTput, wipCaption } = computeHeadlineFigures({
      rows, allRows: rows, settings, workflowConfig, now, coverageFloorMs, coverageCutoffMs,
    });
    return { avgTput, wipCaption };
  });
}

test('the throughput average and weeks-to-clear caption count a partial first or last week by its covered days and keep quiet days as zero', () => {
  const results = inProductionRealm(throughputAverageProbe,
    `computeHeadlineFigures, throughputWeekRows(globalThis.headlineFixture, ${JSON.stringify(FIVE_WEEK_DELIVERY_DAYS)}), globalThis.headlineFixture`);
  const pace = weeks => `≈ ${weeks} weeks at this pace`;

  // All 12 deliveries (Wed 5 Jun to Tue 2 Jul) fall in every window below, and 6 items are started. Coverage opens
  // on the later of the window start and the day of the earliest delivery, Wed 5 Jun, and ends at the midnight
  // that starts the cutoff's day. Weeks to clear = 6 / average.
  assert.deepStrictEqual(results, [
    // Cutoff Wed 3 Jul 12:00 ends coverage at Wed 3 Jul 00:00: 5 to 30 Jun (26) + 1, 2 Jul (2) = 28 days;
    // 12 / 28 × 7 = 3; 6 / 3 = 2.0.
    { avgTput: 12 / 28 * 7, wipCaption: pace('2.0') },
    // Cutoff Mon 8 Jul 00:00: 5 Jun to 7 Jul = 26 + 7 = 33 days; 12 / 33 × 7 = 2.545455; 6 / 2.545455 = 2.357.
    { avgTput: 12 / 33 * 7, wipCaption: pace('2.4') },
    // No window start: the earliest delivery bounds coverage at Wed 5 Jun, as case 1: 28 days; 12 / 28 × 7 = 3; 2.0.
    { avgTput: 12 / 28 * 7, wipCaption: pace('2.0') },
    // A window start on Mon 3 Jun is before the first delivery, so coverage still opens Wed 5 Jun: 33 days as case 2.
    { avgTput: 12 / 33 * 7, wipCaption: pace('2.4') },
    // A window start in May is likewise bounded by the first delivery: 33 days as case 2.
    { avgTput: 12 / 33 * 7, wipCaption: pace('2.4') },
    // Cutoff Mon 15 Jul 00:00: 5 Jun to 14 Jul = 26 + 14 = 40 days, the quiet days after the last delivery counted
    // as zeros; 12 / 40 × 7 = 2.1; 6 / 2.1 = 2.857.
    { avgTput: 12 / 40 * 7, wipCaption: pace('2.9') },
  ]);
});

// Authored in the production realm so the rows keep native Date semantics.
function startOfWindowProbe(computeKpiContext, state, rows, inputs) {
  const { configurations } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  // The selection before date filtering holds no row, so only the rows in view bound coverage.
  Object.assign(state, workflowConfig, { inputFormat, throughputPeriod: 'week', rows, filtered: rows, filteredNoDate: [] });
  return [new Date(2024, 5, 5), new Date(2024, 5, 10), new Date('not a date')].map(from => {
    state.dateRange = { from, to: null };
    return computeKpiContext().avgTput;
  });
}

test('computeKpiContext hands the start of the global date window to the throughput average, and a damaged start reads as no window', () => {
  const results = inProductionRealm(startOfWindowProbe,
    `computeKpiContext, state, throughputWeekRows(globalThis.headlineFixture, ${JSON.stringify(FIVE_WEEK_DELIVERY_DAYS)}), globalThis.headlineFixture`);

  // The data ends at the last delivery, Tue 2 Jul 12:00, so coverage ends at Tue 2 Jul 00:00 and that delivery is left out.
  assert.deepStrictEqual(results, [
    // The window opens on Wed 5 Jun, the day of the first delivery: 5 to 30 Jun (26) + 1 Jul (1) = 27 days
    // holding 11 deliveries; 11 / 27 × 7 = 2.851852.
    11 / 27 * 7,
    // The window opens on Mon 10 Jun, after the first delivery: 10 to 30 Jun (21) + 1 Jul (1) = 22 days
    // holding the 9 deliveries of 10 to 13 Jun and 24 to 28 Jun; 9 / 22 × 7 = 2.863636.
    9 / 22 * 7,
    // A damaged start reads as no window, so the first delivery in view bounds coverage: Wed 5 Jun, as the
    // first case: 11 / 27 × 7. Without a bound it would read as no average (the false "Under a week in view").
    11 / 27 * 7,
  ]);
});

// Authored in the production realm so the rows keep native Date semantics.
function noFullWeekProbe(computeHeadlineFigures, buildSpeedKpis, rows, inputs) {
  const { configurations, settingsFor, midnight } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  const settings = { ...settingsFor(inputFormat), throughputPeriod: 'week' };
  const now = new Date(2024, 6, 15, 12);
  return [
    [null, new Date(2024, 5, 7, 18).getTime()],
    [midnight(5), midnight(10)],
  ].map(([coverageFloorMs, coverageCutoffMs]) => {
    const ctx = computeHeadlineFigures({ rows, allRows: rows, settings, workflowConfig, now, coverageFloorMs, coverageCutoffMs });
    const tile = buildSpeedKpis(ctx).find(k => k && k.id === 'throughput');
    return {
      avgTput: ctx.avgTput, throughputCaption: ctx.throughputCaption, throughputContext: ctx.throughputContext,
      wipCaption: ctx.wipCaption, wipContext: ctx.wipContext,
      tile: { value: tile.value, unit: tile.unit, caption: tile.caption, context: tile.context },
    };
  });
}

test('with no full week in view the throughput average is unavailable with its reason, and the weeks-to-clear caption falls back', () => {
  const results = inProductionRealm(noFullWeekProbe,
    `computeHeadlineFigures, buildSpeedKpis, throughputWeekRows(globalThis.headlineFixture, [5, 6]), globalThis.headlineFixture`);
  const throughputCaption = 'Under a week in view';
  const contextFor = days => `The loaded data or the date range covers ${days} days; the average needs at least 7 days. Widen the date range or load more history.`;
  const unavailable = throughputContext => ({
    avgTput: null, throughputCaption, throughputContext,
    wipCaption: 'Started, not delivered', wipContext: '',
    tile: { value: '—', unit: '', caption: throughputCaption, context: throughputContext },
  });

  // Deliveries on Wed 5 and Thu 6 Jun. Case 6: coverage opens on the first delivery's day, Wed 5 Jun, and the cutoff
  // Fri 7 Jun 18:00 ends it at Fri 7 Jun 00:00: 5 and 6 Jun = 2 days. Case 7: the window opens Wed 5 Jun 00:00 and the
  // cutoff is Mon 10 Jun 00:00: 5 to 9 Jun = 5 days. Both are under the 7 days a week needs.
  assert.deepStrictEqual(results, [unavailable(contextFor(2)), unavailable(contextFor(5))]);
});

// Local calendar days from one date to another, both included, as [year, monthIndex, day];
// weekdays (Monday to Friday) only when asked. Authors fixtures; every count below is hand-checked.
function calendarDays([y, m, d], [y2, m2, d2], { weekdaysOnly = false } = {}) {
  const days = [];
  const last = new Date(y2, m2, d2);
  for (let day = new Date(y, m, d); day <= last; day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
    if (!weekdaysOnly || (day.getDay() !== 0 && day.getDay() !== 6)) days.push([day.getFullYear(), day.getMonth(), day.getDate()]);
  }
  return days;
}

// Fixture A: one completion per weekday Wed 4 Feb to Fri 13 Mar 2026, no window start, cutoff Sat 14 Mar 00:00.
const FIXTURE_A = calendarDays([2026, 1, 4], [2026, 2, 13], { weekdaysOnly: true });
const FIXTURE_A_CASE = { completions: FIXTURE_A, cutoff: [2026, 2, 14] };
// One completion per weekday Mon 5 Jan to Fri 6 Mar 2026, window from Mon 5 Jan 00:00, cutoff Mon 9 Mar 00:00.
const WEEK_ALIGNED = calendarDays([2026, 0, 5], [2026, 2, 6], { weekdaysOnly: true });
const WEEK_ALIGNED_CASE = { completions: WEEK_ALIGNED, from: [2026, 0, 5, 0], cutoff: [2026, 2, 9] };

// Authored in the production realm so the rows keep native Date semantics. Each case lists the
// completions in the selection as [year, monthIndex, day] (a Done item finishing at 12:00 local),
// the completions only the selection before date filtering holds, the window start as
// [year, monthIndex, day, hour] or null, the coverage cutoff as a local midnight, and the
// comparison window in days. Two started items keep the selection non-empty in every case.
function throughputTileProbe(computeHeadlineFigures, buildSpeedKpis, inputs, cases) {
  const { configurations, settingsFor } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  const done = prefix => ([y, m, d], i) => ({
    key: `${prefix}-${i}`, type: 'Story', labels: [], flagged: false, status: 'Done', statusCategory: 'Done',
    resolution: 'Done', created: new Date(y, m, d - 2, 12), resolved: new Date(y, m, d, 12), leadTime: 2, timeInStatus: {},
  });
  const started = [0, 1].map(i => ({
    key: `W-${i}`, type: 'Story', labels: [], flagged: false, status: 'Doing', statusCategory: 'In Progress',
    resolution: '', created: new Date(2026, 0, 2, 12), resolved: null, leadTime: null, timeInStatus: {},
  }));
  return cases.map(({ completions, earlierCompletions = [], from = null, cutoff, trendWindowDays = 14 }) => {
    const rows = [...completions.map(done('D')), ...started];
    const rowsBeforeDateFilter = [...earlierCompletions.map(done('E')), ...rows];
    const coverageCutoffMs = new Date(...cutoff).getTime();
    const ctx = computeHeadlineFigures({
      rows, allRows: rowsBeforeDateFilter, rowsBeforeDateFilter,
      settings: { ...settingsFor(inputFormat), throughputPeriod: 'week', trendWindowDays },
      workflowConfig, now: new Date(coverageCutoffMs), coverageCutoffMs,
      coverageFloorMs: from ? new Date(...from).getTime() : null,
    });
    const tile = buildSpeedKpis(ctx).find(k => k && k.id === 'throughput');
    return {
      avgTput: ctx.avgTput, avgTputReason: ctx.avgTputReason,
      throughputCaption: String(ctx.throughputCaption), throughputContext: ctx.throughputContext,
      tile: { value: tile.value, caption: tile.caption, context: tile.context },
    };
  });
}

const throughputTile = cases => inProductionRealm(throughputTileProbe,
  `computeHeadlineFigures, buildSpeedKpis, globalThis.headlineFixture, ${JSON.stringify(cases)}`);
const assertNear = (actual, expected) => assert.ok(
  typeof actual === 'number' && Math.abs(actual - expected) < 1e-6, `expected ${expected}, got ${actual}`);
const withoutMarkup = html => html.replace(/<[^>]+>/g, '');

test('throughput average counts a partial first week by its covered days', () => {
  assert.equal(FIXTURE_A.length, 28);
  const [result] = throughputTile([FIXTURE_A_CASE]);

  // 28 completions over the 38 covered days Wed 4 Feb to Fri 13 Mar: 28 / 38 × 7 = 5.157895 per week.
  assertNear(result.avgTput, 5.157895);
});

test('recent-vs-earlier compares two 14-day windows', () => {
  const [result] = throughputTile([{ ...FIXTURE_A_CASE, trendWindowDays: 14 }]);

  // Recent [28 Feb, 14 Mar) holds 10 completions = 10 / 14 × 7 = 5.0 per week; earlier [14 Feb, 28 Feb)
  // holds 10 = 5.0 per week, so the comparison is flat.
  assert.equal(result.throughputContext, 'flat last 14 days: 5.0 vs 5.0 per week in the 14 days before');
  assert.equal(withoutMarkup(result.throughputCaption), 'flat · Last 14 days');
});

test('a 28-day comparison needs 56 covered days', () => {
  assert.equal(WEEK_ALIGNED.length, 45);
  const [short, long] = throughputTile([
    { ...FIXTURE_A_CASE, trendWindowDays: 28 },
    { ...WEEK_ALIGNED_CASE, trendWindowDays: 28 },
  ]);

  // Fixture A covers 38 days, under 2 × 28 = 56, so the tile shows the average alone.
  assert.equal(short.throughputCaption, 'In selected window');
  assert.equal(short.throughputContext, '');
  // The week-aligned history covers 63 days. Recent [9 Feb, 9 Mar) holds 20 = 20 / 28 × 7 = 5.0 per week;
  // earlier [12 Jan, 9 Feb) holds 20 = 5.0 per week, so the comparison is flat.
  assert.equal(long.throughputContext, 'flat last 28 days: 5.0 vs 5.0 per week in the 28 days before');
  assert.equal(withoutMarkup(long.throughputCaption), 'flat · Last 28 days');
});

// Deliveries from Mon 5 Jan before the window; inside the window (to Sun 8 Feb, so the cutoff is
// Mon 9 Feb 00:00) the only completion is Mon 2 Feb.
const QUIET_WINDOW_CASE = {
  completions: [[2026, 1, 2]], earlierCompletions: [[2026, 0, 5], [2026, 0, 9]], cutoff: [2026, 1, 9],
};

test('known quiet days after FROM count as zeros', () => {
  const [result] = throughputTile([{ ...QUIET_WINDOW_CASE, from: [2026, 0, 12, 0] }]);

  // History starts before the window, so coverage opens at FROM: Mon 12 Jan to Sun 8 Feb = 28 days; 1 / 28 × 7 = 0.25.
  assertNear(result.avgTput, 0.25);
});

test('a FROM inside a day starts at the next whole day', () => {
  const [result] = throughputTile([{ ...QUIET_WINDOW_CASE, from: [2026, 0, 12, 15] }]);

  // FROM 12 Jan 15:00 opens coverage at Tue 13 Jan 00:00: 13 Jan to Sun 8 Feb = 27 days; 1 / 27 × 7 = 0.259259.
  assertNear(result.avgTput, 0.259259);
});

test('throughput tile shows a dash and a reason when nothing has finished', () => {
  const [result] = throughputTile([{ completions: [], cutoff: [2026, 2, 14] }]);
  const throughputCaption = 'No finished items';
  const throughputContext = 'No item in view has finished, so there is no delivery rate yet. Widen the date range, or check which statuses count as done.';

  // No completion at all: no rate, never a zero that reads as a measured pace.
  assert.deepStrictEqual(result, {
    avgTput: null, avgTputReason: 'no-completions', throughputCaption, throughputContext,
    tile: { value: '—', caption: throughputCaption, context: throughputContext },
  });
});

test('quiet days count as zero in the throughput average', () => {
  const quietWeek = new Set(calendarDays([2026, 1, 16], [2026, 1, 20]).map(String));
  const completions = FIXTURE_A.filter(day => !quietWeek.has(String(day)));
  assert.equal(completions.length, 23);
  const [result] = throughputTile([{ ...FIXTURE_A_CASE, completions }]);

  // Fixture A without Mon 16 to Fri 20 Feb: 23 completions over the same 38 covered days; 23 / 38 × 7 = 4.236842.
  assertNear(result.avgTput, 4.236842);
});

test('week-aligned history keeps the same throughput average', () => {
  const [result] = throughputTile([WEEK_ALIGNED_CASE]);

  // 45 completions over the 63 covered days Mon 5 Jan to Sun 8 Mar: 45 / 63 × 7 = 5.0, the mean of nine weekly fives.
  assertNear(result.avgTput, 5.0);
});

test('a clock-change day counts as one day', () => {
  const [result] = throughputTile([{
    completions: calendarDays([2026, 2, 26], [2026, 3, 1]), from: [2026, 2, 26, 0], cutoff: [2026, 3, 2],
  }]);

  // Thu 26 Mar to Wed 1 Apr 2026 is 7 calendar days though clocks go forward on Sun 29 Mar (167 hours):
  // 7 / 7 × 7 = 7.0 per week. Counting elapsed hours ÷ 24 would give 6.958 days.
  assertNear(result.avgTput, 7.0);
});

// Fixture B: 40 items finishing Thu 8 Jan 2026 with Lead Time 100 days (Active 10, Wait 90), and two
// items per weekday Mon 12 Jan to Fri 6 Mar with Lead Time 5 days (Active 3, Wait 2). To Do is 0, so Cycle Time
// equals Lead Time. Each item is in flight for [completion − Lead Time, completion). Cutoff Sat 7 Mar 00:00.
const FIXTURE_B = [
  ...Array.from({ length: 40 }, () => ({ day: [2026, 0, 8], lead: 100, active: 10 })),
  ...calendarDays([2026, 0, 12], [2026, 2, 6], { weekdaysOnly: true })
    .flatMap(day => [{ day, lead: 5, active: 3 }, { day, lead: 5, active: 3 }]),
];

// Authored in the production realm so the rows keep native Date semantics. Each item is a Done
// status-transition row finishing at 12:00 local, in Doing (active) and then Review (wait) for its Lead Time.
function trendWindowProbe(computeHeadlineFigures, inputs, items, trendWindowDays, cutoff = [2026, 2, 7], [hour, minute] = [12, 0]) {
  const { configurations, settingsFor, DAY } = inputs;
  const rows = items.map(({ day: [y, m, d], lead, active }, i) => {
    const doneMs = new Date(y, m, d, hour, minute).getTime();
    const startMs = doneMs - lead * DAY;
    return {
      key: `B-${i}`, type: 'Story', labels: [], flagged: false, status: 'Done', statusCategory: 'Done', resolution: 'Done',
      created: new Date(startMs), resolved: new Date(doneMs), leadTime: lead, timeInStatus: {},
      flow: {
        completedMs: doneMs, cycleDays: lead, activeDays: active, enteredActive: true, reopened: false,
        intervals: [
          { status: 'Doing', start: startMs, end: startMs + active * DAY },
          { status: 'Review', start: startMs + active * DAY, end: doneMs },
        ],
      },
    };
  });
  const coverageCutoffMs = new Date(...cutoff).getTime();
  const ctx = computeHeadlineFigures({
    rows, allRows: rows, rowsBeforeDateFilter: rows,
    settings: { ...settingsFor('transitions'), throughputPeriod: 'week', trendWindowDays },
    workflowConfig: configurations.A.workflowConfig, now: new Date(coverageCutoffMs), coverageCutoffMs, coverageFloorMs: null,
  });
  const summary = trend => trend && {
    currStat: trend.currStat, priorStat: trend.priorStat, currN: trend.currN, priorN: trend.priorN,
    window: trend.window, direction: trend.direction,
  };
  return {
    ...Object.fromEntries(['lead', 'cycle', 'wait', 'flowEff', 'wip'].map(name => [name, {
      context: ctx[`${name}TrendCopy`].context, trend: summary(ctx[`${name}Trend`]),
    }])),
    throughput: { avgTput: ctx.avgTput, context: ctx.throughputContext },
  };
}

const fixtureBTrends = trendWindowDays => inProductionRealm(trendWindowProbe,
  `computeHeadlineFigures, globalThis.headlineFixture, ${JSON.stringify(FIXTURE_B)}, ${trendWindowDays}`);
const assertTrend = (trend, { currStat, priorStat, ...pools }) => {
  assert.ok(trend, `expected a comparison, got ${trend}`);
  assertNear(trend.currStat, currStat);
  assertNear(trend.priorStat, priorStat);
  assert.deepStrictEqual(
    { currN: trend.currN, priorN: trend.priorN, window: trend.window, direction: trend.direction }, pools);
};

test('lead-time trend ignores a partial first week', () => {
  assert.equal(FIXTURE_B.length, 120);
  const { lead } = fixtureBTrends(14);

  // Recent [21 Feb, 7 Mar) and prior [7 Feb, 21 Feb) each hold 10 weekdays × 2 five-day items = 20: p85 5 vs 5, flat.
  assert.equal(lead.context, 'flat vs prior 14 days');
  assertTrend(lead.trend, { currStat: 5, priorStat: 5, currN: 20, priorN: 20, window: 14, direction: 'flat' });
});

test('cycle-time trend ignores a partial first week', () => {
  const { cycle } = fixtureBTrends(14);

  // Cycle Time equals Lead Time here: the same 20 five-day items each side, p85 5 vs 5, flat.
  assert.equal(cycle.context, 'flat vs prior 14 days');
  assertTrend(cycle.trend, { currStat: 5, priorStat: 5, currN: 20, priorN: 20, window: 14, direction: 'flat' });
});

test('wait-time trend ignores a partial first week', () => {
  const { wait } = fixtureBTrends(14);

  // Wait = Cycle 5 − Active 3 = 2 for every item in both windows: median 2 vs 2 over 20 items each, flat.
  assert.equal(wait.context, 'flat vs prior 14 days');
  assertTrend(wait.trend, { currStat: 2, priorStat: 2, currN: 20, priorN: 20, window: 14, direction: 'flat' });
});

test('flow-efficiency trend ignores a partial first week', () => {
  const { flowEff } = fixtureBTrends(14);

  // Each window: (20 × 3) / (20 × 5) = 60% active, so 60% vs 60%, flat.
  assert.equal(flowEff.context, 'flat vs prior 14 days');
  assertTrend(flowEff.trend, { currStat: 60, priorStat: 60, currN: 20, priorN: 20, window: 14, direction: 'flat' });
});

test('WIP level trend averages each window over its own days', () => {
  const { wip } = fixtureBTrends(14);

  // Prior [7 Feb, 21 Feb): items completing 12, 13, 16 to 20 Feb fully (2 × 7 × 5 = 70 item-days) + 9, 10, 11 Feb
  // partly (2 × (2.5 + 3.5 + 4.5) = 21) + 23, 24, 25 Feb starting before 21 Feb (2 × (2.5 + 1.5 + 0.5) = 9) = 100;
  // 100 / 14 = 7.142857. Recent [21 Feb, 7 Mar): 26, 27 Feb and 2 to 6 Mar fully (2 × 7 × 5 = 70) + 23, 24, 25 Feb
  // partly (2 × (2.5 + 3.5 + 4.5) = 21) = 91; 91 / 14 = 6.5. Change −0.642857, beyond the 0.5 tolerance: down.
  // Pools count the days each item is in flight inside the window (an item finishing on day c touches days c−5 to
  // c): recent 2 × (3 + 4 + 5 + 6 × 7) = 108; prior 2 × (3 + 4 + 5 + 6 × 7 + 3 + 2 + 1) = 120.
  assert.equal(wip.context, '↓ 0.6 vs prior 14 days');
  assertTrend(wip.trend, { currStat: 6.5, priorStat: 7.142857, currN: 108, priorN: 120, window: 14, direction: 'down' });
});

test('the comparison window follows the setting', () => {
  const { lead } = fixtureBTrends(28);

  // Recent [7 Feb, 7 Mar) and prior [10 Jan, 7 Feb) each hold 20 weekdays × 2 five-day items = 40; the
  // 8 Jan hundred-day items fall before both. p85 5 vs 5, flat.
  assert.equal(lead.context, 'flat vs prior 28 days');
  assertTrend(lead.trend, { currStat: 5, priorStat: 5, currN: 40, priorN: 40, window: 28, direction: 'flat' });
});

// One completion at 00:30 local each day, Lead Time 5 days, week mode, comparison window 14 days. An hours-based
// window start, the cutoff less 14 × 24 hours, lands an hour inside the day on the far side of a clock change and
// drops the 00:30 completion on the window's first day.
const comparisonAcrossClockChange = (first, last, cutoff) => inProductionRealm(trendWindowProbe,
  `computeHeadlineFigures, globalThis.headlineFixture, ${JSON.stringify(calendarDays(first, last).map(day => ({ day, lead: 5, active: 3 })))}, 14, ${JSON.stringify(cutoff)}, [0, 30]`);

test('comparison windows across a clock change count whole days', () => {
  // Spring: Thu 5 Mar to Wed 1 Apr 2026 (28 days), clocks forward on Sun 29 Mar, cutoff Thu 2 Apr 00:00. Recent
  // [19 Mar, 2 Apr) and prior [5 Mar, 19 Mar) each hold 14 completions: 14 / 14 × 7 = 7.0 per week both sides, and
  // Lead Time 5 vs 5 over 14 and 14.
  // Autumn: Thu 1 to Wed 28 Oct 2026, clocks back on Sun 25 Oct, cutoff Thu 29 Oct 00:00, the same counts.
  for (const [first, last, cutoff] of [[[2026, 2, 5], [2026, 3, 1], [2026, 3, 2]], [[2026, 9, 1], [2026, 9, 28], [2026, 9, 29]]]) {
    assert.equal(calendarDays(first, last).length, 28);
    const { throughput, lead } = comparisonAcrossClockChange(first, last, cutoff);
    assertNear(throughput.avgTput, 7.0);
    assert.equal(throughput.context, 'flat last 14 days: 7.0 vs 7.0 per week in the 14 days before');
    assert.equal(lead.context, 'flat vs prior 14 days');
    assertTrend(lead.trend, { currStat: 5, priorStat: 5, currN: 14, priorN: 14, window: 14, direction: 'flat' });
  }
});

// Demand vs capability on the tile path: the window opens at the first covered day, the later of FROM and the earliest
// sample in the selection before date filtering, so quiet days after FROM count as zeros (Demand vs capability).
// FROM Sat 7 Feb 2026 00:00; history created and delivered at 12:00 on Mon 12 to Wed 14 Jan; in view each weekday
// Mon 23 Feb to Fri 6 Mar, 2 items created at 12:00 and 1 of them delivered at 12:00 the same day; cutoff Sat 7 Mar 00:00.
// The global FROM the state holds defaults to the floor handed to the calculation; a caller may set it elsewhere.
function demandCapabilityFromProbe(computeHeadlineFigures, state, inputs, globalFrom) {
  const { configurations, settingsFor } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  const item = (key, created, delivered) => ({
    key, type: 'Story', labels: [], flagged: false, status: delivered ? 'Done' : 'Doing',
    statusCategory: delivered ? 'Done' : 'In Progress', resolution: delivered ? 'Done' : '',
    created, resolved: delivered ? new Date(created) : null, leadTime: delivered ? 0 : null, timeInStatus: {},
  });
  const history = [12, 13, 14].map(day => item(`H-${day}`, new Date(2026, 0, day, 12), true));
  const rows = [];
  for (let day = new Date(2026, 1, 23, 12); day <= new Date(2026, 2, 6, 12); day.setDate(day.getDate() + 1)) {
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    rows.push(item(`V-${rows.length}`, new Date(day), true), item(`V-${rows.length + 1}`, new Date(day), false));
  }
  const from = new Date(2026, 1, 7);
  state.dateRange = { from: globalFrom ? new Date(...globalFrom) : from, to: null };
  const coverageCutoffMs = new Date(2026, 2, 7).getTime();
  const rowsBeforeDateFilter = [...history, ...rows];
  const { dc } = computeHeadlineFigures({
    rows, allRows: rowsBeforeDateFilter, rowsBeforeDateFilter,
    settings: { ...settingsFor(inputFormat), throughputPeriod: 'week', dcWindow: 4 },
    workflowConfig, now: new Date(coverageCutoffMs), coverageCutoffMs, coverageFloorMs: from.getTime(),
  });
  return { rows: rows.length, arrival: dc.arrivalRate, throughput: dc.throughputRate, ratio: dc.ratio, window: dc.window };
}

test('demand vs capability on the tile counts quiet days after FROM when history precedes it', () => {
  const result = inProductionRealm(demandCapabilityFromProbe, 'computeHeadlineFigures, state, globalThis.headlineFixture');

  assert.equal(result.rows, 20);
  // Window [7 Feb, 7 Mar) = 28 days: 20 arrivals and 10 deliveries in view, so 20 / 28 × 7 = 5.0 arriving, 10 / 28 × 7 = 2.5
  // delivering, ratio 0.5. Opening at the first in-view sample, Mon 23 Feb, read 12 days: 11.666667 and 5.833333.
  assertNear(result.arrival, 5.0);
  assertNear(result.throughput, 2.5);
  assertNear(result.ratio, 0.5);
  assert.equal(result.window, 28);
});

test('demand vs capability on the tile follows the FROM it is handed, not the global one', () => {
  // The same arguments, an explicit floor of Sat 7 Feb and cutoff of Sat 7 Mar, with the global FROM at the floor and
  // then at Sun 22 Feb, 13 days before the cutoff. The figures are a function of the arguments, so both calls agree
  // with the hand count: window [7 Feb, 7 Mar) = 28 days, 20 arrivals and 10 deliveries, so 20 / 28 × 7 = 5.0 arriving,
  // 10 / 28 × 7 = 2.5 delivering, ratio 0.5. Reading the global FROM instead opens the window at Sun 22 Feb, 13 days
  // holding the same 20 arrivals and 10 deliveries: 20 / 13 × 7 = 10.769231 and 5.384615.
  for (const globalFrom of [undefined, [2026, 1, 22]]) {
    const result = inProductionRealm(demandCapabilityFromProbe,
      `computeHeadlineFigures, state, globalThis.headlineFixture, ${JSON.stringify(globalFrom)}`);
    assert.equal(result.rows, 20);
    assertNear(result.arrival, 5.0);
    assertNear(result.throughput, 2.5);
    assertNear(result.ratio, 0.5);
    assert.equal(result.window, 28, `global FROM ${JSON.stringify(globalFrom)}`);
  }
});

// Five items, one per day from Mon 23 to Fri 27 Feb 2026, each created and delivered at 12:00 the same day; cutoff Sat 7 Mar
// 12:00, no floor, and no selection before date filtering handed. The global selection before date filtering holds one
// unrelated item delivered in early January.
function demandCapabilityNoHistoryProbe(computeHeadlineFigures, state, inputs) {
  const { configurations, settingsFor } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  const item = (key, created) => ({
    key, type: 'Story', labels: [], flagged: false, status: 'Done', statusCategory: 'Done', resolution: 'Done',
    created, resolved: new Date(created), leadTime: 0, timeInStatus: {},
  });
  const rows = [23, 24, 25, 26, 27].map(day => item(`V-${day}`, new Date(2026, 1, day, 12)));
  state.filteredNoDate = [item('G-1', new Date(2026, 0, 5, 12))];
  state.dateRange = { from: null, to: null };
  const coverageCutoffMs = new Date(2026, 2, 7, 12).getTime();
  const { dc } = computeHeadlineFigures({
    rows, allRows: rows,
    settings: { ...settingsFor(inputFormat), throughputPeriod: 'week', dcWindow: 4 },
    workflowConfig, now: new Date(coverageCutoffMs), coverageCutoffMs, coverageFloorMs: null,
  });
  return { arrival: dc.arrivalRate, throughput: dc.throughputRate, window: dc.window };
}

test('demand vs capability on the tile falls back to the rows it is handed when no history is passed', () => {
  const result = inProductionRealm(demandCapabilityNoHistoryProbe, 'computeHeadlineFigures, state, globalThis.headlineFixture');

  // Counting ends at Sat 7 Mar 00:00 and the handed rows' earliest sample is Mon 23 Feb, so the window is 23 Feb to 6 Mar =
  // 12 days: 5 / 12 × 7 = 2.916667 arriving and delivering. Reading the global selection, whose January item opens
  // coverage on Mon 5 Jan, would clamp the window to the 28 requested: 5 / 28 × 7 = 1.25.
  assertNear(result.arrival, 5 / 12 * 7);
  assertNear(result.throughput, 5 / 12 * 7);
  assert.equal(result.window, 12);
});

// The trend arrows' daily grid opens at the first covered day. Settings: week mode, comparison window 14 days,
// FROM Mon 2 Feb 2026 00:00, cutoff Mon 2 Mar 00:00 = 28 days after FROM = 2 x 14 covered days. Done items finish at
// 12:00 local with Lead Time N days; the first completion in view is 7 days after FROM, and one earlier delivery
// (Mon 12 Jan, outside the date filter) opens coverage at FROM, as the earliest completion bounds it otherwise.
function quietLeadInProbe(computeHeadlineFigures, inputs) {
  const { configurations, settingsFor } = inputs;
  const { inputFormat, workflowConfig } = configurations.A;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const done = (key, [y, m, d], lead) => {
    const resolved = new Date(y, m, d, 12);
    return {
      key, type: 'Story', labels: [], flagged: false, status: 'Done', statusCategory: 'Done', resolution: 'Done',
      created: new Date(resolved.getTime() - lead * DAY_MS), resolved, leadTime: lead, timeInStatus: {},
    };
  };
  const earlier = [9, 9, 10, 11, 12, 12, 13, 14, 15, 15].map((day, i) => done(`E-${i}`, [2026, 1, day], i + 1));
  const recent = [16, 17, 18, 19, 20, 21, 22, 23, 24, 25].map((day, i) => done(`R-${i}`, [2026, 1, day], i + 11));
  const rows = [...earlier, ...recent];
  const history = done('H-0', [2026, 0, 12], 3);
  const coverageCutoffMs = new Date(2026, 2, 2).getTime();
  const ctx = computeHeadlineFigures({
    rows, allRows: [history, ...rows], rowsBeforeDateFilter: [history, ...rows],
    settings: { ...settingsFor(inputFormat), throughputPeriod: 'week', trendWindowDays: 14 },
    workflowConfig, now: new Date(coverageCutoffMs), coverageCutoffMs, coverageFloorMs: new Date(2026, 1, 2).getTime(),
  });
  const { leadTrend } = ctx;
  return {
    lead: leadTrend && { currStat: leadTrend.currStat, priorStat: leadTrend.priorStat, currN: leadTrend.currN, priorN: leadTrend.priorN },
    throughputContext: ctx.throughputContext,
  };
}

test('lead-time trend counts quiet days between FROM and the first completion', () => {
  const { lead, throughputContext } = inProductionRealm(quietLeadInProbe, 'computeHeadlineFigures, globalThis.headlineFixture');

  // Covered days Mon 2 Feb to Sun 1 Mar = 28 = 2 x 14, though the first completion in view is Mon 9 Feb (21 days of grid).
  // Recent [16 Feb, 2 Mar) holds Lead Times 11 to 20; earlier [2 Feb, 16 Feb) holds 1 to 10 (all from 9 Feb on).
  // Each p85 sits at index 0.85 x 9 = 7.65 of 10 sorted values: recent 18 + 0.65 x (19 - 18) = 18.65; earlier 8 + 0.65 x (9 - 8) = 8.65.
  assert.ok(lead, `expected a Lead Time comparison, got ${lead}`);
  assertNear(lead.currStat, 18.65);
  assertNear(lead.priorStat, 8.65);
  assert.deepStrictEqual({ currN: lead.currN, priorN: lead.priorN }, { currN: 10, priorN: 10 });
  // Throughput agrees on availability: 10 / 14 x 7 = 5.0 per week in each window.
  assert.equal(throughputContext, 'flat last 14 days: 5.0 vs 5.0 per week in the 14 days before');
});

// Authored in the production realm so the rows keep native Date semantics.
function handedConfigurationProbe(computeHeadlineFigures, state, getCompleted, getLeadTimeSeries, getCycleTimeSeries, inputs) {
  const { rows, configurations, settingsFor, now, coverageCutoffMs } = inputs;
  const A = configurations.A;
  // The three dataset facts equal the handed ones; only the completion rule differs.
  Object.assign(state, { ...A.workflowConfig, inputFormat: 'snapshot', completionRule: 'statusCategory' });
  state.rows = rows;
  state.filtered = rows;
  const dashboardCounts = () => ({
    completed: getCompleted().length, lead: getLeadTimeSeries().series.length, cycle: getCycleTimeSeries().series.length,
  });
  const handedWith = (workflowConfig) => computeHeadlineFigures({
    rows: state.filtered, allRows: state.rows, settings: settingsFor('snapshot'), workflowConfig, now, coverageCutoffMs, coverageFloorMs: null,
  });
  const handedCounts = () => {
    const ctx = handedWith(A.workflowConfig);
    return { completed: ctx.completed.length, lead: ctx.leadN, cycle: ctx.cycleN };
  };

  const step1 = { before: dashboardCounts(), handed: handedCounts(), after: dashboardCounts() };

  state.filtered = rows.slice();
  const step2 = { handed: handedCounts(), dashboard: dashboardCounts() };

  const own = getCompleted();
  const { completionRule, abandonedRule, statusCategoriesById, statusCategoriesKeyedByName, inferredCategoryBaseline } = state;
  const ownConfig = { completionRule, abandonedRule, statusCategoriesById, statusCategoriesKeyedByName, inferredCategoryBaseline };
  const sameArray = handedWith(ownConfig).completed === own;
  return { step1, step2, sameArray };
}

function changedConfigurationProbe(computeHeadlineFigures, state, getCompleted, getLeadTimeSeries, getCycleTimeSeries, inputs) {
  const { rows, configurations, settingsFor, now, coverageCutoffMs } = inputs;
  const A = configurations.A;
  Object.assign(state, { ...A.workflowConfig, inputFormat: 'snapshot', completionRule: 'statusCategory' });
  state.rows = rows;
  state.filtered = rows;
  const dashboardCounts = () => ({
    completed: getCompleted().length, lead: getLeadTimeSeries().series.length, cycle: getCycleTimeSeries().series.length,
  });
  const handed = () => {
    const ctx = computeHeadlineFigures({
      rows: state.filtered, allRows: state.rows, settings: settingsFor('snapshot'), workflowConfig: A.workflowConfig, now, coverageCutoffMs, coverageFloorMs: null,
    });
    return { completed: ctx.completed.length, lead: ctx.leadN, cycle: ctx.cycleN };
  };

  const warmed = dashboardCounts();
  // Only the rule changes: no refresh, and state.filtered is not reassigned.
  state.completionRule = 'resolutionDone';
  const handedAfterChange = handed();
  const dashboardAfterChange = dashboardCounts();
  const sameArray = getCompleted() === getCompleted();
  return { warmed, handedAfterChange, dashboardAfterChange, sameArray };
}

function editedCategoryMapProbe(state, getCompleted, getLeadTimeSeries, getCycleTimeSeries, inputs) {
  const { rows, configurations } = inputs;
  Object.assign(state, { ...configurations.A.workflowConfig, inputFormat: 'snapshot', completionRule: 'statusCategory' });
  state.rows = rows;
  state.filtered = rows;
  const dashboardCounts = () => ({
    completed: getCompleted().length, lead: getLeadTimeSeries().series.length, cycle: getCycleTimeSeries().series.length,
  });

  const warmed = dashboardCounts();
  // The same map object is edited: no reassignment, no refresh, and state.filtered is not reassigned.
  state.statusCategoriesById.Done = 'wait';
  const afterEdit = dashboardCounts();
  const sameArray = getCompleted() === getCompleted();
  return { warmed, afterEdit, sameArray };
}

describe('computeHeadlineFigures: the workflow configuration is an input', () => {
  test('a workflow configuration handed in over the dashboard selection is computed fresh and leaves the dashboard cohort untouched', () => {
    const result = inProductionRealm(handedConfigurationProbe,
      'computeHeadlineFigures, state, getCompleted, getLeadTimeSeries, getCycleTimeSeries, globalThis.headlineFixture');

    const dashboard = { completed: 3, lead: 3, cycle: 3 };
    const handed = { completed: 4, lead: 4, cycle: 4 };
    assert.deepStrictEqual(result.step1, { before: dashboard, handed, after: dashboard });
    assert.deepStrictEqual(result.step2, { handed, dashboard });
    // The dashboard's own configuration is served the dashboard's cohort from the memo: the very array, not an equal one.
    assert.strictEqual(result.sameArray, true);
  });

  test('the dashboard cohort is rebuilt when the dashboard\'s workflow configuration changes without a refresh', () => {
    const result = inProductionRealm(changedConfigurationProbe,
      'computeHeadlineFigures, state, getCompleted, getLeadTimeSeries, getCycleTimeSeries, globalThis.headlineFixture');

    assert.deepStrictEqual(result.warmed, { completed: 3, lead: 3, cycle: 3 });
    assert.deepStrictEqual(result.handedAfterChange, { completed: 4, lead: 4, cycle: 4 });
    assert.deepStrictEqual(result.dashboardAfterChange, { completed: 4, lead: 4, cycle: 4 });
    // The rebuilt memo is served: the very array, not an equal one.
    assert.strictEqual(result.sameArray, true);
  });

  test('the dashboard cohort is rebuilt when a dashboard status category map is edited in place without a refresh', () => {
    const result = inProductionRealm(editedCategoryMapProbe,
      'state, getCompleted, getLeadTimeSeries, getCycleTimeSeries, globalThis.headlineFixture');

    // Under the statusCategory rule a snapshot row is delivered when its category reads done. The map is keyed by
    // name and differs from the inferred baseline only for Review (wait), so only Review rows take the map; Done
    // rows take Jira's column. Delivered: D-1, D-2, D-3 (column Done); D-5 and D-6 read To Do, D-4 reads wait, the
    // six cancelled items are not delivered. Lead and Cycle Time series follow: 3, 3, 3.
    assert.deepStrictEqual(result.warmed, { completed: 3, lead: 3, cycle: 3 });
    // Done now differs from the baseline (done), so every Done-status row takes the map and reads wait:
    // D-1, D-2 and D-3 are no longer delivered and nothing else is, so all three series are empty.
    assert.deepStrictEqual(result.afterEdit, { completed: 0, lead: 0, cycle: 0 });
    assert.notDeepStrictEqual(result.afterEdit, result.warmed);
    // The rebuilt memo is served: the very array, not an equal one.
    assert.strictEqual(result.sameArray, true);
  });
});
