import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';

// Guards getCycleTimeSeries' opts.precomputed bundle (hasAnyTis,
// hasTodoCategorised, inputFormat), threaded to replace the function's three direct
// state.* reads (06a-metric-results.js). Behaviour-preserving: when the bundle is omitted the
// function recomputes the same three values from state, exactly as before this change
// (proven separately by cycle-time-records.test.mjs, which passes no bundle).
//
// This test proves the OTHER half — that when a bundle IS passed, the
// noTodoCategorised GATE is driven by the bundle, not by state. It does NOT claim
// full purity: the cycle arithmetic still reads state.statusCategoriesById
// transitively via getCycleTime, which is deliberately out of scope, so the
// asserted values below still depend on that map. Only the three guard/skew flags
// (hasAnyTis, hasTodoCategorised, inputFormat) are threaded. Same state, same rows,
// two calls that differ ONLY in the bundle's hasTodoCategorised flag must produce
// different noTodoCategorised outcomes and different series. If the threading were
// reverted (guard reads state.statusCategoriesById directly again), both calls would
// see the SAME 'todo'-categorised map and both would return the non-empty series —
// Call B's toEqual([]) would go red.

// Days expressed in ms — NEVER wall-clock — so the arithmetic is deterministic.
const DAY = 86400000;

const sources = pageSource([
  '02c-transition-flow', '02e-completion-reopen', '02g-workflow-classification', '02h-normalized-issues',
  '02i-duration-calculations', '04-csv-parsing', '04b-work-item-types', '05-filtering', '06a-metric-results',
]);

function load() {
  const { context, page } = loadPage(sources,
    ['getCycleTimeSeries', 'getCycleTime', 'cycleUnavailableReason'],
    { state: { statusCategoriesById: {}, rows: [] } });
  return { context, ...page };
}

describe('getCycleTimeSeries — precomputed state bundle', () => {
  test('bundle drives noTodoCategorised independently of state.statusCategoriesById', () => {
    const { context: { state }, getCycleTimeSeries } = load();

    state.inputFormat = 'snapshot';
    state.completionRule = 'statusCategory';
    state.deliveredRule = 'statusCategory';
    // Real map DOES categorise 'todo' — Call B's bundle will claim otherwise, and the
    // GATE must believe the bundle, not this map. (The cycle values still read this map
    // via getCycleTime; only the noTodoCategorised guard is bundle-driven.)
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
    const cohort = [mk(0, 2, 5, 10), mk(1, 2, 5, 10)]; // clean cycle each = span(10) - todo(2) = 8
    state.rows = cohort;
    state.filtered = []; // cohort !== state.filtered → non-global path, memo bypassed

    const before = {
      rowsLen: state.rows.length,
      categories: { ...state.statusCategoriesById },
    };

    const a = getCycleTimeSeries({
      rows: cohort,
      precomputed: { hasAnyTis: true, hasTodoCategorised: true, inputFormat: 'snapshot' },
    });
    const b = getCycleTimeSeries({
      rows: cohort,
      precomputed: { hasAnyTis: true, hasTodoCategorised: false, inputFormat: 'snapshot' },
    });

    const after = {
      rowsLen: state.rows.length,
      categories: { ...state.statusCategoriesById },
    };

    const r = structuredClone({
      aNoTodo: a.noTodoCategorised,
      aVals: a.series.map(x => x.value),
      bNoTodo: b.noTodoCategorised,
      bVals: b.series.map(x => x.value),
      before,
      after,
    });

    // Call A: hasTodoCategorised:true → noTodoCategorised false → clean cycles compute.
    // Hand-derived independently of the code: Cycle = span(10) − To-Do(2) = 8 per row.
    assert.strictEqual(r.aNoTodo, false);
    assert.deepStrictEqual(r.aVals, [8, 8]);

    // Call B: SAME state, SAME rows — only hasTodoCategorised flips to false in the
    // bundle → noTodoCategorised true → series forced empty.
    assert.strictEqual(r.bNoTodo, true);
    assert.deepStrictEqual(r.bVals, []);

    // Neither call mutated state.
    assert.strictEqual(r.after.rowsLen, r.before.rowsLen);
    assert.deepStrictEqual(r.after.categories, r.before.categories);
  });
});

describe('getCycleTimeSeries availability gate', () => {
  test('Cycle Time is unavailable, never Lead Time, when no status is categorised To Do', () => {
    const { context: { state }, getCycleTimeSeries, getCycleTime, cycleUnavailableReason } = load();

    state.inputFormat = 'snapshot';
    state.completionRule = 'statusCategory';
    state.deliveredRule = 'statusCategory';
    const created = new Date(2025, 0, 1);
    const mk = (idx, spanD) => ({
      _idx: idx,
      key: 'T-' + idx,
      statusCategory: 'Done',
      resolution: 'Done',
      created,
      resolved: new Date(+created + spanD * DAY),
      statusCategoryChanged: null,
      timeInStatus: { todoId: 2 * DAY, activeId: 5 * DAY },
    });
    const cohort = [mk(0, 10), mk(1, 20)]; // Lead Time 10 and 20 days by construction
    state.rows = cohort;
    state.filtered = []; // cohort !== state.filtered → non-global path, memo bypassed

    const read = categories => {
      state.statusCategoriesById = categories;
      const cs = getCycleTimeSeries({ rows: cohort });
      return {
        available: cs.available,
        values: cs.series.map(x => x.value),
        totalCompleted: cs.totalCompleted,
        reason: cycleUnavailableReason(cs),
        perRowCycleTime: cohort.map(getCycleTime),
      };
    };

    const r = structuredClone({
      control: read({ todoId: 'todo', activeId: 'active' }),
      noTodo: read({ todoId: 'active', activeId: 'active' }),
    });

    // Control: To Do is categorised, so Cycle = Lead Time − To Do dwell(2) = 8 and 18.
    assert.strictEqual(r.control.available, true);
    assert.deepStrictEqual(r.control.values, [8, 18]);
    assert.strictEqual(r.control.reason, null);

    // Premise: with nothing categorised To Do the per-row arithmetic subtracts zero and
    // equals Lead Time, over a cohort that is fully completed.
    assert.deepStrictEqual(r.noTodo.perRowCycleTime, [10, 20]);
    assert.strictEqual(r.noTodo.totalCompleted, 2);

    // So the gate must close and the series must carry none of those Lead Time values.
    assert.strictEqual(r.noTodo.available, false);
    assert.deepStrictEqual(r.noTodo.values, []);
    assert.strictEqual(r.noTodo.reason, 'no-todo-category');
  });
});
