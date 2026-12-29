import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { figure } from './figure.mjs';
import { closeTo } from './test-numbers.mjs';
import { loadPage } from './page-source.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

// Cycle, Touch and Lead Time per item: which records give a figure, which are left out and counted, and the unit
// and words each figure reads in. Results cross the vm boundary, so each is cloned into this realm before it is
// compared; a figure that may be null, NaN or an Infinity is compared through String.

// Days expressed in ms — NEVER wall-clock — so the arithmetic is deterministic.
const DAY = 86400000;

const uploadFixture = (name) => loadUploadedPage(readFileSync(`fixtures/${name}`, 'utf8'), name);

const notCloseTo = (actual, expected, digits) => assert.throws(() => closeTo(actual, expected, digits), assert.AssertionError);

// ── The snapshot [CHART] algebra ──────────────────────────────────────────────
// Guards the SNAPSHOT [CHART]-algebra branch of getCycleTime / getActiveTime —
// the `if (!row.flow)` path that computes flow metrics from the per-status
// `[CHART] Time in Status` totals, keyed by status id, with the category of each id
// resolved through state.statusCategoriesById.
//
// The transition (row.flow) branch is exhaustively pinned elsewhere; this isolates the
// [CHART] algebra with a HAND-COMPUTED answer so the To-Do subtraction and the
// active-only Touch sum each have their own non-vacuous check:
//   • Cycle = (completionDate − created) − sum(To-Do dwell)      → 10 − 3 = 7 days
//   • Touch = sum(active-category dwell), NOT incl. wait dwell   → 5 days (not 7)
//   • cycleMs more than one minute below 0 → null  (inconsistent record: EXCLUDED, not floored to 0)
//
// Mutation-proof (the regressions this must catch, verbatim from the audit):
//   • drop the To-Do subtraction in getCycleTime → Cycle becomes 10, the check for 7
//     fails;
//   • fold the 'wait' dwell into getActiveTime's sum → Touch becomes 7, the check for 5
//     fails.
// The expected values are computed in the test from the DAY constant independently of
// the code path, so the assertions go red under either mutation.
// existing behaviour
describe('getCycleTime / getActiveTime — snapshot [CHART] algebra', () => {
  test('Cycle subtracts only To-Do dwell; Touch sums only active dwell', () => {
    const { state, getCycleTime, getActiveTime } = loadUploadedPage(null);
    // Seed the id→category map the [CHART] branch reads. timeInStatus is keyed by
    // these ids; getCycleTime treats only 'todo' as backlog, getActiveTime only 'active'.
    state.statusCategoriesById = {
      todoKey: 'todo',
      activeKey: 'active',
      waitKey: 'wait',
    };

    // A completed snapshot row: created, completion date (resolved) exactly 10 days
    // later, and per-status dwell totalling 3 + 5 + 2 = 10 days. No row.flow, so the
    // [CHART] branch runs. getCompletionDate(row) reads `resolved`.
    const created = new Date(2025, 0, 1);
    const resolved = new Date(+created + 10 * DAY); // span = 10 days
    const row = {
      created,
      resolved,
      statusCategoryChanged: null,
      timeInStatus: {
        todoKey: 3 * DAY,
        activeKey: 5 * DAY,
        waitKey: 2 * DAY,
      },
    };
    const cycle = getCycleTime(row);
    const touch = getActiveTime(row);

    // Sanity: the constructed span is exactly 10 days (independent of the function).
    assert.strictEqual((+resolved - +created) / DAY, 10);

    // Cycle = span − To-Do dwell = 10 − 3 = 7. A dropped subtraction yields 10.
    closeTo(cycle, 7, 9);
    notCloseTo(cycle, 10, 9);

    // Touch = active dwell only = 5. Folding the 2-day 'wait' dwell in yields 7.
    closeTo(touch, 5, 9);
    notCloseTo(touch, 7, 9);
  });

  test('a time in status that is not a real duration gives no Active Time and no Work Item Age', () => {
    const { state, getActiveTime, getCommitmentAge } = loadUploadedPage(null);
    // Each case is one snapshot row (no row.flow) created 14 days before a fixed `now`.
    // Hand arithmetic for a clean row: Work Item Age = 14 − 2 To-Do days = 12; Active Time =
    // the 5 active days (the wait day is in neither).
    const cases = [
      ['clean', { T1: 2 * DAY, A1: 5 * DAY, W1: 1 * DAY }],
      ['active Infinity', { T1: 2 * DAY, A1: Infinity }],
      ['active -Infinity', { T1: 2 * DAY, A1: -Infinity }],
      ['active Infinity and -Infinity', { T1: 2 * DAY, A1: Infinity, A2: -Infinity }],
      ['active two of 1e308', { T1: 2 * DAY, A1: 1e308, A2: 1e308 }],
      ['active minus 2 days', { T1: 2 * DAY, A1: -2 * DAY }],
      ['active 5 days and minus 2 days', { T1: 2 * DAY, A1: 5 * DAY, A2: -2 * DAY }],
      ['To Do -Infinity', { T1: -Infinity, A1: 5 * DAY }],
      ['To Do Infinity and -Infinity', { T1: Infinity, T2: -Infinity, A1: 5 * DAY }],
      ['To Do Infinity', { T1: Infinity, A1: 5 * DAY }],
      ['To Do two of 1e308', { T1: 1e308, T2: 1e308, A1: 5 * DAY }],
      ['To Do minus 3 days', { T1: -3 * DAY, A1: 5 * DAY }],
      ['To Do 5 days and minus 3 days', { T1: 5 * DAY, T2: -3 * DAY, A1: 5 * DAY }],
      ['wait Infinity', { T1: 2 * DAY, A1: 5 * DAY, W1: Infinity }],
      ['wait minus 1 day', { T1: 2 * DAY, A1: 5 * DAY, W1: -1 * DAY }],
    ];

    state.statusCategoriesById = { T1: 'todo', T2: 'todo', A1: 'active', A2: 'active', W1: 'wait' };
    const now = new Date(2025, 5, 15);
    const created = new Date(+now - 14 * DAY);
    const got = cases.map(([label, timeInStatus]) => {
      const row = { created, resolved: null, statusCategoryChanged: null, timeInStatus };
      const age = getCommitmentAge(row, now);
      return `${label}: active ${String(getActiveTime(row))}, age ${String(age.days)}, recorded ${String(age.recorded)}`;
    });

    assert.deepStrictEqual(got, [
      'clean: active 5, age 12, recorded true',
      'active Infinity: active null, age 12, recorded true',
      'active -Infinity: active null, age 12, recorded true',
      'active Infinity and -Infinity: active null, age 12, recorded true',
      'active two of 1e308: active null, age 12, recorded true',
      'active minus 2 days: active null, age 12, recorded true',
      'active 5 days and minus 2 days: active null, age 12, recorded true',
      'To Do -Infinity: active 5, age null, recorded false',
      'To Do Infinity and -Infinity: active 5, age null, recorded false',
      'To Do Infinity: active 5, age null, recorded false',
      'To Do two of 1e308: active 5, age null, recorded false',
      'To Do minus 3 days: active 5, age null, recorded false',
      'To Do 5 days and minus 3 days: active 5, age null, recorded false',
      'wait Infinity: active 5, age 12, recorded true',
      'wait minus 1 day: active 5, age 12, recorded true',
    ]);
  });

  test('getCycleTimeSeries EXCLUDES a clock-skew row from the series, the availability gate, and counts it as skewExcludedCount', () => {
    const { state, getCycleTimeSeries } = loadUploadedPage(null);
    // Cohort of 3 Done items on the [CHART] path: 2 with a clean cycle (span 10d − To-Do 2d
    // = 8d) and 1 clock-skew (To-Do 6d > span 4d → cycleMs < 0). The skew row must NOT count
    // toward availability (2/3, not 3/3), must NOT seed the percentile distribution (no 0), and
    // must be reported as skewExcludedCount = 1. Under the old floor-to-0 clamp it would land in
    // the series as a spurious 0, inflate availability to 1.0, and skewExcludedCount would be 0.
    state.inputFormat = 'snapshot';
    state.completionRule = 'statusCategory';
    state.deliveredRule = 'statusCategory';
    state.statusCategoriesById = { todoId: 'todo', activeId: 'active' };
    const created = new Date(2025, 0, 1);
    const mk = (idx, todoD, activeD, spanD) => ({
      _idx: idx,
      key: 'T-' + idx,
      statusCategory: 'Done',
      resolution: 'Done',
      created,
      resolved: new Date(+created + spanD * DAY),
      statusCategoryChanged: null,
      timeInStatus: { todoId: todoD * DAY, activeId: activeD * DAY },
    });
    const rows = [mk(0, 2, 5, 10), mk(1, 2, 5, 10), mk(2, 6, 1, 4)]; // row 2 is the skew row
    state.rows = rows;
    state.filtered = rows;
    const s = getCycleTimeSeries({});

    assert.strictEqual(s.totalCompleted, 3);        // all three are Done-category completions
    assert.strictEqual(s.computableCount, 2);       // only the two clean cycles are computable
    assert.strictEqual(s.skewExcludedCount, 1);     // the skew row is counted + disclosed (old clamp → 0)
    closeTo(s.availability, 2 / 3, 9);              // NOT 1.0 — skew excluded from the numerator
    assert.deepStrictEqual(structuredClone(s.series.map((x) => x.value)), [8, 8]); // both clean cycles; NO spurious 0 from the skew row
  });
});

