import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02f-date-calculations.js',
  'script/02g-workflow-classification.js', 'script/02h-normalized-issues.js',
  'script/02i-duration-calculations.js',
].includes(name)).map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const duration = vm.runInNewContext(`${sources}\n;({
  mapImportedIssueRows, githubIssueLabelConfig, deriveStatusCategoriesFromStages,
  computeFlowFromTransitions, getCycleTimeWithConfig, getActiveTimeWithConfig,
  getCommitmentAgeWithConfig, workItemAgeDaysWithResolver, timeInStatusDefectWithConfig,
  cycleTimeItems, activeTimeByRow, agingWipItemsWithResolver, fromFlowElseTis, sumTimeInStatusByCategoryWithConfig,
})`);
const context = {
  inputFormat: 'snapshot', slashDateOrder: 'mdy',
  github: duration.githubIssueLabelConfig(null, null, new Map(), new Map()),
};
const config = { statusCategoriesById: duration.deriveStatusCategoriesFromStages({ stages: [
  { category: 'todo', statuses: ['todo', 'todo2'] },
  { category: 'active', statuses: ['work', 'work2'] },
  { category: 'done', statuses: ['done'] },
] }) };

const resolveCycle = (row, { workflowConfig = config } = {}) => duration.getCycleTimeWithConfig(row, workflowConfig);
const resolveActive = (row, { workflowConfig = config } = {}) => duration.getActiveTimeWithConfig(row, workflowConfig);

