import { test, expect } from '@playwright/test';
import path from 'path';
import { loadDashboard } from './_helpers';

// Abandoned work is counted, never timed: Kanban defines no duration for it. The signals
// (computeAbandonedSignals), the Abandoned tile's supporting detail and the Coach finding
// carry no age at abandonment, available or unavailable; count, rate, trend and
// composition are the only figures. The signals and the Coach finding are proven in
// scripts/lib/uploaded-metrics.test.mjs.
// A vanilla snapshot export with no `[CHART] Time in Status` column: 6 abandoned and 6
// delivered items across Bug, Improvement and Story (not Sub-task, which the default
// state.childSplitExclusion drops), so no single type dominates the abandoned
// set and composition does not lead the tile.
const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_no_tis_abandoned.csv');

test.describe('Abandoned work is counted, never timed', () => {
  test('the Abandoned tile, the Coach finding and the signals carry no age at abandonment', async ({ page }) => {
    await loadDashboard(page, FIXTURE);

    await page.locator('#kpiRow [data-tile-id="abandoned"] .info-btn').click();
    await page.locator('#tooltipPopover .tt-headline-link').click();
    const details = page.locator('#headlineDetailsBody');
    await expect(details).toContainText('Abandonment rate rose from 33.3% to 66.7% across the window.');
    await expect(details).not.toContainText('Age at abandonment');
    await expect(details).not.toContainText('committed time before cancellation');
    await expect(details).not.toContainText('calendar age');
  });

  test('an abandoned selection with no dominant type or label and no trend says so', async ({ page }) => {
    await loadDashboard(page, FIXTURE);

    // Drop the 6 delivered items from the dataset: 6 dated events stay (a trend needs 8)
    // and the 6 abandoned items stay, 2 per type (a 33% top share, below the 50% threshold).
    const premise = await page.evaluate(() => {
      state.rows = state.rows.filter((r: any) => !isCompleted(r));
      refresh();
      const sig = computeAbandonedSignals(state.filtered);
      return {
        count: sig.count,
        trend: sig.trend,
        primary: sig.primary,
        compositionShare: sig.composition ? sig.composition.share : null,
      };
    });
    expect(premise.count).toBe(6);
    expect(premise.trend).toBeNull();
    expect(premise.primary).toBe('none');
    expect(premise.compositionShare).toBeLessThan(50);

    await page.locator('#kpiRow [data-tile-id="abandoned"] .info-btn').click();
    await page.locator('#tooltipPopover .tt-headline-link').click();
    const details = page.locator('#headlineDetailsBody');
    await expect(details).toContainText(
      'No single Issue Type or Label dominates the 6 cancelled items, and there are too few dated items in this window to show a trend.',
    );
    await expect(details).toContainText('no pattern');
    await expect(details).not.toContainText('Abandonment rate');
  });
});