// ── Stored times that are not real durations ──────────────────────────────────
// A [CHART] cell with more digits than a number can hold parses to Infinity or -Infinity. Every
// item below is delivered exactly 10 days after it was created; status ids 1 and 4 are To Do and
// 3 is active through the reserved Jira ids, so no mapping step is needed.
const UNREADABLE = '9'.repeat(400);
const TIME_IN_STATUS_HEADER = 'Summary,Issue key,Issue id,Issue Type,Status,Project key,Project name,Priority,Resolution,Assignee,Reporter,Created,Updated,Resolved,Labels,Status Category,Status Category Changed,Custom field ([CHART] Time in Status)';
const timeInStatusCell = (entries) => entries.map(([statusId, ms]) => `${statusId}_*:*_1_*:*_${ms}`).join('_*|*_');
const CORRUPT_CSV_CELLS = [
  [['1', 2 * DAY], ['3', 8 * DAY]],
  [['1', 4 * DAY], ['3', 6 * DAY]],
  [['1', 6 * DAY], ['3', 4 * DAY]],
  [['1', 8 * DAY], ['3', 2 * DAY]],
  [['1', 10.5 * DAY], ['3', DAY / 4]],                      // inconsistent: To Do exceeds the 10 elapsed days
  [['1', UNREADABLE], ['4', '-' + UNREADABLE], ['3', DAY]], // unreadable: sums to NaN
  [['1', '-' + UNREADABLE], ['3', DAY]],                    // unreadable: -Infinity
  [['1', UNREADABLE], ['3', DAY]],                          // unreadable: +Infinity
];
const CORRUPT_CSV = [
  TIME_IN_STATUS_HEADER,
  ...CORRUPT_CSV_CELLS.map((entries, i) => {
    const n = i + 1;
    return `Item ${n},BETA-${n},3000${n},Story,Done,BETA,Beta Project,Medium,Done,Person 1,Person 1,2026-05-01 09:00,2026-05-11 09:00,2026-05-11 09:00,,Done,2026-05-11 09:00,${timeInStatusCell(entries)}`;
  }),
].join('\n');

// existing behaviour
describe('a corrupt [CHART] Time in Status cell', () => {
  test('never reaches the Cycle Time series as a non-finite value, and is counted as unreadableExcludedCount', () => {
    const { state, getCycleTimeSeries, agingReferenceBands, getCycleTime } = loadUploadedPage(CORRUPT_CSV, 'corrupt-tis.csv');
    const s = getCycleTimeSeries({ rows: state.rows });
    const bands = agingReferenceBands(state.rows);

    // The inline CSV affords the recipe.
    assert.strictEqual(state.rows.length, 8);
    assert.strictEqual(state.inputFormat, 'snapshot');
    assert.deepStrictEqual(['1', '4', '3'].map((id) => state.statusCategoriesById[id]), ['todo', 'todo', 'active']);

    // Hand arithmetic: 10 elapsed days minus To Do 2, 4, 6, 8.
    assert.deepStrictEqual(structuredClone(s.series.map((x) => String(x.value))), ['8', '6', '4', '2']);
    assert.strictEqual(s.series.every((x) => Number.isFinite(x.value)), true);

    assert.strictEqual(s.totalCompleted, 8);
    assert.strictEqual(s.computableCount, 4);
    assert.strictEqual(s.unreadableExcludedCount, 3);
    assert.strictEqual(s.skewExcludedCount, 1);
    assert.strictEqual(s.excludedCount, 0);
    assert.strictEqual(s.availability, 0.5);

    // The direct callers' view.
    assert.deepStrictEqual(['BETA-6', 'BETA-7', 'BETA-8'].map((key) => String(getCycleTime(state.rows.find((row) => row.key === key)))),
      ['null', 'null', 'null']);

    // Sorted 2, 4, 6, 8 at rank (p / 100) * (n - 1) with linear interpolation.
    closeTo(bands.p50, 5, 9);
    closeTo(bands.p85, 7.1, 9);
    closeTo(bands.p95, 7.7, 9);
    assert.strictEqual(bands.unavailableReason, null);
  });

  test('is raised in the notification bell for the whole export, with its count, reason and next action, whatever the Cycle Time card has in view: calculation', () => {
    const { detectUnreadableTimeInStatus } = loadUploadedPage(null);
    // The detector alone, on hand-built rows: partial, since it reads only `timeInStatus`.
    const mixed = detectUnreadableTimeInStatus([
      { timeInStatus: { a: Infinity } },                    // too many digits
      { timeInStatus: { a: 5, b: -Infinity } },             // either sign, any status
      { timeInStatus: { a: 1e308, b: 1e308 } },             // finite, too large to add
      { timeInStatus: { a: 1e308, b: -1e308, c: 1e308 } },  // the same, whatever the order or sign
      { timeInStatus: { a: 5, b: 0 } },                     // readable
      { timeInStatus: {} },                                 // no record
      {},                                                   // no record
    ]);
    assert.deepStrictEqual(structuredClone(mixed), { count: 4, total: 7 });
    assert.strictEqual(detectUnreadableTimeInStatus([{ timeInStatus: { a: 5 } }, {}]), null);
    assert.strictEqual(detectUnreadableTimeInStatus([]), null);
  });
});

