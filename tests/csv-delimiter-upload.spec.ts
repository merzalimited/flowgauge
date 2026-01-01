import { test, expect } from '@playwright/test';
import { figure, INDEX_HTML } from './_helpers';

test('semicolon multiline Jira upload preserves issue keys and fields', async ({ page }) => {
  const description = Array.from({ length: 3 }, (_, i) =>
    Array.from({ length: 16 }, (_, j) => `word-${i}-${j}`).join(', '),
  ).join('\n');
  const csv = [
    'Summary;Issue key;Issue id;Issue Type;Status;Created;Updated;Resolved;Description',
    `Test 1;FG-1;1;Task;Done;2026-10-01;2026-10-03;2026-10-03;"${description}"`,
    `Test 2;FG-2;2;Task;Done;2026-10-01;2026-10-03;2026-10-03;"${description}"`,
  ].join('\r\n');

  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles({
    name: 'jira-semicolon-multiline.csv', mimeType: 'text/csv', buffer: Buffer.from(csv),
  });
  await expect(page.locator('#dashboardContent')).toBeVisible();
  await expect(page.locator('#fileStatus')).toContainText(figure('2 rows'));

  const data = await page.evaluate(() => ({
    rows: state.rows.map(({ key, summary, type, status }: any) => ({ key, summary, type, status })),
    rawRows: state.rawRows,
  }));
  expect(data.rows.map((row: any) => row.key)).toEqual(['FG-1', 'FG-2']);
  expect(data.rows).toEqual([
    { key: 'FG-1', summary: 'Test 1', type: 'Task', status: 'Done' },
    { key: 'FG-2', summary: 'Test 2', type: 'Task', status: 'Done' },
  ]);
  expect(data.rawRows).toEqual([
    { Summary: 'Test 1', 'Issue key': 'FG-1', 'Issue id': '1', 'Issue Type': 'Task', Status: 'Done', Created: '2026-10-01', Updated: '2026-10-03', Resolved: '2026-10-03', Description: description },
    { Summary: 'Test 2', 'Issue key': 'FG-2', 'Issue id': '2', 'Issue Type': 'Task', Status: 'Done', Created: '2026-10-01', Updated: '2026-10-03', Resolved: '2026-10-03', Description: description },
  ]);
});
