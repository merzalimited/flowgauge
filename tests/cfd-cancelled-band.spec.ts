import { test, expect } from '@playwright/test';
import path from 'path';
import { buildAllCharts, figure, loadDashboard } from './_helpers';

// Jira places Cancelled under Done, but abandoned work must not read as delivery.
// Cancelled-shaped names take the abandoned category before Jira's category.
// The demo fixture has Cancelled rows with Status Category = "Done", so it catches
// a name check moved behind the category-column short-circuit.
const DEMO_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_demo_showcase.csv');

test.describe('CFD Cancelled band — cancelled defaults to abandoned, not done', () => {
  test('Cancelled seeds as abandoned despite Status Category = Done; CFD band uses abandoned colour below Done; delivered unchanged', async ({ page }) => {
    await loadDashboard(page, DEMO_CSV);
    await buildAllCharts(page);

    const r = await page.evaluate(() => {
      state.dateRange = { from: null, to: null };
      renderCFDChart();
      const datasets = state.charts.cfd!.data.datasets as Array<MountDataset & { label: string; backgroundColor: string }>;
      const labels = datasets.map(d => d.label);
      const cancelled = datasets.find(d => d.label === 'Cancelled');
      const done = datasets.find(d => d.label === 'Done');
      return {
        seededCategory: state.statusCategoriesById['Cancelled'],
        labels,
        cancelledFill: cancelled ? cancelled.backgroundColor : null,
        doneFill: done ? done.backgroundColor : null,
        // Datasets are emitted bottom-first: a lower index = drawn lower in the
        // stack. Abandoned sorts after Done in canon order → below the floor.
        cancelledBelowDone: cancelled && done
          ? labels.indexOf('Cancelled') < labels.indexOf('Done')
          : null,
        // Throughput invariance: no cancelled-named row may count as delivered
        // (they were already excluded via isCancelled before this change).
        deliveredCancelledRows: state.rows.filter(
          (row: any) => /cancel/i.test(row.status || '') && isCompleted(row)
        ).length,
      };
    });

    // The seed beats the fixture's populated "Done" Status Category column.
    expect(r.seededCategory).toBe('abandoned');

    // Abandoned slate differs from Done cyan and sits below the Done floor.
    expect(r.labels).toContain('Cancelled');
    expect(r.cancelledFill).toMatch(figure('138, 148, 165'));
    expect(r.cancelledFill).not.toContain('55, 183, 200');
    expect(r.doneFill).toMatch(figure('55, 183, 200'));
    expect(r.cancelledBelowDone).toBe(true);

    expect(r.deliveredCancelledRows).toBe(0);
  });

});