// existing behaviour
describe('a corrupt [CHART] Time in Status cell beyond Cycle Time', () => {
  test('a negative time in status is its own bell notice, with its count, reason and next action: calculation', () => {
    const { detectNegativeTimeInStatus } = loadUploadedPage(null);
    // The detector alone. The rows are partial, since it reads only `timeInStatus`.
    const mixed = detectNegativeTimeInStatus([
      { timeInStatus: { a: -1 } },                 // negative
      { timeInStatus: { a: 5, b: -DAY } },         // negative in any status
      { timeInStatus: { a: Infinity, b: -5 } },    // one of each class: counted here for the finite one
      { timeInStatus: { a: -Infinity } },          // the unreadable class, never this one
      { timeInStatus: { a: 5, b: 0 } },            // real durations
      { timeInStatus: {} },                        // no record
      {},                                          // no record
    ]);
    assert.deepStrictEqual(structuredClone(mixed), { count: 3, total: 7 });
    assert.strictEqual(detectNegativeTimeInStatus([{ timeInStatus: { a: 5 } }, {}]), null);
    assert.strictEqual(detectNegativeTimeInStatus([]), null);
  });
});

// Every item is delivered exactly 10 days after it was created; status ids 1 and 4 are To Do and 3
// is active through the reserved Jira ids. Days per status id, in the order 1, 4, 3.
const NEGATIVE_TODO_CELLS = [
  [['1', 2], ['3', 8]],
  [['1', 4], ['3', 6]],
  [['1', 6], ['3', 4]],
  [['1', 8], ['3', -2]],            // a negative active time, which Cycle Time never reads
  [['1', -3], ['3', 1]],            // negative To Do time
  [['1', 5], ['4', -3], ['3', 1]],  // negative, hidden in a positive To Do total
  [['1', 20], ['4', -3], ['3', 1]], // negative, counted once although the total exceeds the 10 elapsed days
  [['1', 10.5], ['3', 0.25]],       // inconsistent: To Do exceeds the 10 elapsed days
];
const NEGATIVE_TODO_CSV = [
  TIME_IN_STATUS_HEADER,
  ...NEGATIVE_TODO_CELLS.map((entries, i) => {
    const n = i + 1;
    const cell = timeInStatusCell(entries.map(([statusId, days]) => [statusId, days * DAY]));
    return `Item ${n},DELTA-${n},5000${n},Story,Done,DELTA,Delta Project,Medium,Done,Person 1,Person 1,2026-05-01 09:00,2026-05-11 09:00,2026-05-11 09:00,,Done,2026-05-11 09:00,${cell}`;
  }),
].join('\n');

// existing behaviour
describe('a negative time in a To Do status of a delivered item', () => {
  test('gives the item no Cycle Time, so it never reaches the series, the median, the percentiles, the Service Level Expectation or the Aging reference bands', () => {
    const { state, getCycleTimeSeries, agingReferenceBands, computeKpiContext, getCycleTime } = loadUploadedPage(NEGATIVE_TODO_CSV, 'negative-todo.csv');
    const s = getCycleTimeSeries({ rows: state.rows });
    const bands = agingReferenceBands(state.rows);
    const ctx = computeKpiContext();

    // The inline CSV affords the recipe.
    assert.strictEqual(state.rows.length, 8);
    assert.strictEqual(state.inputFormat, 'snapshot');
    assert.deepStrictEqual(['1', '4', '3'].map((id) => state.statusCategoriesById[id]), ['todo', 'todo', 'active']);
    assert.strictEqual(state.filtered.length, 8);

    // Hand arithmetic: 10 elapsed days minus To Do 2, 4, 6, 8. DELTA-4's negative active time is not read.
    assert.deepStrictEqual(structuredClone(s.series.map((x) => x.row.key)), ['DELTA-1', 'DELTA-2', 'DELTA-3', 'DELTA-4']);
    assert.deepStrictEqual(structuredClone(s.series.map((x) => String(x.value))), ['8', '6', '4', '2']);

    assert.strictEqual(s.totalCompleted, 8);
    assert.strictEqual(s.computableCount, 4);
    assert.strictEqual(s.negativeExcludedCount, 3);
    assert.strictEqual(s.skewExcludedCount, 1);
    assert.strictEqual(s.unreadableExcludedCount, 0);
    assert.strictEqual(s.excludedCount, 0);
    assert.strictEqual(s.availability, 0.5);

    // The direct callers' view.
    assert.deepStrictEqual(['DELTA-5', 'DELTA-6', 'DELTA-7'].map((key) => String(getCycleTime(state.rows.find((row) => row.key === key)))),
      ['null', 'null', 'null']);

    // Sorted 2, 4, 6, 8 at rank (p / 100) * (n - 1) with linear interpolation.
    closeTo(bands.p50, 5, 9);
    closeTo(bands.p85, 7.1, 9);
    closeTo(bands.p95, 7.7, 9);
    assert.strictEqual(bands.unavailableReason, null);

    // The same four values feed the headline figures; the SLE is the 85th percentile, 7.1, rounded up.
    assert.strictEqual(ctx.cycleN, 4);
    closeTo(ctx.cycleMedian, 5, 9);
    closeTo(ctx.cycleP85, 7.1, 9);
    assert.strictEqual(ctx.sleConf, 85);
    assert.strictEqual(ctx.sleN, 4);
    assert.strictEqual(ctx.sleDays, 8);
  });
});

// Eight delivered items on custom status ids only: 10001 holds the given value and 10002 holds 0 in every row.
const onlyCorruptCsv = (corrupt) => [
  TIME_IN_STATUS_HEADER,
  ...Array.from({ length: 8 }, (_, i) => {
    const n = i + 1;
    const cell = timeInStatusCell([['10001', corrupt], ['10002', 0]]);
    return `Item ${n},BETA-${n},3000${n},Story,Done,BETA,Beta Project,Medium,Done,Person 1,Person 1,2026-05-01 09:00,2026-05-11 09:00,2026-05-11 09:00,,Done,2026-05-11 09:00,${cell}`;
  }),
].join('\n');

// existing behaviour
test('a status holding only corrupt [CHART] Time in Status values is not inferred as the backlog', () => {
  // A negative time, then an unreadable one, each read after its own load.
  const loads = [-40 * DAY, UNREADABLE].map((corrupt) => {
    const { state } = loadUploadedPage(onlyCorruptCsv(corrupt), 'only-corrupt-tis.csv');
    assert.strictEqual(state.rows.length, 8);
    return {
      inputFormat: state.inputFormat,
      categories: ['10001', '10002'].map((id) => state.statusCategoriesById[id]),
      corruptName: state.statusIdNames['10001'],
      zeroName: state.statusIdNames['10002'],
    };
  });

  assert.deepStrictEqual(loads.map((r) => r.inputFormat), ['snapshot', 'snapshot']);
  // 10002 is the only status with a real duration, and zero beats no candidate, as on a clean export.
  assert.deepStrictEqual(loads.map((r) => r.categories), [['active', 'todo'], ['active', 'todo']]);
  assert.deepStrictEqual(loads.map((r) => r.zeroName), ['To Do (inferred)', 'To Do (inferred)']);
  assert.deepStrictEqual(loads.map((r) => r.corruptName), [undefined, undefined]);
});

// Eight items delivered 10 days after they were created, on custom status ids only. 10001 holds 5 days
// in every row. 10002 holds 1, 1, 2, 2, 3 and 3 days, then a number 300 characters long that parses to a
// finite 1e300, then a time half a day over the 10-year ceiling.
const TEN_YEARS_MS = 315576000000; // 10 years of 365.25 days, typed out: the test is the independent oracle
const LONGER_THAN_TEN_YEARS_ACTIVE = [DAY, DAY, 2 * DAY, 2 * DAY, 3 * DAY, 3 * DAY, '9'.repeat(300), 3653 * DAY];
const LONGER_THAN_TEN_YEARS_CSV = [
  TIME_IN_STATUS_HEADER,
  ...LONGER_THAN_TEN_YEARS_ACTIVE.map((active, i) => {
    const n = i + 1;
    const cell = timeInStatusCell([['10001', 5 * DAY], ['10002', active]]);
    return `Item ${n},EPSILON-${n},6000${n},Story,Done,EPSILON,Epsilon Project,Medium,Done,Person 1,Person 1,2026-05-01 09:00,2026-05-11 09:00,2026-05-11 09:00,,Done,2026-05-11 09:00,${cell}`;
  }),
].join('\n');

