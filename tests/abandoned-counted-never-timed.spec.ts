import { test, expect } from '@playwright/test';
import path from 'path';
import { loadDashboard } from './_helpers';

// Abandoned work is counted, never timed: Kanban defines no duration for it. The signals
// (computeAbandonedSignals), the Abandoned tile's supporting detail and the Coach finding
// carry no age at abandonment, available or unavailable; count, rate, trend and
// composition are the only figures.
// A vanilla snapshot export with no `[CHART] Time in Status` column: 6 abandoned and 6
// delivered items across Bug, Improvement and Story (not Sub-task, which the default
// state.childSplitExclusion drops), so no single type dominates the abandoned
// set and composition does not lead the tile.
const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_no_tis_abandoned.csv');

test.describe('Abandoned work is counted, never timed', () => {
  test('the Abandoned tile, the Coach finding and the signals carry no age at abandonment', async ({ page }) => {
    await loadDashboard(page, FIXTURE);

    const out = await page.evaluate(() => {
      const sig = computeAbandonedSignals(state.filtered);
      return {
        inputFormat: state.inputFormat,
        sig,
        hasAge: 'age' in sig,
        coach: coachSignalDetail('postCommitAbandon', sig),
        staleAge: coachSignalDetail('postCommitAbandon', {
          // @ts-expect-error — a stale signal carrying the removed age field, passed deliberately
          count: 3, rate: 100, primary: 'age', age: { avgDays: 6, n: 3, unavailableReason: null },
          trend: null, composition: null,
        }),
      };
    });

    expect(out.inputFormat).toBe('snapshot');
    expect(out.sig.count).toBe(6);
    expect(out.sig.rate).toBe(50);
    expect(out.hasAge).toBe(false);
    expect(out.sig.primary).toBe('trend');
    expect(out.sig.trend!.direction).toBe('up');
    expect(out.coach).toBe('6 started items were cancelled after commitment (50% of committed work). The trend is rising.');
    expect(out.staleAge, 'a stale age can never be narrated').toBe('3 started items were cancelled after commitment (100% of committed work).');

    await page.locator('#kpiRow [data-tile-id="abandoned"] .info-btn').click();
    await page.locator('#tooltipPopover .tt-headline-link').click();
    const details = page.locator('#headlineDetailsBody');
    await expect(details).toContainText('Abandonment rate rose from 33.3% to 66.7% across the window.');
    await expect(details).not.toContainText('Age at abandonment');
    await expect(details).not.toContainText('committed time before cancellation');
    await expect(details).not.toContainText('calendar age');

    // Last, because it replaces the loaded status categories and the input format. Every
    // row spans 10 calendar days from Created to cancellation. With a To Do status the
    // snapshot rows would give an available age of 6 and primary 'age'; three abandoned
    // items with no trend and no composition lead with nothing.
    const cohort = await page.evaluate(() => {
      state.statusCategoriesById = { '1': 'todo', '2': 'active' };
      const DAY = 86400000;
      const base = Date.UTC(2024, 0, 1);
      const mk = (i: number, extra: object) => {
        const created = base + i * DAY;
        const resolved = created + 10 * DAY;
        return {
          type: 'Story', labels: [],
          created, resolved, statusCategoryChanged: resolved, updated: resolved,
          resolution: "Won't Do", status: 'Cancelled', statusCategory: 'Done',
          ...extra,
        };
      };
      const signals = (rows: any[]) => {
        const sig = computeAbandonedSignals(rows);
        return { hasAge: 'age' in sig, primary: sig.primary };
      };
      const snapshot = signals([6, 4, 2].map((todoDays, i) => mk(i, {
        timeInStatus: { '1': todoDays * DAY, '2': (10 - todoDays) * DAY },
      })));
      state.inputFormat = 'transitions';
      state.statusCategoriesById = { 'In Progress': 'active' };
      const timeline = signals([4, 6, 8].map((cycleDays, i) => mk(i, {
        timeInStatus: {}, flow: { enteredActive: true, cycleDays },
      })));
      return { snapshot, timeline };
    });

    expect(cohort.snapshot).toEqual({ hasAge: false, primary: 'none' });
    expect(cohort.timeline).toEqual({ hasAge: false, primary: 'none' });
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
