import { test, expect } from '@playwright/test';
import path from 'path';
import { loadDashboard } from './_helpers';

// Guards that the noTodoCategorised guard in getCycleTimeSeries is scoped to the
// [CHART] path. That guard catches the (end−Created)−todoDwell silent-equality
// failure mode — but a transition import doesn't use that algebra: getCycleTime
// returns row.flow.cycleDays, computed from the commitment point. So a transition
// workflow with NO status categorised 'todo' (items enter directly into an active
// status, or the user reclassified all backlog statuses) still has a perfectly
// computable Cycle Time. Before the fix the guard fired unconditionally, forcing the
// series empty and rendering the "no To Do status categorised — Cycle Time
// unavailable" placeholder despite valid cycle values.
//
// Mutation-proof: drop the `state.inputFormat !== 'transitions' &&` clause → on the
// transition import with all 'todo' removed, noTodoCategorised goes true and
// computableCount collapses to 0, failing both assertions.
const TRANSITIONS_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

test.describe('noTodoCategorised guard is [CHART]-path only (transition cycle survives no-todo)', () => {
  test('a transition import with no To-Do status still computes Cycle Time', async ({ page }) => {
    await loadDashboard(page, TRANSITIONS_CSV);

    const r = await page.evaluate(() => {
      const base = getCycleTimeSeries();
      // Remove every To-Do categorisation, as a workflow with no backlog status would have.
      Object.keys(state.statusCategoriesById).forEach(id => {
        if (state.statusCategoriesById[id] === 'todo') state.statusCategoriesById[id] = 'active';
      });
      const hasTodoAfter = Object.values(state.statusCategoriesById).includes('todo');
      // getCycleTimeSeries is memoised per refresh (keyed on state.filtered identity);
      // in production a category change runs through refresh()->applyFilters(), which
      // clears that memo. This white-box test pokes state.statusCategoriesById /
      // state.inputFormat directly, so it re-runs applyFilters() to mirror that
      // invalidation before re-reading the series.
      applyFilters();
      const afterTransition = getCycleTimeSeries();

      // Control: the SAME no-todo state on the [CHART] path MUST still guard (the fix
      // is scoped to transitions, not a blanket removal of the guard).
      state.inputFormat = 'snapshot';
      applyFilters();
      const afterSnapshot = getCycleTimeSeries();
      state.inputFormat = 'transitions';

      return {
        baseNoTodo: base.noTodoCategorised,
        baseComputable: base.computableCount,
        hasTodoAfter,
        transitionNoTodo: afterTransition.noTodoCategorised,
        transitionComputable: afterTransition.computableCount,
        snapshotNoTodo: afterSnapshot.noTodoCategorised,
      };
    });

    // Baseline sanity: the fixture has a To-Do status and computes cycles.
    expect(r.baseNoTodo).toBe(false);
    expect(r.baseComputable).toBeGreaterThan(0);
    // Precondition: we genuinely removed all 'todo' categorisations.
    expect(r.hasTodoAfter).toBe(false);
    // THE FIX: with no todo + transition format, Cycle stays available.
    expect(r.transitionNoTodo).toBe(false);
    expect(r.transitionComputable).toBeGreaterThan(0);
    // Control: the [CHART] path still blanks in the same no-todo state (guard intact).
    expect(r.snapshotNoTodo).toBe(true);
  });
});