// The Active and Cycle Time of every completed item, and what Flow Efficiency counts over them.
function flowEfficiencyOverCompleted({ getCompleted, getActiveTime, getCycleTime, flowEfficiencyAggregate }) {
  const completed = getCompleted();
  const activeByRow = new Map(), cycleByRow = new Map();
  completed.forEach((r) => { activeByRow.set(r, getActiveTime(r)); cycleByRow.set(r, getCycleTime(r)); });
  return flowEfficiencyAggregate({ completed, activeByRow, cycleByRow, cycleAvailable: true });
}

// existing behaviour
describe('a stored [CHART] Time in Status number longer than 10 years', () => {
  test('is unreadable to every figure that would add it up, at one millisecond over 10 years and not at exactly 10 years', () => {
    const page = loadUploadedPage(LONGER_THAN_TEN_YEARS_CSV, 'ten-years-tis.csv');
    const { state, getActiveTime, getCommitmentAge, getCycleTimeSeries, computeKpiContext, buildSpeedKpis, buildPredictabilityKpis } = page;
    // Typed out here, never read from the page: the test is the independent oracle for the wording.
    const ACTIVE_UNREADABLE = (n, total) => `${n} of ${total} excluded: unreadable time-in-status data (a time recorded in an active status is longer than 10 years, the longest Flowgauge accepts for one status, or too large to read), so Active Time can't be computed. Export the CSV from Jira again.`;
    const WAIT_UNREADABLE = (n, total) => `${n} of ${total} excluded: unreadable time-in-status data (a time recorded in an active status is longer than 10 years, the longest Flowgauge accepts for one status, or too large to read), so Wait Time can't be computed. Export the CSV from Jira again.`;

    assert.strictEqual(state.rows.length, 8);
    assert.strictEqual(state.inputFormat, 'snapshot');
    assert.deepStrictEqual(['10001', '10002'].map((id) => state.statusCategoriesById[id]), ['todo', 'active']);
    assert.strictEqual(state.filtered.length, 8);

    // Hand-built rows, so the exact boundary can be tried: the export holds no row at 10 years.
    const now = new Date(2025, 5, 15);
    const rowOf = (daysBeforeNow, timeInStatus) =>
      ({ created: new Date(+now - daysBeforeNow * DAY), resolved: null, statusCategoryChanged: null, timeInStatus });
    const activeOf = (timeInStatus) => String(getActiveTime(rowOf(14, timeInStatus)));
    const ageOf = (timeInStatus) => {
      const age = getCommitmentAge(rowOf(4000, timeInStatus), now);
      return { days: age.days, recorded: age.recorded };
    };
    // Exactly 10 years is a figure of 3,652.5 days; the last row's long time sits in a To Do status,
    // which Active Time never reads.
    assert.deepStrictEqual([
      activeOf({ '10001': 2 * DAY, '10002': TEN_YEARS_MS }),
      activeOf({ '10001': 2 * DAY, '10002': TEN_YEARS_MS + 1 }),
      activeOf({ '10001': 2 * DAY, '10002': 1e300 }),
      activeOf({ '10001': 3653 * DAY, '10002': 5 * DAY }),
    ], ['3652.5', 'null', 'null', '5']);
    // 4,000 days minus 3,652 To Do days.
    assert.deepStrictEqual(ageOf({ '10001': 3652 * DAY, '10002': 5 * DAY }), { days: 348, recorded: true });
    assert.deepStrictEqual(ageOf({ '10001': 3653 * DAY, '10002': 5 * DAY }), { days: null, recorded: false });

    // A clone of EPSILON-1 holding 3,653 To Do days is left out of the series as unreadable.
    const first = state.rows.find((row) => row.key === 'EPSILON-1');
    const second = state.rows.find((row) => row.key === 'EPSILON-2');
    const clone = { ...first, key: 'EPSILON-9', _idx: 8, timeInStatus: { '10001': 3653 * DAY, '10002': DAY } };
    const s = getCycleTimeSeries({ rows: [first, second, clone] });
    assert.deepStrictEqual(structuredClone({
      totalCompleted: s.totalCompleted,
      computableCount: s.computableCount,
      unreadableExcludedCount: s.unreadableExcludedCount,
      skewExcludedCount: s.skewExcludedCount,
      negativeExcludedCount: s.negativeExcludedCount,
      seriesValues: s.series.map((x) => String(x.value)),
    }), {
      totalCompleted: 3,
      computableCount: 2,
      unreadableExcludedCount: 1,
      skewExcludedCount: 0,
      negativeExcludedCount: 0,
      seriesValues: ['5', '5'],
    });

    // The loaded export: EPSILON-7 (1e300) and EPSILON-8 (3,653 days) hold the long active times.
    const series = getCycleTimeSeries({ rows: state.rows });
    const ctx = computeKpiContext();
    const flowEffContext = buildSpeedKpis(ctx).find((k) => k.id === 'flow-eff').context;
    assert.strictEqual(series.computableCount, 8);
    assert.deepStrictEqual(structuredClone(series.series.map((x) => String(x.value))), Array(8).fill('5'));
    // Six items keep an Active Time of 1, 1, 2, 2, 3 and 3 days: 12 active days over 6 x 5 cycle days.
    assert.strictEqual(ctx.flowEffPct, '40.0');
    assert.strictEqual(ctx.flowEffN, 6);
    assert.deepStrictEqual(structuredClone(flowEfficiencyOverCompleted(page).activeDefectCounts), { unreadable: 2, negative: 0, contradictory: 0 });
    assert.match(flowEffContext, figure(ACTIVE_UNREADABLE(2, 8)));
    assert.ok(!flowEffContext.includes('exceeds the elapsed calendar time'));
    // Wait Time is Cycle minus Active per item: 4, 4, 3, 3, 2 and 2 days, median 3, 30% of the 10-day Lead Time.
    assert.strictEqual(ctx.waitMedian, 3);
    assert.strictEqual(ctx.waitN, 6);
    assert.strictEqual(ctx.waitPctOfLead, 30);
    assert.match(buildPredictabilityKpis(ctx).find((k) => k.id === 'wait').context, figure(WAIT_UNREADABLE(2, 8)));
  });

  test('is raised by the unreadable time-in-status bell notice for the whole export: calculation', () => {
    const { detectUnreadableTimeInStatus } = loadUploadedPage(null);
    // The detector alone: the second and third rows are the two counted. The rows are partial, since it reads only `timeInStatus`.
    const pure = detectUnreadableTimeInStatus([
      { timeInStatus: { a: TEN_YEARS_MS } },           // exactly 10 years: readable
      { timeInStatus: { a: TEN_YEARS_MS + 1 } },       // one millisecond over: unreadable
      { timeInStatus: { a: 5, b: 1e300 } },            // too large to add up: unreadable
      { timeInStatus: { a: -(TEN_YEARS_MS + 1) } },    // negative, the other notice's class: readable here
      {},                                              // no record: readable
    ]);
    assert.deepStrictEqual(structuredClone(pure), { count: 2, total: 5 });
  });
});

