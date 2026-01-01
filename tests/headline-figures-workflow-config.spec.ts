import { test, expect } from '@playwright/test';
import { installHeadlineFixture } from './_headline-fixture.mjs';
import { INDEX_HTML } from './_helpers';

declare const headlineFixture: any;

test.describe('computeHeadlineFigures: the workflow configuration is an input', () => {
  test('a workflow configuration handed in over the dashboard selection is computed fresh and leaves the dashboard cohort untouched', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(installHeadlineFixture);
    const result = await page.evaluate(() => {
      const { rows, configurations, settingsFor, now, coverageCutoffMs } = headlineFixture;
      const A = configurations.A;
      // The three dataset facts equal the handed ones; only the completion rule differs.
      Object.assign(state, { ...A.workflowConfig, inputFormat: 'snapshot', completionRule: 'statusCategory' });
      state.rows = rows;
      state.filtered = rows;
      const dashboardCounts = () => ({
        completed: getCompleted().length, lead: getLeadTimeSeries().series.length, cycle: getCycleTimeSeries().series.length,
      });
      const handedWith = (workflowConfig: any) => computeHeadlineFigures({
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
    });

    const dashboard = { completed: 3, lead: 3, cycle: 3 };
    const handed = { completed: 4, lead: 4, cycle: 4 };
    expect(result.step1).toEqual({ before: dashboard, handed, after: dashboard });
    expect(result.step2).toEqual({ handed, dashboard });
    // The dashboard's own configuration is served the dashboard's cohort from the memo: the very array, not an equal one.
    expect(result.sameArray).toBe(true);
  });

  test('the dashboard cohort is rebuilt when the dashboard\'s workflow configuration changes without a refresh', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(installHeadlineFixture);
    const result = await page.evaluate(() => {
      const { rows, configurations, settingsFor, now, coverageCutoffMs } = headlineFixture;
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
    });

    expect(result.warmed).toEqual({ completed: 3, lead: 3, cycle: 3 });
    expect(result.handedAfterChange).toEqual({ completed: 4, lead: 4, cycle: 4 });
    expect(result.dashboardAfterChange).toEqual({ completed: 4, lead: 4, cycle: 4 });
    // The rebuilt memo is served: the very array, not an equal one.
    expect(result.sameArray).toBe(true);
  });

  test('the dashboard cohort is rebuilt when a dashboard status category map is edited in place without a refresh', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(installHeadlineFixture);
    const result = await page.evaluate(() => {
      const { rows, configurations } = headlineFixture;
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
    });

    // Under the statusCategory rule a snapshot row is delivered when its category reads done. The map is keyed by
    // name and differs from the inferred baseline only for Review (wait), so only Review rows take the map; Done
    // rows take Jira's column. Delivered: D-1, D-2, D-3 (column Done); D-5 and D-6 read To Do, D-4 reads wait, the
    // six cancelled items are not delivered. Lead and Cycle Time series follow: 3, 3, 3.
    expect(result.warmed).toEqual({ completed: 3, lead: 3, cycle: 3 });
    // Done now differs from the baseline (done), so every Done-status row takes the map and reads wait:
    // D-1, D-2 and D-3 are no longer delivered and nothing else is, so all three series are empty.
    expect(result.afterEdit).toEqual({ completed: 0, lead: 0, cycle: 0 });
    expect(result.afterEdit).not.toEqual(result.warmed);
    // The rebuilt memo is served: the very array, not an equal one.
    expect(result.sameArray).toBe(true);
  });
});
