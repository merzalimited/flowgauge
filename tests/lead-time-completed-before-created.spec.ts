import { test, expect, type Page } from '@playwright/test';
import { expandAdvisory, INDEX_HTML } from './_helpers';

// A delivered item whose completion date is earlier than its Created date has no Lead Time: it
// is counted and explained export-wide (the `completed-before-created` advisory), named on the
// Lead Time tile's limitation chip, blank in the metrics export and the period list, and the
// item detail says why.
//
// The fixture is the oracle by construction: eight items, seven delivered, exactly one of them
// (BETA-6, a Bug) completed five days before it was created, one (BETA-7) completed at the very
// instant it was created (a Lead Time of 0, not a fault), and one still in progress. So the
// advisory counts 1 of 7, and the Lead Time series holds the other 6.
//
// Mutation-proof: drop the registry entry -> the label and chip id are missing; drop the
// detail line -> the reason is missing; revert the Lead Time guard -> the series holds
// the reversed key, the export cell reads -5 and the badge "-120h lead".

const REVERSED = 'BETA-6';
const HEADER = 'Summary,Issue key,Issue id,Issue Type,Status,Project key,Project name,Priority,Resolution,Assignee,Reporter,Created,Updated,Resolved,Labels,Status Category,Status Category Changed';
// [key, type, status, status category, Created, Resolved]
const ITEMS: [string, string, string, string, string, string][] = [
  ['BETA-1', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-03 09:00'],
  ['BETA-2', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-05 09:00'],
  ['BETA-3', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-07 09:00'],
  ['BETA-4', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-09 09:00'],
  ['BETA-5', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-11 09:00'],
  [REVERSED, 'Bug', 'Done', 'Done', '2026-05-12 09:00', '2026-05-07 09:00'],
  ['BETA-7', 'Story', 'Done', 'Done', '2026-05-09 09:00', '2026-05-09 09:00'],
  ['BETA-8', 'Story', 'In Progress', 'In Progress', '2026-05-10 09:00', ''],
];
const CSV = [
  HEADER,
  ...ITEMS.map(([key, type, status, category, created, resolved], i) =>
    `Item ${i + 1},${key},3000${i + 1},${type},${status},BETA,Beta Project,Medium,${resolved ? 'Done' : ''},Person 1,Person 1,${created},${resolved || created},${resolved},,${category},${resolved || created}`),
].join('\n');

async function loadCsv(page: Page): Promise<void> {
  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles({ name: 'completed-before-created.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });
  await expect.poll(() => page.evaluate(() => state.rows.length)).toBe(8);
  await expect(page.locator('#dashboardContent')).toBeVisible();
}

test.describe('an item completed before its Created date', () => {
  test('an item completed before its Created date is counted, explained and left out of Lead Time', async ({ page }) => {
    await loadCsv(page);

    // Typed out here, never read from the page: the spec is the independent oracle for the wording.
    const LABEL = '1 delivered item was completed before it was created';
    const labels = await page.evaluate(() => getActiveAdvisories().map(a => a.label));
    expect(labels).toContain(LABEL);

    await expandAdvisory(page, 'completed-before-created');
    const banner = page.locator('#pageCompletedBeforeCreatedBanner');
    await expect(banner).toContainText('Some items were completed before they were created');
    await expect(banner).toContainText('1 delivered item out of 7 in this export has a completion date earlier than its Created date, so no Lead Time can be worked out for it.');
    await expect(banner).toContainText('It is left out of the Lead Time figures, including the Lead Time tiles and the Lead Time card, and its Lead Time is blank in the metrics export.');
    await expect(banner).toContainText('Check those dates in the source, then reload the data.');

    // The Lead Time tile names the advisory on its limitation chip.
    const chip = page.locator('#kpiRow button.limit-chip[data-limit-surface="kpi:lead"]');
    await expect(chip).toHaveAttribute('data-limit-ids', /(^| )completed-before-created( |$)/);

    // Seven delivered items, one of them reversed: six Lead Times, none of them the reversed key.
    const lead = await page.evaluate(() => getLeadTimeSeries(state.filtered).series.map(s => s.row.key));
    expect(lead).toHaveLength(6);
    expect(lead).not.toContain(REVERSED);

    // The metrics export leaves the reversed item's Lead Time cell blank.
    const csv = await page.evaluate(() => buildMetricsCsv());
    const cells = await page.evaluate(csv => {
      const rows = (window as any).Papa.parse(csv, { header: true }).data;
      return Object.fromEntries(rows.map((r: any) => [r.Key, r['Lead Time (days)']]));
    }, csv);
    expect(cells[REVERSED]).toBe('');
  });

  test('the period list and item detail show no Lead Time and say why', async ({ page }) => {
    await loadCsv(page);
    const panel = page.locator('#detailPanel');

    await page.evaluate(key => {
      const row = state.rows.find((r: any) => r.key === key)!;
      openPeriodListPanel('throughput', bucketDate(getCompletionDate(row)!, state.throughputPeriod).getTime());
    }, REVERSED);
    const item = panel.locator(`.blocked-item[data-key="${REVERSED}"]`);
    await expect(item).toBeVisible();
    await expect(item.locator('.blocked-item-age')).toHaveText('');

    await item.click();
    await expect(panel.locator('.detail-age-value')).toHaveText(/^—/);
    await expect(panel.locator('.detail-age-context')).toContainText('Lead Time not computable: the completion date is earlier than the Created date. Check those dates in the source, then reload the data.');
  });
});