// Nine items created on 1 May 2026 at 09:00 and last updated 10 days later, so one stored status time may
// run to 11 days: the 10 days the item has existed plus the one-day allowance. Status ids 10001 and 10002
// only. THETA-4 holds 11 days and one millisecond in 10001, THETA-5 exactly 11 days, THETA-6 three years in
// 10002, THETA-7 has no Updated date, THETA-8 is in progress with 12 days in 10001.
const THETA_ROWS = [
  { done: true, updated: '2026-05-11 09:00', entries: [['10001', 2 * DAY], ['10002', 4 * DAY]] },
  { done: true, updated: '2026-05-11 09:00', entries: [['10001', 2 * DAY], ['10002', 2 * DAY]] },
  { done: true, updated: '2026-05-11 09:00', entries: [['10001', 2 * DAY], ['10002', 6 * DAY]] },
  { done: true, updated: '2026-05-11 09:00', entries: [['10001', 11 * DAY + 1], ['10002', DAY]] },
  { done: true, updated: '2026-05-11 09:00', entries: [['10001', 11 * DAY], ['10002', 0]] },
  { done: true, updated: '2026-05-11 09:00', entries: [['10001', 2 * DAY], ['10002', 1096 * DAY]] },
  { done: true, updated: '', entries: [['10001', 12 * DAY], ['10002', DAY]] },
  { done: false, updated: '2026-05-11 09:00', entries: [['10001', 12 * DAY], ['10002', DAY]] },
  { done: false, updated: '2026-05-11 09:00', entries: [['10001', 2 * DAY], ['10002', DAY]] },
];
const LONGER_THAN_ITEM_CSV = [
  TIME_IN_STATUS_HEADER,
  ...THETA_ROWS.map(({ done, updated, entries }, i) => {
    const n = i + 1;
    const cell = timeInStatusCell(entries);
    return done
      ? `Item ${n},THETA-${n},7000${n},Story,Done,THETA,Theta Project,Medium,Done,Person 1,Person 1,2026-05-01 09:00,${updated},2026-05-11 09:00,,Done,2026-05-11 09:00,${cell}`
      : `Item ${n},THETA-${n},7000${n},Story,In Progress,THETA,Theta Project,Medium,,Person 1,Person 1,2026-05-01 09:00,${updated},,,In Progress,2026-05-05 09:00,${cell}`;
  }),
].join('\n');

function loadLongerThanItem() {
  const page = loadUploadedPage(LONGER_THAN_ITEM_CSV, 'longer-than-item-tis.csv');
  assert.strictEqual(page.state.rows.length, 9);
  assert.strictEqual(page.state.inputFormat, 'snapshot');
  assert.strictEqual(page.state.filtered.length, 9);
  assert.deepStrictEqual(['10001', '10002'].map((id) => page.state.statusCategoriesById[id]), ['todo', 'active']);
  return page;
}

// existing behaviour
describe('a stored [CHART] Time in Status number longer than the item has existed', () => {
  test('is judged per value against Created to the latest date the row carries, only on a row with both dates and no timeline', () => {
    const { timeInStatusValueDefect } = loadLongerThanItem();
    const created = new Date(2026, 4, 1, 9);
    const updated = new Date(2026, 4, 11, 9);
    const early = new Date(2026, 3, 21, 9); // ten days before Created
    const sixHoursBefore = new Date(2026, 4, 1, 3);
    // Partial rows: `flow` is only read for its presence.
    const base = { created, updated, resolved: null, statusCategoryChanged: null };
    const before1970 = { ...base, created: new Date(1969, 0, 1, 9), updated: new Date(1969, 0, 11, 9) };
    const results = [
      timeInStatusValueDefect({ ...base }, 11 * DAY),
      timeInStatusValueDefect({ ...base }, 11 * DAY + 1),
      timeInStatusValueDefect({ ...base, updated: null }, 400 * DAY),
      timeInStatusValueDefect({ ...base, created: null }, 400 * DAY),
      timeInStatusValueDefect({ ...base, updated: early, resolved: updated }, 5 * DAY),
      timeInStatusValueDefect({ ...base, updated: early, statusCategoryChanged: updated }, 5 * DAY),
      timeInStatusValueDefect({ ...base, updated: early }, 2 * DAY),
      timeInStatusValueDefect({ ...base, updated: early }, 0),
      timeInStatusValueDefect({ ...base, updated: sixHoursBefore }, 18 * 3600000),
      timeInStatusValueDefect({ ...base, updated: sixHoursBefore }, 18 * 3600000 + 1),
      timeInStatusValueDefect({ ...base, flow: { intervals: [] } }, 400 * DAY),
      timeInStatusValueDefect({ ...base }, 3653 * DAY),
      timeInStatusValueDefect({ ...base }, -30 * DAY),
      timeInStatusValueDefect({ ...base }, 0),
      timeInStatusValueDefect({ ...before1970 }, 11 * DAY),
      timeInStatusValueDefect({ ...before1970 }, 11 * DAY + 1),
    ];

    assert.deepStrictEqual(results, [
      null,            // exactly at the allowance
      'contradictory', // one millisecond over it
      null,            // no Updated date: not assessed
      null,            // no Created date: not assessed
      null,            // Updated before Created, but Resolved is the latest date
      null,            // Updated before Created, but Status Category Changed is the latest date
      'contradictory', // every date before Created: a reversal larger than the allowance refuses even 2 days
      'contradictory', // and refuses even a zero
      null,            // a reversal of 6 hours leaves 18 hours of allowance
      'contradictory', // one millisecond over that
      null,            // a row with a transition timeline is never assessed
      'unreadable',    // over the 10-year ceiling
      'negative',
      null,
      null,            // a row dated before 1970: the blank Resolved and Status Category Changed are left out, not read as 1970
      'contradictory', // one millisecond over the allowance on that row
    ]);
  });

  test('in an active status leaves the item out of Flow Efficiency and Wait Time and no zero is counted in its place', () => {
    const page = loadLongerThanItem();
    const { computeKpiContext, buildSpeedKpis, buildPredictabilityKpis } = page;
    // Typed out here, never read from the page: the test is the independent oracle for the wording.
    const SKEW_NOTE = "1 of 5 excluded: inconsistent time-in-status data (recorded status time exceeds the elapsed calendar time by more than 1 minute), so Flow Efficiency can't be computed reliably. Check the item's dates and status history in Jira. For such items, try the desktop app's status-transition import, which calculates times from recorded status changes.";
    const ACTIVE_CONTRADICTORY = (name) => `1 of 4 excluded: inconsistent time-in-status data (a time recorded in an active status is more than 1 day longer than the item has existed by its own dates; the recorded status time and the item's dates do not agree as read from this export), so ${name} can't be computed. Check the dates and status history in Jira, then export again.`;

    const ctx = computeKpiContext();
    const flowEffContext = (c) => buildSpeedKpis(c).find((k) => k.id === 'flow-eff').context;
    // THETA-1, 2 and 3 keep an Active Time of 4, 2 and 6 days: 12 active days over 3 x 8 cycle days.
    assert.strictEqual(ctx.flowEffPct, '50.0');
    assert.strictEqual(ctx.flowEffN, 3);
    assert.deepStrictEqual(structuredClone(flowEfficiencyOverCompleted(page).activeDefectCounts), { unreadable: 0, negative: 0, contradictory: 1 });
    assert.match(flowEffContext(ctx), figure(ACTIVE_CONTRADICTORY('Active Time')));
    assert.ok(!flowEffContext(ctx).includes('exceeds the elapsed calendar time'));
    // One skewed item handed in beside the 3 counted and 1 contradictory: a cohort of 5.
    assert.match(flowEffContext({ ...ctx, flowEffSkewExcludedCount: 1 }), figure(SKEW_NOTE));
    // Wait Time is Cycle minus Active per item: 4, 6 and 2 days, median 4, 40% of the 10-day Lead Time.
    // Counting a zero for THETA-6 would make four items with a median of 3.
    assert.strictEqual(ctx.waitMedian, 4);
    assert.strictEqual(ctx.waitN, 3);
    assert.strictEqual(ctx.waitPctOfLead, 40);
    assert.match(buildPredictabilityKpis(ctx).find((k) => k.id === 'wait').context, figure(ACTIVE_CONTRADICTORY('Wait Time')));
  });

  test('is raised by its own bell notice for the whole export with its count, reason and next action: calculation', () => {
    const { detectContradictoryTimeInStatus } = loadUploadedPage(null);
    // The detector alone: every row spans 10 days, so one stored time or the total may run to 11 days.
    const dates = { created: new Date(2026, 4, 1, 9), updated: new Date(2026, 4, 11, 9), resolved: null, statusCategoryChanged: null };
    const row = (timeInStatus, over = {}) => ({ ...dates, ...over, timeInStatus });
    const rows = [ // a row holds only the fields the detector reads
      row({ a: 400 * DAY }),                         // one time far past the dates: counted
      row({ a: 6 * DAY, b: 5 * DAY + 1 }),           // fine alone, one millisecond past the line together: counted
      row({ a: 6 * DAY, b: 5 * DAY }),               // exactly at the line together: not
      row({ a: 3653 * DAY }),                        // over 10 years, the unreadable class: not
      row({ a: -30 * DAY }),                         // the negative class: not
      row({ a: 400 * DAY, b: -DAY }),                // one of each: counted here for the conflicting one
      row({ a: 6 * DAY, b: 7 * DAY, c: -DAY }),      // a negative value keeps the total from being judged: not
      row({ a: 400 * DAY }, { updated: null }),      // no Updated date: not assessed
      { ...dates },                                  // no record
    ];
    assert.deepStrictEqual(structuredClone(detectContradictoryTimeInStatus(rows)), { count: 3, total: 9 });
    assert.strictEqual(detectContradictoryTimeInStatus([rows[2], rows[8]]), null);
    assert.strictEqual(detectContradictoryTimeInStatus([]), null);
  });
});