function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} should be close to ${expected}`);
}

test('duration consumers preserve snapshot values and unavailable records', () => {
  const rows = duration.mapImportedIssueRows([{
    Key: 'D-1', Created: '2025-01-01T00:00:00Z', Resolved: '2025-01-11T00:00:00Z',
    Updated: '2025-01-11T00:00:00Z', Status: 'done',
    'Custom field ([CHART] Time in Status)': 'todo_*:*_1_*:*_259200000_*|*_work_*:*_1_*:*_432000000',
  }, {
    Key: 'D-2', Created: '2025-01-01T00:00:00Z', Resolved: '2025-01-11T00:00:00Z',
    Updated: '2025-01-11T00:00:00Z', Status: 'done',
  }], context);
  const facts = { hasAnyTis: true, hasTodoCategorised: true, inputFormat: 'snapshot' };
  const cycle = duration.cycleTimeItems(rows, config, facts, resolveCycle);
  assert.equal(cycle.noTodoCategorised, false);
  assert.equal(cycle.items.length, 2);
  assert.equal(cycle.items[0].row, rows[0]);
  assert.equal(cycle.items[0].value, 7); // Ten calendar days less three To Do days.
  assert.equal(cycle.items[1].row, rows[1]);
  assert.equal(cycle.items[1].value, null);
  assert.equal(cycle.computable.length, 1);
  assert.equal(cycle.computable[0], cycle.items[0]);
  const active = duration.activeTimeByRow(rows, resolveActive, { workflowConfig: config });
  assert.equal(active.size, 2);
  assert.equal(active.get(rows[0]), 5);
  assert.equal(active.get(rows[1]), null);
  const noTodo = duration.cycleTimeItems(rows, config, { ...facts, hasTodoCategorised: false }, resolveCycle);
  assert.equal(noTodo.noTodoCategorised, true);
  assert.equal(noTodo.items.length, 0);
  assert.equal(noTodo.computable.length, 0);
  const transition = duration.mapImportedIssueRows([
    { Key: 'T-1', Created: '2025-01-01T00:00:00Z', Status: 'done',
      'Status Transition.date': '2025-01-04T00:00:00Z', 'Status Transition.from': 'todo', 'Status Transition.to': 'work' },
    { Key: 'T-1', 'Status Transition.date': '2025-01-11T00:00:00Z',
      'Status Transition.from': 'work', 'Status Transition.to': 'done' },
  ], { ...context, inputFormat: 'transitions' })[0];
  transition.flow = duration.computeFlowFromTransitions(transition.transitions, {
    created: transition.created, end: new Date('2025-01-11T00:00:00Z'),
    now: new Date('2025-01-12T00:00:00Z'), currentStatus: transition.status,
    catOf: status => config.statusCategoriesById[status],
  });
  const transitionCycle = duration.cycleTimeItems([transition], config, {
    ...facts, hasTodoCategorised: false, inputFormat: 'transitions',
  }, resolveCycle);
  assert.equal(transitionCycle.noTodoCategorised, false);
  assert.equal(transitionCycle.computable[0].row, transition);
  assert.equal(transitionCycle.computable[0].value, 7);

  const atMinute = { ...rows[0], timeInStatus: { todo: 864060000, work: 0 } };
  const pastMinute = { ...rows[0], timeInStatus: { todo: 864060001, work: 0 } };
  assert.equal(duration.getCycleTimeWithConfig(atMinute, config), 0);
  assert.equal(duration.getCycleTimeWithConfig(pastMinute, config), null);
  for (const [category, key, second, read] of [
    ['todo', 'todo', 'todo2', duration.getCycleTimeWithConfig],
    ['active', 'work', 'work2', duration.getActiveTimeWithConfig],
  ]) {
    // The normalized store retains these numeric values for honesty detectors.
    for (const [values, defect] of [
      [{ [key]: Infinity, [second]: -Infinity }, 'unreadable'],
      [{ [key]: -1e308, [second]: -1e308 }, 'unreadable'],
      [{ [key]: -1, [second]: 2 }, 'negative'],
      [{ [key]: 315576000001 }, 'unreadable'],
      [{ [key]: 1036800000 }, 'contradictory'],
    ]) {
      const hostile = { ...rows[0], timeInStatus: values };
      assert.equal(duration.timeInStatusDefectWithConfig(hostile, category, config), defect);
      assert.equal(read(hostile, config), null);
    }
  }
  const contradictoryTotal = { ...rows[0], timeInStatus: { todo: 518400000, work: 518400000 } };
  assert.equal(duration.timeInStatusDefectWithConfig(contradictoryTotal, 'todo', config), 'contradictoryTotal');
  assert.equal(duration.timeInStatusDefectWithConfig(contradictoryTotal, 'active', config), 'contradictoryTotal');
  assert.equal(duration.getCycleTimeWithConfig(contradictoryTotal, config), null);
  assert.equal(duration.getActiveTimeWithConfig(contradictoryTotal, config), null);
});

test('duration age consumers preserve recorded metadata and the live clock', () => {
  const row = duration.mapImportedIssueRows([{
    Key: 'W-1', Created: '2025-01-01T00:00:00Z', Status: 'work',
    'Status Transition.date': '2025-01-03T00:00:00Z',
    'Status Transition.from': 'todo', 'Status Transition.to': 'work',
  }], { ...context, inputFormat: 'transitions' })[0];
  const asOf = new Date('2025-01-08T00:00:00Z');
  const now = new Date('2025-01-10T00:00:00Z');
  const resolveAge = (item, clock = now) => duration.getCommitmentAgeWithConfig(item, clock, config);
  row.flow = duration.computeFlowFromTransitions(row.transitions, {
    created: row.created, now: asOf, currentStatus: row.status,
    catOf: status => config.statusCategoriesById[status],
  });
  assert.equal(row.flow.ageDays, 5); // Commitment at day two, observation at day seven.
  assert.deepEqual({ ...duration.getCommitmentAgeWithConfig(row, now, config) }, {
    days: 7, recorded: true, includesLive: true,
  });
  assert.deepEqual({ ...duration.getCommitmentAgeWithConfig(row, new Date('2025-01-07T00:00:00Z'), config) }, {
    days: 5, recorded: true, includesLive: true,
  });
  assert.equal(duration.workItemAgeDaysWithResolver(row, now, resolveAge), 7);
  const aged = duration.agingWipItemsWithResolver([row], now, resolveAge)[0];
  assert.deepEqual({ ...aged }, {
    key: 'W-1', age: 7, estimated: false, includesLive: true, status: 'work', row,
  });
  const unavailable = [
    { ...row, flow: duration.computeFlowFromTransitions(row.transitions, {
      created: row.created, end: asOf, now: asOf, currentStatus: 'done',
      catOf: status => config.statusCategoriesById[status],
    }) },
    { ...row, flow: duration.computeFlowFromTransitions([], {
      created: row.created, now: asOf, currentStatus: 'todo',
      catOf: status => config.statusCategoriesById[status],
    }) },
  ];
  for (const item of unavailable) {
    assert.deepEqual({ ...duration.getCommitmentAgeWithConfig(item, now, config) }, {
      days: null, recorded: false, includesLive: false,
    });
    assert.equal(duration.workItemAgeDaysWithResolver(item, now, resolveAge), null);
  }
  const noClock = { ...row, flow: { ...row.flow, asOf: null } };
  assert.deepEqual({ ...duration.getCommitmentAgeWithConfig(noClock, now, config) }, {
    days: 5, recorded: true, includesLive: false,
  });
  const snapshot = duration.mapImportedIssueRows([{
    Key: 'S-1', Created: '2025-01-01T00:00:00Z', Status: 'work',
  }], context)[0];
  const fallback = duration.agingWipItemsWithResolver([snapshot, row], now, resolveAge);
  assert.equal(fallback[0].row, snapshot);
  assert.equal(fallback[0].age, 9);
  assert.equal(fallback[0].estimated, true);
  assert.equal(fallback[0].includesLive, false);
  assert.equal(fallback[1].row, row);
  assert.equal(fallback[1].age, 7);
  // A present null timeline value still outranks otherwise computable stored times.
  const nullFlow = { ...snapshot, timeInStatus: { todo: 172800000 }, flow: unavailable[1].flow };
  assert.deepEqual({ ...duration.getCommitmentAgeWithConfig(nullFlow, now, config) }, {
    days: null, recorded: false, includesLive: false,
  });
});

test('getCycleTime and getCommitmentAge subtract the SAME To-Do time for an identical [CHART] row', () => {
  // This is the drift the shared sum prevents: a completed item's Cycle and an
  // otherwise-identical WIP item's commitment age must subtract the same To-Do time,
  // so their only difference is end-vs-now. Both route through sumTimeInStatusByCategoryWithConfig.
  const DAY = 86400000;
  const workflowConfig = { statusCategoriesById: { todoS: 'todo', actS: 'active' } };
  const created = new Date('2025-01-01T00:00:00');
  const tis = { todoS: 3 * DAY, actS: 7 * DAY };           // 3d To-Do, 7d active
  // Completed: 10-day span, resolved → Cycle = (10 − 3) = 7d. (No row.flow → [CHART] path.)
  const completed = { created, resolved: new Date(+created + 10 * DAY), timeInStatus: tis };
  const cycle = duration.getCycleTimeWithConfig(completed, workflowConfig);
  // WIP: same TiS, no resolution, aged to created+10d → age = (10 − 3) = 7d.
  const wip = { created, timeInStatus: tis };
  const age = duration.getCommitmentAgeWithConfig(wip, new Date(+created + 10 * DAY), workflowConfig).days;
  const r = { cycle, age };
  // Mutation: change getCommitmentAge's [CHART] branch to subtract a different category
  // (or inline a divergent loop) → age ≠ 7 while cycle stays 7.
  closeTo(r.cycle, 7, 6);
  closeTo(r.age, 7, 6);
});

test('getCommitmentAge returns not-computable (not a floored 0) on the same clock-skew class getCycleTime excludes', () => {
  const DAY = 86400000;
  const workflowConfig = { statusCategoriesById: { todoS: 'todo', actS: 'active' } };
  const created = new Date('2025-01-01T00:00:00');
  // Recorded To-Do dwell (6d) EXCEEDS the elapsed span to `now` (4d) — clock-skew /
  // retro-edit / partial-TiS, internally inconsistent data.
  const tis = { todoS: 6 * DAY, actS: 1 * DAY };
  const now = new Date(+created + 4 * DAY);
  const wip = { created, timeInStatus: tis };
  const age = duration.getCommitmentAgeWithConfig(wip, now, workflowConfig);
  // Consistency lock: the identical shape (created, resolved: now, same TiS) fed to
  // getCycleTime must ALSO be not-computable — proving age matches cycle on this class.
  const completed = { created, resolved: now, timeInStatus: tis };
  const cycle = duration.getCycleTimeWithConfig(completed, workflowConfig);
  const r = { days: age.days, recorded: age.recorded, cycle };
  // Mutation: flooring every negative result to 0 turns these red (days becomes 0, recorded stays true).
  assert.equal(r.days, null);
  assert.equal(r.recorded, false);
  assert.equal(r.cycle, null);
});

// Boundary golden master: a To Do time exactly equal to the elapsed time (age = 0) is a just-committed item, not an inconsistent record, so it returns a real 0-day age (recorded). Hand-computed: 6d elapsed - 6d To Do = 0. The allowance either side of zero is pinned by the next test.
test('getCommitmentAge returns a real 0 (not not-computable) at the exact ageMs === 0 boundary', () => {
  const DAY = 86400000;
  const workflowConfig = { statusCategoriesById: { todoS: 'todo', actS: 'active' } };
  const created = new Date('2025-01-01T00:00:00');
  // Recorded To-Do dwell (6d) EXACTLY equals the elapsed span to `now` (6d): the item
  // spent all its life in To-Do and has just committed → commitment age is genuinely 0.
  const tis = { todoS: 6 * DAY };
  const now = new Date(+created + 6 * DAY);
  const age = duration.getCommitmentAgeWithConfig({ created, timeInStatus: tis }, now, workflowConfig);
  const r = { days: age.days, recorded: age.recorded };
  // Mutation: making elapsedLessToDoMs return null at zero turns these red (days becomes null, recorded false).
  assert.equal(r.days, 0);
  assert.equal(r.recorded, true);
});

// Jira writes Created and Resolved to the minute and stores status times to the millisecond, so a
// To Do time can run up to a minute longer than the dates allow: that is zero, and one
// millisecond more is an inconsistent record with no figure. Hand-computed: 6d elapsed less
// (6d + 1 ms | 6d + 60,000 ms | 6d + 60,001 ms) To Do is -1 ms, -60,000 ms, -60,001 ms.
test('a To Do time up to one minute longer than the elapsed time gives a Cycle Time and a Work Item Age of zero and one millisecond more gives neither', () => {
  const DAY = 86400000;
  const workflowConfig = { statusCategoriesById: { todoS: 'todo', actS: 'active' } };
  const created = new Date('2025-01-01T00:00:00');
  const end = new Date(+created + 6 * DAY);
  const at = (overMs) => {
    const timeInStatus = { todoS: 6 * DAY + overMs };
    const age = duration.getCommitmentAgeWithConfig({ created, timeInStatus }, end, workflowConfig);
    return { cycle: duration.getCycleTimeWithConfig({ created, resolved: end, timeInStatus }, workflowConfig), days: age.days, recorded: age.recorded };
  };
  const r = { a: at(1), b: at(60000), c: at(60001) };
  // Mutation: replacing `-TIME_IN_STATUS_ROUNDING_ALLOWANCE_MS` with `0` in elapsedLessToDoMs turns a and b red
  // (null instead of 0); returning `ms` in place of `Math.max(0, ms)` turns them red (a negative figure).
  assert.equal(r.a.cycle, 0);
  assert.equal(r.a.days, 0);
  assert.equal(r.a.recorded, true);
  assert.equal(r.b.cycle, 0);
  assert.equal(r.b.days, 0);
  assert.equal(r.b.recorded, true);
  assert.equal(r.c.cycle, null);
  assert.equal(r.c.days, null);
  assert.equal(r.c.recorded, false);
});

// With no To Do status the [CHART] subtraction removes nothing, so the result would be the
// calendar age. The condition is the BOARD's (no status categorised To Do), not the row's.
test('getCommitmentAge is not computable on a time-in-status row when no status is categorised To Do, and only then', () => {
  const DAY = 86400000;
  const created = new Date('2025-01-01T00:00:00');
  const now = new Date(+created + 10 * DAY);
  const noTodoConfig = { statusCategoriesById: { actS: 'active', waitS: 'wait' } };
  const noTodoStatus = duration.getCommitmentAgeWithConfig({ created, timeInStatus: { actS: 7 * DAY, waitS: 1 * DAY } }, now, noTodoConfig);
  // A transition row carries its own commitment point, so it keeps its age.
  const transitionRow = duration.getCommitmentAgeWithConfig({ created, flow: { ageDays: 4, asOf: +now } }, now, noTodoConfig);
  const workflowConfig = { statusCategoriesById: { todoS: 'todo', actS: 'active' } };
  // The board has a To Do status and this row recorded no time in it: 10 elapsed − 0 To Do = 10.
  const noTodoTime = duration.getCommitmentAgeWithConfig({ created, timeInStatus: { actS: 7 * DAY } }, now, workflowConfig);
  const r = { noTodoStatus, transitionRow, noTodoTime };
  assert.deepEqual({ ...r.noTodoStatus }, { days: null, recorded: false, includesLive: false });
  assert.equal(r.transitionRow.days, 4);
  assert.equal(r.transitionRow.recorded, true);
  assert.equal(r.noTodoTime.days, 10);
  assert.equal(r.noTodoTime.recorded, true);
});

test('a committed WIP item advances with now regardless of current status; never-committed/resolved have none', () => {
  const DAY = 86400000;
  const workflowConfig = { statusCategoriesById: { 'In Progress': 'active', 'To Do': 'todo' } };
  const asOf = 1000 * DAY; // fixed normalize-time capture
  const activeRow = { status: 'In Progress', flow: { ageDays: 5, resolved: false, asOf } };
  const parkedRow = { status: 'To Do',       flow: { ageDays: 5, resolved: false, asOf } }; // committed, parked back
  const neverRow  = { status: 'To Do',       flow: { ageDays: null, resolved: false, asOf } }; // never committed
  const resolvedRow = { status: 'In Progress', flow: { ageDays: null, resolved: true, asOf: null } };
  const at0 = new Date(asOf);
  const at2 = new Date(asOf + 2 * DAY);
  const r = {
    activeAt0:  duration.getCommitmentAgeWithConfig(activeRow, at0, workflowConfig).days,
    activeAt2:  duration.getCommitmentAgeWithConfig(activeRow, at2, workflowConfig).days,
    parkedAt2:  duration.getCommitmentAgeWithConfig(parkedRow, at2, workflowConfig).days,
    neverAge:   duration.getCommitmentAgeWithConfig(neverRow, at2, workflowConfig).days,
    resolvedAge: duration.getCommitmentAgeWithConfig(resolvedRow, at2, workflowConfig).days,
  };

  // At now=asOf there's no extra to add → the engine's value.
  closeTo(r.activeAt0, 5, 5);
  // 2 days later the open interval has accrued 2 more days of age.
  closeTo(r.activeAt2, 7, 5);
  // KEY commitment-age semantic: a parked-after-commit item STILL ages (no
  // active-only gate) — the commitment clock runs until the item is done.
  closeTo(r.parkedAt2, 7, 5);
  // Never-committed (still in To-Do, never started) → no commitment age.
  assert.equal(r.neverAge, null);
  // Resolved → no open interval → no commitment age.
  assert.equal(r.resolvedAge, null);
});

// Browser case kept as the one test per function: tests/flow-metric-helpers.spec.ts.
test('fromFlowElseTis prefers the flow value (even when null) and only falls back when row.flow is absent', () => {
  const r = {
    flowWins: duration.fromFlowElseTis({ flow: { cycleDays: 7 } }, f => f.cycleDays, () => 'TIS'),
    // flow present but its field is null ⇒ STILL the flow value (presence decides, not truthiness).
    flowNullHonoured: duration.fromFlowElseTis({ flow: { cycleDays: null } }, f => f.cycleDays, () => 'TIS'),
    tisFallback: duration.fromFlowElseTis({ timeInStatus: {} }, f => f.cycleDays, () => 'TIS'),
  };
  assert.equal(r.flowWins, 7);
  assert.equal(r.flowNullHonoured, null);
  assert.equal(r.tisFallback, 'TIS');
});

// The browser exercises the same category summation through the Cycle Time tile.
test('sumTimeInStatusByCategoryWithConfig sums only the matching category, and 0 without TiS', () => {
  const { sumTimeInStatusByCategoryWithConfig } = duration;
  const workflowConfig = { statusCategoriesById: { '1': 'todo', '2': 'active', '3': 'todo', '4': 'wait' } };
  const row = { timeInStatus: { '1': 100, '2': 200, '3': 50, '4': 999 } };
  const r = {
    todo: sumTimeInStatusByCategoryWithConfig(row, 'todo', workflowConfig),     // 100 + 50
    active: sumTimeInStatusByCategoryWithConfig(row, 'active', workflowConfig), // 200
    wait: sumTimeInStatusByCategoryWithConfig(row, 'wait', workflowConfig),     // 999
    absent: sumTimeInStatusByCategoryWithConfig(row, 'done', workflowConfig),   // 0 — no status in 'done'
    noTis: sumTimeInStatusByCategoryWithConfig({}, 'todo', workflowConfig),     // 0 — row has no timeInStatus
  };
  // Mutation: drop the category filter (sum everything) → todo becomes 1349, not 150.
  assert.strictEqual(r.todo, 150);
  assert.strictEqual(r.active, 200);
  assert.strictEqual(r.wait, 999);
  assert.strictEqual(r.absent, 0);
  assert.strictEqual(r.noTis, 0);
});

// Generated rows, one Park-Miller stream per case (seed = base + case index, so a printed seed reruns
// that case alone). The oracle is the snapshot Cycle Time definition (docs/METRICS.md#metric-definitions):
// elapsed calendar time (Resolved less Created) less a To Do time that is never negative, with up to one
// minute below zero read as zero, so a figure lies in [0, calendar time]. The bounds come from the
// instants the generator wrote, never from production code.
test('generated snapshot rows never give a Cycle Time that is negative, not a number or longer than the item\'s calendar time', () => {
  const BASE_SEED = 2502;
  const CASES = 2000;
  const MS_PER_MINUTE = 60 * 1000;
  const MS_PER_DAY = 86400000;
  const statusIds = ['todo', 'todo2', 'work', 'work2', 'done', 'other'];
  let figures = 0;
  let nulls = 0;
  for (let caseIndex = 0; caseIndex < CASES; caseIndex++) {
    const seed = BASE_SEED + caseIndex;
    let s = seed;
    const next = () => { s = (s * 48271) % 2147483647; return (s - 1) / 2147483646; };
    for (let warm = 0; warm < 8; warm++) next(); // small seeds start in a narrow band
    const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
    const pick = list => list[int(0, list.length - 1)];

    const createdMs = Date.UTC(2025, 0, 1) + int(0, 400) * MS_PER_DAY
      + (next() < 0.5 ? int(0, 1439) * MS_PER_MINUTE : int(0, MS_PER_DAY - 1));
    let resolvedMs = null;
    if (next() >= 0.1) {
      resolvedMs = createdMs + pick([
        () => 0, () => -30000, () => 30000, () => 1,
        () => -int(1, 2 * MS_PER_DAY), () => int(1, 200 * MS_PER_DAY),
        () => int(1, 200 * MS_PER_DAY), () => int(1, 200 * MS_PER_DAY),
      ])();
    }
    const elapsedMs = resolvedMs === null ? 5 * MS_PER_DAY : Math.max(0, resolvedMs - createdMs);
    // Updated after Resolved, or on an unresolved item, where it must never stand in as the completion date.
    const updatedMs = pick([null, resolvedMs, (resolvedMs ?? createdMs) + int(1, MS_PER_DAY)]);

    let tisField = '';
    if (next() >= 0.1) {
      tisField = Array.from({ length: int(1, 4) }, () => {
        const value = pick([
          () => 0, () => int(1, 1000), () => Math.max(0, elapsedMs + int(-2 * MS_PER_MINUTE, 2 * MS_PER_MINUTE)),
          () => elapsedMs + int(1, 2 * MS_PER_DAY), () => -int(1, 2 * MS_PER_DAY), () => -int(1, 2 * MS_PER_DAY),
          () => String(4e11), () => '9'.repeat(400), () => '-' + '9'.repeat(400), () => 'abc',
        ])();
        return `${pick(statusIds)}_*:*_1_*:*_${value}`;
      }).join('_*|*_');
    }

    const raw = { Key: `G-${caseIndex}`, Created: new Date(createdMs).toISOString(), Status: 'done',
      'Custom field ([CHART] Time in Status)': tisField };
    if (resolvedMs !== null) raw.Resolved = new Date(resolvedMs).toISOString();
    if (updatedMs !== null) raw.Updated = new Date(updatedMs).toISOString();

    const where = `seed ${seed}, case ${caseIndex}, row ${JSON.stringify(raw)}`;
    let result;
    try {
      const [row] = duration.mapImportedIssueRows([raw], context);
      result = duration.getCycleTimeWithConfig(row, config);
    } catch (error) {
      throw new Error(`threw on ${where}`, { cause: error });
    }
    if (result === null) { nulls++; continue; }
    figures++;
    assert.ok(resolvedMs !== null, `a figure without a Resolved date: ${where}`);
    assert.equal(typeof result, 'number', where);
    assert.ok(Number.isFinite(result), `not finite (${result}): ${where}`);
    assert.ok(result >= 0, `negative (${result}): ${where}`);
    const calendarDays = Math.max(0, (resolvedMs - createdMs) / MS_PER_DAY);
    assert.ok(result <= calendarDays, `${result} days is longer than the ${calendarDays} calendar days: ${where}`);
  }
  console.log(`generated Cycle Time cases: ${figures} figures, ${nulls} null of ${CASES} (${(100 * figures / CASES).toFixed(1)}% figures)`);
  assert.ok(nulls > 0, 'the generator never reached a null outcome');
  assert.ok(figures >= CASES * 0.2, `only ${figures} of ${CASES} cases gave a figure; the test would check too little`);
});
