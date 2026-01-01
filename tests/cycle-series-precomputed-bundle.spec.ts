import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Guards getCycleTimeSeries' opts.precomputed bundle (hasAnyTis,
// hasTodoCategorised, inputFormat), threaded to replace the function's three direct
// state.* reads (06a-metric-results.js). Behaviour-preserving: when the bundle is omitted the
// function recomputes the same three values from state, exactly as before this change
// (proven separately by cycle-touch-chart-formula.spec.ts, which passes no bundle).
//
// This spec proves the OTHER half — that when a bundle IS passed, the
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

test.describe('getCycleTimeSeries — precomputed state bundle', () => {
  test('bundle drives noTodoCategorised independently of state.statusCategoriesById', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate((DAY) => {
      state.inputFormat = 'snapshot';
      state.completionRule = 'statusCategory';
      state.deliveredRule = 'statusCategory';
      // Real map DOES categorise 'todo' — Call B's bundle will claim otherwise, and the
      // GATE must believe the bundle, not this map. (The cycle values still read this map
      // via getCycleTime; only the noTodoCategorised guard is bundle-driven.)
      state.statusCategoriesById = { todoId: 'todo', activeId: 'active' };
      const created = new Date(2025, 0, 1);
      const mk = (idx: number, todoD: number, activeD: number, spanD: number) => ({
        _idx: idx,
        key: 'T-' + idx,
        statusCategory: 'Done',
        resolution: 'Done',
        created,
        resolved: new Date(+created + spanD * DAY),
        statusCategoryChanged: null,
        timeInStatus: { todoId: todoD * DAY, activeId: activeD * DAY },
      }) as Partial<NormalizedIssue> as NormalizedIssue;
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

      return {
        aNoTodo: a.noTodoCategorised,
        aVals: a.series.map((x: any) => x.value),
        bNoTodo: b.noTodoCategorised,
        bVals: b.series.map((x: any) => x.value),
        before,
        after,
      };
    }, DAY);

    // Call A: hasTodoCategorised:true → noTodoCategorised false → clean cycles compute.
    // Hand-derived independently of the code: Cycle = span(10) − To-Do(2) = 8 per row.
    expect(r.aNoTodo).toBe(false);
    expect(r.aVals).toEqual([8, 8]);

    // Call B: SAME state, SAME rows — only hasTodoCategorised flips to false in the
    // bundle → noTodoCategorised true → series forced empty.
    expect(r.bNoTodo).toBe(true);
    expect(r.bVals).toEqual([]);

    // Neither call mutated state.
    expect(r.after.rowsLen).toBe(r.before.rowsLen);
    expect(r.after.categories).toEqual(r.before.categories);
  });
});

test.describe('getCycleTimeSeries availability gate', () => {
  test('Cycle Time is unavailable, never Lead Time, when no status is categorised To Do', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate((DAY) => {
      state.inputFormat = 'snapshot';
      state.completionRule = 'statusCategory';
      state.deliveredRule = 'statusCategory';
      const created = new Date(2025, 0, 1);
      const mk = (idx: number, spanD: number) => ({
        _idx: idx,
        key: 'T-' + idx,
        statusCategory: 'Done',
        resolution: 'Done',
        created,
        resolved: new Date(+created + spanD * DAY),
        statusCategoryChanged: null,
        timeInStatus: { todoId: 2 * DAY, activeId: 5 * DAY },
      }) as Partial<NormalizedIssue> as NormalizedIssue;
      const cohort = [mk(0, 10), mk(1, 20)]; // Lead Time 10 and 20 days by construction
      state.rows = cohort;
      state.filtered = []; // cohort !== state.filtered → non-global path, memo bypassed

      const read = (categories: typeof state.statusCategoriesById) => {
        state.statusCategoriesById = categories;
        const cs = getCycleTimeSeries({ rows: cohort });
        return {
          available: cs.available,
          values: cs.series.map((x: any) => x.value),
          totalCompleted: cs.totalCompleted,
          reason: cycleUnavailableReason(cs),
          perRowCycleTime: cohort.map(getCycleTime),
        };
      };

      return {
        control: read({ todoId: 'todo', activeId: 'active' }),
        noTodo: read({ todoId: 'active', activeId: 'active' }),
      };
    }, DAY);

    // Control: To Do is categorised, so Cycle = Lead Time − To Do dwell(2) = 8 and 18.
    expect(r.control.available).toBe(true);
    expect(r.control.values).toEqual([8, 18]);
    expect(r.control.reason).toBeNull();

    // Premise: with nothing categorised To Do the per-row arithmetic subtracts zero and
    // equals Lead Time, over a cohort that is fully completed.
    expect(r.noTodo.perRowCycleTime).toEqual([10, 20]);
    expect(r.noTodo.totalCompleted).toBe(2);

    // So the gate must close and the series must carry none of those Lead Time values.
    expect(r.noTodo.available).toBe(false);
    expect(r.noTodo.values).toEqual([]);
    expect(r.noTodo.reason).toBe('no-todo-category');
  });
});