// ── Transition imports ────────────────────────────────────────────────────────
// Guards that the noTodoCategorised guard in getCycleTimeSeries is scoped to the
// [CHART] path. That guard catches the (end−Created)−todoDwell silent-equality
// failure mode — but a transition import doesn't use that algebra: getCycleTime
// returns row.flow.cycleDays, computed from the commitment point. So a transition
// workflow with NO status categorised 'todo' (items enter directly into an active
// status, or the user reclassified all backlog statuses) still has a perfectly
// computable Cycle Time. An unconditional guard would force the series empty and
// render the "no To Do status categorised — Cycle Time unavailable" placeholder
// despite valid cycle values.
//
// Mutation-proof: drop the `state.inputFormat !== 'transitions' &&` clause → on the
// transition import with all 'todo' removed, noTodoCategorised goes true and
// computableCount collapses to 0, failing both assertions.
// existing behaviour
describe('noTodoCategorised guard is [CHART]-path only (transition cycle survives no-todo)', () => {
  test('a transition import with no To-Do status still computes Cycle Time', () => {
    const { state, getCycleTimeSeries, applyFilters } = uploadFixture('jira_transitions.csv');
    const base = getCycleTimeSeries();
    // Baseline sanity: the fixture has a To-Do status and computes cycles.
    assert.strictEqual(base.noTodoCategorised, false);
    assert.ok(base.computableCount > 0);

    // Remove every To-Do categorisation, as a workflow with no backlog status would have.
    Object.keys(state.statusCategoriesById).forEach((id) => {
      if (state.statusCategoriesById[id] === 'todo') state.statusCategoriesById[id] = 'active';
    });
    // Precondition: we genuinely removed all 'todo' categorisations.
    assert.strictEqual(Object.values(state.statusCategoriesById).includes('todo'), false);
    // getCycleTimeSeries is memoised per refresh (keyed on state.filtered identity);
    // in production a category change runs through refresh()->applyFilters(), which
    // clears that memo. This white-box test pokes state.statusCategoriesById /
    // state.inputFormat directly, so it re-runs applyFilters() to mirror that
    // invalidation before re-reading the series.
    applyFilters();
    // With no todo + transition format, Cycle stays available.
    const afterTransition = getCycleTimeSeries();
    assert.strictEqual(afterTransition.noTodoCategorised, false);
    assert.ok(afterTransition.computableCount > 0);

    // Control: the SAME no-todo state on the [CHART] path MUST still guard (the exemption
    // is scoped to transitions, not a blanket removal of the guard).
    state.inputFormat = 'snapshot';
    applyFilters();
    assert.strictEqual(getCycleTimeSeries().noTodoCategorised, true);
  });
});

// The live clock the Aging chart extends against (wiring: tests/aging-chart.spec.ts).
// existing behaviour
describe('Transition WIP commitment-age ticks against the live now', () => {
  test('real transition rows carry flow.asOf on WIP and null when resolved (wiring)', () => {
    const { state } = uploadFixture('jira_transitions.csv');
    const wip = state.rows.find((x) => x.key === 'TEAM-4');      // committed, not resolved
    const done = state.rows.find((x) => x.key === 'TEAM-1');     // resolved

    assert.strictEqual(wip.flow.resolved, false);
    assert.strictEqual(typeof wip.flow.asOf, 'number');   // a live clock to extend against
    assert.strictEqual(done.flow.resolved, true);
    assert.strictEqual(done.flow.asOf, null);             // resolved → no open interval
  });
});

// ── The unit a duration reads in ──────────────────────────────────────────────
// The independent oracle of tests/_fast-fixture-oracle.ts, which only Playwright can load: durations straight from
// the CSV timestamps and a linear-interpolation percentile, never from the app's own functions.
const FAST_CSV = 'jira_transitions_fast.csv';
const PINNED_CSV = 'jira_transitions_fast_pinned.csv';

function toMs(s) {
  const [date, time] = s.split(' ');
  const [m, d, y] = date.split('/').map(Number);
  const [h, mi, sec] = time.split(':').map(Number);
  return Date.UTC(y, m - 1, d, h, mi, sec);
}

