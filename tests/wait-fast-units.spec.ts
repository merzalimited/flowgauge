import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import { fixtureWaitHours, percentileOf } from './_fast-fixture-oracle';
import { INDEX_HTML } from './_helpers';

// A team whose waits are under one day reads Wait Time and its export in hours.
// The Coach guide names no unit. Day-scale and all-zero waiting remain in days.
const WAIT_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast_wait.csv');
const DAY_WAIT_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_day_wait.csv');
const PINNED_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast_pinned.csv');

async function load(page: Page, csv: string) {
  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles(csv);
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 15_000 });
}

test.describe('Wait Time reads hours when its own 85th percentile is under a day', () => {
  const wait = fixtureWaitHours(WAIT_CSV, ['Ready for Review']);
  const hours = [...wait.values()];
  const median = percentileOf(hours, 50).toFixed(1);

  test('the Wait tile headline and its KPI-row export text read hours', async ({ page }) => {
    expect(percentileOf(hours, 85), 'fixture premise: the wait 85th percentile is under one day').toBeLessThan(24);
    expect(Math.min(...hours), 'fixture premise: every item waits').toBeGreaterThan(0);
    await load(page, WAIT_CSV);

    const tile = page.locator('#kpiRow .pred-wait');
    await expect(tile.locator('.kpi-unit')).toHaveText('hours');
    await expect(tile.locator('.kpi-value')).toHaveText(`${median}hours`);

    const text = await page.evaluate(() => kpiRowText(buildPredictabilityKpis(computeKpiContext()).find(k => k.id === 'wait')!).text);
    expect(text).toBe(`${median} hours`);
  });

  test('the Coach Wait Time guide names no unit', async ({ page }) => {
    await load(page, WAIT_CSV);

    await page.locator('.tab-strip button[data-tab="coach"]').click();
    await page.locator('.coach-view-btn[data-coach-view="guides"]').click();
    await page.locator('.coach-guide-nav[data-coach-guide-id="wait-time"]').click();
    const guide = page.locator('.coach-guide[data-coach-guide-id="wait-time"]');
    await expect(guide).toContainText('shows the waiting as time');
    await expect(guide).not.toContainText('waiting in days');
  });
});

test.describe('Wait Time keeps days exactly as before', () => {
  test('a day-scale board reads its Wait median in days', async ({ page }) => {
    const wait = fixtureWaitHours(DAY_WAIT_CSV, ['Ready for Review']);
    const days = [...wait.values()].map(h => h / 24);
    expect(percentileOf(days, 85), 'fixture premise: the wait 85th percentile is at least one day').toBeGreaterThanOrEqual(1);
    await load(page, DAY_WAIT_CSV);

    const tile = page.locator('#kpiRow .pred-wait');
    await expect(tile.locator('.kpi-unit')).toHaveText('days');
    // Oracle: the one-decimal days literals the tile shows in days mode.
    await expect(tile.locator('.kpi-value')).toHaveText(`${percentileOf(days, 50).toFixed(1)}days`);
  });

  test('a board that records no waiting reads 0.0 days, not hours', async ({ page }) => {
    // Mid-flow returns to To Do count as waiting too, so the premise checks both.
    const hours = [...fixtureWaitHours(PINNED_CSV, ['Ready for Review', 'To Do']).values()];
    expect(hours.length, 'fixture premise: delivered items').toBeGreaterThan(0);
    expect(hours.every(h => h === 0), 'fixture premise: every wait is zero').toBe(true);
    await load(page, PINNED_CSV);

    const tile = page.locator('#kpiRow .pred-wait');
    await expect(tile.locator('.kpi-unit')).toHaveText('days');
    await expect(tile.locator('.kpi-value')).toHaveText('0.0days');
  });
});