const fixtureCells = (name) => readFileSync(`fixtures/${name}`, 'utf8').trim().split('\n').slice(1)
  .map((line) => line.replace(/"[^"]*"/g, 'ids').split(','));

// Cycle Time per item (leaving To Do to entering Done), in hours.
function fixtureCycleHours(name) {
  const leftTodo = new Map();
  const done = new Map();
  for (const cells of fixtureCells(name)) {
    const [key, when, from, to] = [cells[0], cells[6], cells[7], cells[9]];
    if (from === 'To Do') leftTodo.set(key, toMs(when));
    if (to === 'Done') done.set(key, toMs(when));
  }
  return [...done].map(([key, end]) => (end - leftTodo.get(key)) / 3_600_000);
}

// Lead Time per item from the same timestamps (created to entering Done), in days.
const fixtureLeadDays = (name) => fixtureCells(name).filter((cells) => cells[9] === 'Done')
  .map((cells) => (toMs(cells[6]) - toMs(cells[13])) / 86_400_000);

function percentileOf(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  return sorted[lo] + (sorted[Math.ceil(idx)] - sorted[lo]) * (idx - lo);
}

// The KPI-row export text of the named tiles, through the export's own row formatter.
const exportRowTexts = ({ buildPredictabilityKpis, computeKpiContext, kpiRowText }, ids) =>
  Object.fromEntries(buildPredictabilityKpis(computeKpiContext())
    .filter((k) => ids.includes(k.id))
    .map((k) => [k.id, kpiRowText(k).text]));

// existing behaviour
describe('Cycle Time reads hours for fast delivery', () => {
  describe('unit, clustering and histogram functions', () => {
    const context = loadUploadedPage(null);
    const { durationDisplayUnit, clusterUnderCap, clusterScatterPoints, computeAdaptiveHistogram } = context;
    // The page's own Date: clustering buckets by day only what is a Date in its own realm.
    const { Date: PageDate } = loadPage('', ['Date'], context).page;

    test('the unit switches to days at exactly one day', () => {
      // Oracle: constant-valued series, whose 85th percentile equals the constant under any
      // interpolation, obvious without the code under test.
      assert.strictEqual(durationDisplayUnit(Array.from({ length: 10 }, () => ({ value: 1 }))), 'days');
      assert.strictEqual(durationDisplayUnit(Array.from({ length: 10 }, () => ({ value: 23.9 / 24 }))), 'hours');
    });

    // Dots merge by where they are drawn: a value at or above the cap is drawn at the cap.
    test('an item exactly on the cap merges with a pinned item at the same instant', () => {
      const x = new PageDate(2026, 3, 10, 9);
      const pts = [{ x, y: 1, key: 'A-1', row: {} }, { x, y: 3, key: 'A-2', row: {} }];
      const dots = clusterUnderCap(pts, 1, 1).map((d) => ({
        y: d.y, count: d.count, clipped: d._clipped, real: d.items.map((it) => it.y).sort(),
      }));
      assert.deepStrictEqual(structuredClone(dots), [{ y: 1, count: 2, clipped: true, real: [1, 3] }]);
    });

    test('an item just under the cap merges with a pinned item on the same day when their drawn gap is within the span', () => {
      const x = new PageDate(2026, 3, 10, 9);
      const pts = [{ x, y: 1 - 1 / 1000, key: 'A-1', row: {} }, { x, y: 3, key: 'A-2', row: {} }];
      assert.deepStrictEqual(structuredClone(clusterUnderCap(pts, 1, 1).map((d) => d.count)), [2]);
    });

    test('with nothing above the cap the clustering is unchanged', () => {
      const d = (day, h) => new PageDate(2026, 3, day, h);
      const pts = [
        { x: d(10, 9), y: 0.2, key: 'A-1', row: {} }, { x: d(10, 11), y: 0.21, key: 'A-2', row: {} },
        { x: d(10, 12), y: 1, key: 'A-3', row: {} }, { x: d(11, 9), y: 0.5, key: 'A-4', row: {} },
      ];
      const dots = clusterUnderCap(pts, 1, 1);
      // Hand-worked: A-1 and A-2 share a day and sit 0.01 apart, inside the threshold of 1/60.
      assert.deepStrictEqual(structuredClone(dots[0].items.map((it) => it.key)), ['A-1', 'A-2']);
      assert.deepStrictEqual(structuredClone(dots), structuredClone(clusterScatterPoints(pts, 1)));
    });

    test('computeAdaptiveHistogram without a fixed range bins exactly as before', () => {
      // Golden master: the expected values below were RECORDED from origin/main's index.html
      // (the artifact built before the fixed range existed) over these two fixed literal
      // arrays of day values. Fixed inputs, not dataset-derived durations, so no timezone can
      // shift a value across a bin edge. Two shapes keep the previous coverage of a small
      // (binSize 2) and a large (binSize 5) nice step; each has a zero and a lone far outlier
      // that must land in the overflow bin rather than compress the bulk.
      const small = [0, 0.5, 1, 1.2, 1.8, 2, 2.4, 3, 3.5, 4, 4.2, 5, 5.5, 6, 6.3, 7, 7.5, 8, 8.8, 9,
        9.5, 10, 10.6, 11, 12, 12.5, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 24, 25, 26, 28, 30, 31,
        33, 35, 38, 40, 44, 48, 55, 120];
      const large = [0, 1, 2, 3, 5, 6, 8, 9, 10, 12, 13, 15, 16, 18, 20, 22, 24, 25, 27, 30, 32, 34,
        36, 38, 40, 42, 45, 48, 50, 52, 55, 58, 60, 63, 66, 70, 74, 78, 82, 88, 95, 104, 115, 130, 260];

      assert.deepStrictEqual(structuredClone(computeAdaptiveHistogram(small)), {
        binSize: 2, visibleMax: 58, numVisibleBins: 29,
        bins: [5, 4, 4, 4, 4, 3, 3, 2, 2, 2, 2, 1, 2, 1, 1, 2, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0, 0, 1, 0, 1],
        labels: ['0', '2', '4', '6', '8', '10', '12', '14', '16', '18', '20', '22', '24', '26', '28', '30', '32', '34', '36', '38', '40', '42', '44', '46', '48', '50', '52', '54', '56', '58+'],
      });
      assert.deepStrictEqual(structuredClone(computeAdaptiveHistogram(large)), {
        binSize: 5, visibleMax: 150, numVisibleBins: 30,
        bins: [4, 4, 3, 3, 3, 2, 3, 2, 2, 2, 2, 2, 2, 1, 2, 1, 1, 1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1],
        labels: ['0', '5', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55', '60', '65', '70', '75', '80', '85', '90', '95', '100', '105', '110', '115', '120', '125', '130', '135', '140', '145', '150+'],
      });
    });
  });

  describe('footnote, export text and note on the fast delivery data', () => {
    test('the KPI-row export text reads the Cycle strip in hours and the Lead strip in days', () => {
      const hours = fixtureCycleHours(FAST_CSV);
      const lead = fixtureLeadDays(FAST_CSV);

      const rows = exportRowTexts(uploadFixture(FAST_CSV), ['lead-dist', 'cycle-dist', 'cycle']);
      assert.strictEqual(rows['cycle-dist'], [50, 70, 85, 95, 98].map((p) => `P${p} ${percentileOf(hours, p).toFixed(1)}h`).join(' · '));
      assert.strictEqual(rows.cycle, `${percentileOf(hours, 85).toFixed(1)} hours`);
      assert.strictEqual(rows['lead-dist'], [50, 70, 85, 95, 98].map((p) => `P${p} ${percentileOf(lead, p).toFixed(1)}d`).join(' · '));
    });
  });
});

// existing behaviour
describe('Lead Time reads hours for fast delivery', () => {
  test('the KPI-row export text reads the Lead tile and Lead strip in hours', () => {
    const values = fixtureLeadDays(PINNED_CSV);
    const h = (p) => `${(percentileOf(values, p) * 24).toFixed(1)}h`;

    const rows = exportRowTexts(uploadFixture(PINNED_CSV), ['lead-dist', 'lead']);
    assert.strictEqual(rows['lead-dist'], [50, 70, 85, 95, 98].map((p) => `P${p} ${h(p)}`).join(' · '));
    assert.strictEqual(rows.lead, `${(percentileOf(values, 85) * 24).toFixed(1)} hours`);
  });
});

// The list panels' compact badge drops to whole minutes, then "<1m", under an hour; exactly zero still reads zero.
// existing behaviour
describe('Item-level durations never read positive time as zero', () => {
  const { fmtAgeDaysCompact } = loadUploadedPage(null);

  test('an exactly-zero duration still reads zero: calculation', () => {
    assert.strictEqual(fmtAgeDaysCompact(0), '0h');
  });

  test('day-scale and hour-scale badges are unchanged', () => {
    const cases = [
      [null, '—'],
      [5 / 24, '5h'],
      [0.99, '24h'],
      [1, '1d'],
      [3.7, '3d'],
      [42.2, '42d'],
      [10 / 86_400, '<1m'],
      [12.5 / 1440, '12m'],
      [59.9 / 1440, '59m'],
    ];
    assert.deepStrictEqual(cases.map(([d]) => fmtAgeDaysCompact(d)), cases.map(([, s]) => s));
  });
});

// ── What an import without the needed history is told ─────────────────────────
// Aggregate status totals cannot distinguish initial To Do from later parking.
// Keep the loaded-source and positive-To-Do guards independent of the disclosure.
const DISCLOSURE = "Ordinary CSV imports record per-status totals, so Flowgauge cannot separate time in To Do before work started from later returns. Cycle Time and Work Item Age can read too short when work was parked after starting, and currently parked items may be absent from Aging. These totals cannot identify which items returned. Use the desktop Jira connection or a Status Transition CSV with the item's work-start history.";

// existing behaviour
describe('Aggregate commitment limitation on ordinary CSV imports', () => {
  test('aggregate commitment disclosure follows source and To Do evidence', () => {
    const { snapshotCommitmentCaveat } = loadUploadedPage(null);
    // A completed row with positive recorded To Do time.
    const todoRow = { timeInStatus: { '1': 100_000 } };
    // A completed row with no recorded To Do time.
    const activeRow = { timeInStatus: { '2': 100_000 } };
    // A positive aggregate with one defective negative To Do duration.
    const defectiveTodoRow = { timeInStatus: { '1': 100_000, '3': -1 } };
    const config = { statusCategoriesById: { '1': 'todo', '2': 'active', '3': 'todo' } };

    assert.strictEqual(snapshotCommitmentCaveat([todoRow], 'snapshot', config), DISCLOSURE);
    assert.strictEqual(snapshotCommitmentCaveat([activeRow], 'snapshot', config), '');
    assert.strictEqual(snapshotCommitmentCaveat([defectiveTodoRow], 'snapshot', config), '');
    assert.strictEqual(snapshotCommitmentCaveat([todoRow], 'transitions', config), '');
  });
});

// Guards the transition-aware "Cycle Time unavailable" / "Flow Efficiency
// unavailable" copy. On a SNAPSHOT import the metric needs the
// [CHART] Time in Status field, so the placeholder blames that field. On a
// TRANSITION import Cycle Time is derived from the status-transition timeline:
// there is no [CHART] field, so blaming it would be a flat lie.
// Both renderCycleUnavailableHtml (the Cycle card) and buildSpeedKpis (the Flow
// Efficiency tile, whose denominator is Cycle Time) branch on state.inputFormat.
//
// Mutation-proof: reverting either branch makes the transition path emit the
// snapshot copy, which the checks that '[CHART]' and 'company-managed' are absent
// catch. The snapshot control assertions guard against an over-correction that
// breaks the (correct) snapshot copy.
// existing behaviour
describe('Cycle / Flow-Efficiency unavailable copy is input-format aware', () => {
  test('Cycle card placeholder: transition copy cites the timeline, and no copy blames project type', () => {
    const { state, renderCycleUnavailableHtml } = loadUploadedPage(null);
    const run = (fmt) => {
      state.inputFormat = fmt;
      return {
        // some-coverage-but-below-threshold branch
        partial: String(renderCycleUnavailableHtml('below-coverage', 10, 2, 0.2)),
        // zero-coverage branch
        none: String(renderCycleUnavailableHtml('below-coverage', 10, 0, 0)),
      };
    };
    const r = { transitions: run('transitions'), snapshot: run('snapshot') };

    // Split each card's two paragraphs so the reason and the explainer are
    // pinned SEPARATELY. The explainer is the `<p class="cu-explainer">`; the
    // reason is the plain `<p>` above it. This parsing is independent of
    // renderCycleUnavailableHtml's internals, so a half-revert of just one
    // paragraph can't hide behind the other one still carrying the phrase.
    const split = (html) => {
      const exMatch = html.match(/<p class="cu-explainer">([\s\S]*?)<\/p>/);
      const reasonMatch = html.match(/<p>([\s\S]*?)<\/p>/);
      return {
        reason: reasonMatch ? reasonMatch[1] : '',
        explainer: exMatch ? exMatch[1] : '',
      };
    };
    const txPartial = split(r.transitions.partial);
    const txNone = split(r.transitions.none);

    for (const html of [r.transitions.partial, r.transitions.none]) {
      assert.ok(html.includes('Cycle Time unavailable'));
      assert.ok(html.includes('status-transition timeline'));
      assert.ok(!html.includes('[CHART] Time in Status'));
      assert.ok(!html.includes('company-managed'));
      assert.ok(!html.includes('team-managed'));
    }

    // Pin the transition PARTIAL paragraphs independently. Both the reason and
    // the explainer must cite the timeline, and NEITHER may regress to the
    // snapshot partial copy ("…has the field populated.") — a non-existent
    // field on a transition import. Asserting per-paragraph closes the
    // OR-satisfies-it loophole where one paragraph carried the phrase for both.
    assert.ok(txPartial.reason.includes('status-transition timeline'));
    assert.ok(!txPartial.reason.includes('field populated'));
    assert.ok(!txPartial.reason.includes('work-start timestamp'));
    assert.ok(txPartial.explainer.includes('recorded work-start transition'));
    assert.ok(txPartial.explainer.includes('status-transition timeline'));
    assert.ok(!txPartial.explainer.includes('field populated'));

    // The transition ZERO-coverage explainer is its own string — keep it pinned
    // too so a revert there can't masquerade behind the partial assertions.
    assert.ok(txNone.explainer.includes('status-transition timeline'));
    assert.ok(!txNone.explainer.includes('field populated'));

    // Snapshot copy still names the field, and points to the export that works without it.
    assert.ok(r.snapshot.none.includes('[CHART] Time in Status'));
    assert.doesNotMatch(r.snapshot.none, /company-managed|team-managed/);
    assert.ok(r.snapshot.none.includes('Status Transition'));
    assert.ok(r.snapshot.partial.includes('work-start timestamp'));
    // Snapshot partial explainer DOES name the (real) field — proves the
    // forbidden-substring asserts above are format-specific, not vacuous.
    assert.ok(split(r.snapshot.partial).explainer.includes('field populated'));
  });

  test('Flow Efficiency tile keeps its unavailable band input-specific and routes details to Coach', () => {
    const { state, buildSpeedKpis } = loadUploadedPage(null);
    const ctx = {
      avgTput: 0, periodLabel: 'wk', throughputContext: '',
      flowEffPct: '—', flowEffComputable: false, flowEffN: 0,
      flowEffActiveDefectCounts: { unreadable: 0, negative: 0, contradictory: 0 },
    };
    const tile = (fmt) => {
      state.inputFormat = fmt;
      return buildSpeedKpis(ctx).find((t) => t.label === 'Flow Efficiency');
    };
    const r = { transitions: tile('transitions'), snapshot: tile('snapshot') };

    // The concise tile band remains input-specific. Durable explanation for both
    // formats is available through one static Coach guide rather than inline HTML.
    assert.ok(r.transitions.context.includes('cycle time not computable'));
    assert.ok(!r.transitions.context.includes('needs [CHART]'));
    assert.ok(r.snapshot.context.includes('needs [CHART] Time in Status'));
    for (const result of [r.transitions, r.snapshot]) {
      assert.strictEqual(Object.hasOwn(result, 'tipHtml'), false);
      assert.ok(result.tip.includes('work start to delivered'));
      assert.strictEqual(result.coachGuide, 'flow-efficiency');
      assert.strictEqual(result.coachLink, 'How to read Flow Efficiency → Coach');
    }
  });
});
