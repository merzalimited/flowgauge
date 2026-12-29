import { test, expect, type Locator, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { figure, goLight, INDEX_HTML, settled, uploadCsv } from './_helpers';

const NOW = '2026-01-21T00:00:00Z';
const REPOSITORY_READ: unknown = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures/github-repository-current.json'), 'utf8')).metricRead;
const at = (day: number) => `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`;
type Move = [from: string, to: string, date: string];
type Issue = {
  key: string; parent?: string; type?: string; summary?: string; status?: string;
  resolution?: string; resolved?: string; created?: string; updated?: string; moves?: Move[];
};

const moves = (start: number, finish?: number): Move[] => [
  ['To Do', 'In Progress', at(start)],
  ...(finish ? [['In Progress', 'Done', at(finish)] as Move] : []),
];
const parent = (key: string, finished = false): Issue => ({
  key, type: 'Epic', status: finished ? 'Done' : 'In Progress',
  resolution: finished ? 'Done' : '', resolved: finished ? at(20) : '',
});
const child = (key: string, parentKey: string, start: number, finish?: number): Issue => ({
  key, parent: parentKey, status: finish ? 'Done' : 'In Progress',
  resolution: finish ? 'Done' : '', resolved: finish ? at(finish) : '', moves: moves(start, finish),
});

// Synthetic source records: expectations below are the plan's hand-worked calendar spans.
const complete: Issue[] = [
  parent('P-1', true), child('C-1', 'P-1', 3, 9), child('C-2', 'P-1', 4, 13),
  parent('P-2', true), child('C-3', 'P-2', 5, 11),
  parent('P-3'), child('C-4', 'P-3', 6),
  { key: 'C-5', parent: 'P-3', status: 'To Do' },
];

function csv(issues: Issue[], snapshot: boolean) {
  const headers = ['Key', 'Summary', 'Issue Type', 'Status', 'Resolution', 'Status Category',
    'Created', 'Resolved', 'Updated', 'Parent key',
    ...(!snapshot ? ['Status Transition.from', 'Status Transition.to', 'Status Transition.date'] : [])];
  const records = issues.flatMap(issue => (snapshot ? [null] : issue.moves?.length ? issue.moves : [null]).map(move => [
    issue.key, issue.summary ?? issue.key, issue.type ?? 'Story', issue.status ?? 'In Progress',
    issue.resolution ?? '', issue.status === 'Done' ? 'Done' : issue.status === 'To Do' ? 'To Do' : 'In Progress',
    issue.created ?? (issue.type === 'Epic' ? '2025-12-01T00:00:00Z' : at(1)),
    issue.resolved ?? '', issue.updated ?? at(20), issue.parent ?? '',
    ...(!snapshot ? move ?? ['', '', ''] : []),
  ]));
  return [headers, ...records].map(row => row.map(value => `"${String(value).replace(/"/g, '""')}"`).join(',')).join('\n');
}

async function upload(page: Page, issues: Issue[], snapshot = false, prepare?: (page: Page) => Promise<void>) {
  await page.goto(INDEX_HTML);
  await page.clock.setFixedTime(new Date(NOW));
  if (prepare) await prepare(page);
  await page.locator('#fileInput').setInputFiles({
    name: 'synthetic-parent-items.csv', mimeType: 'text/csv', buffer: Buffer.from(csv(issues, snapshot)),
  });
  await expect(page.locator('#dashboardContent')).toBeVisible();
  expect(await page.evaluate(() => state.inputFormat)).toBe(snapshot ? 'snapshot' : 'transitions');
  expect(await page.evaluate(() => state.rows.map(row => row.key).sort()))
    .toEqual([...new Set(issues.map(issue => issue.key))].sort());
  await page.locator('[data-tab="risk"]').click();
  await page.locator('[data-tab="now"]').click();
}

async function commitments(page: Page, expected: [string, string, string | null][]) {
  expect(await page.evaluate(keys => keys.map(key => {
    const row = state.rows.find(row => row.key === key)!;
    return [row.key, row.parentKey, row.flow?.commitmentTs == null ? null : new Date(row.flow.commitmentTs).toISOString()];
  }), expected.map(([key]) => key))).toEqual(expected);
}

// A regular-expression source that matches the figure whole, for patterns that mix a figure with other words.
const fig = (n: number | string) => figure(String(n)).source;
const body = (page: Page) => page.locator('#parentItemsBody');
const SCOPE_SENTENCE = 'Uses every loaded item, whatever the filters and date window.';
const PARENT_TIP = "Loaded children are direct linked delivery-level items; this dataset cannot establish whether all source children are included. Parent clocks include calendar days and waits. Forecasts use each parent's own children's past pace, assuming unchanged scope and conditions. They predict loaded-child completion, not parent closure or a portfolio commitment.";
const parentRow = (page: Page, key: string) => body(page).getByRole('row').filter({
  has: page.getByRole('button', { name: new RegExp(`^Inspect (?:.*\\s)?${key}(?:\\s|$)`) }),
});
const epicDialog = (page: Page) => page.getByRole('dialog', { name: /epic inspector/i });
async function inspectParent(page: Page, key: string) {
  const dialog = epicDialog(page);
  const name = `Epic Inspector, ${key}`;
  if (!(await dialog.isVisible()) || await dialog.getAttribute('aria-label') !== name) {
    if (await dialog.isVisible()) await page.keyboard.press('Escape');
    await parentRow(page, key).getByRole('button', { name: /^Inspect / }).click();
  }
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleName(name);
  return dialog;
}

async function progressCard(page: Page, key: string) {
  return (await inspectParent(page, key)).getByRole('region', { name: 'Progress', exact: true });
}

async function progress(page: Page, key: string, done: number, active: number, todo: number) {
  const card = await progressCard(page, key);
  await expect(card).toContainText(new RegExp(`\\b${fig(done)} done\\b`, 'i'), { useInnerText: true });
  await expect(card).toContainText(new RegExp(`\\b${fig(active)} in progress\\b`, 'i'), { useInnerText: true });
  await expect(card).toContainText(new RegExp(`\\b${fig(todo)} not started\\b`, 'i'), { useInnerText: true });
}

async function view(page: Page) {
  await expect(page.getByRole('heading', { name: 'Epics', exact: true })).toBeVisible();
  await expect(body(page).locator('.card-subtitle')).toHaveText(SCOPE_SENTENCE);
  await expect(page.locator('#parentItemsCard .info-btn[aria-label="About Epics"]')).toHaveAttribute('data-tip', PARENT_TIP);
}

test('parent items show loaded child progress and independent parent clocks', async ({ page }) => {
  await upload(page, complete);
  await commitments(page, [
    ['C-1', 'P-1', '2026-01-03T00:00:00.000Z'], ['C-2', 'P-1', '2026-01-04T00:00:00.000Z'],
    ['C-3', 'P-2', '2026-01-05T00:00:00.000Z'], ['C-4', 'P-3', '2026-01-06T00:00:00.000Z'],
    ['C-5', 'P-3', null],
  ]);
  expect(await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'C-5')!;
    return { transitions: row.transitions, committed: row.flow?.committed };
  })).toEqual({ transitions: [], committed: false });
  expect(await page.evaluate(() => state.filtered.map(row => row.key).sort()))
    .toEqual(['C-1', 'C-2', 'C-3', 'C-4', 'C-5']);
  const deliveries = await page.evaluate(() => state.filtered.filter(row =>
    effectiveStatusCategory(row) === 'done' && getCompletionDate(row)).map(row => row.key).sort());
  expect(deliveries).toEqual(['C-1', 'C-2', 'C-3']);
  await view(page);
  await progress(page, 'P-1', 2, 0, 0);
  await expect(await progressCard(page, 'P-1')).toContainText(/Parent lead time\s*:?\s*10 (?:calendar )?days/i);
  await expect(await progressCard(page, 'P-2')).toContainText(/Parent lead time\s*:?\s*6 (?:calendar )?days/i);
  await progress(page, 'P-3', 0, 1, 1);
  await expect(await progressCard(page, 'P-3')).toContainText(/age\s*:?\s*15 (?:calendar )?days/i);
  await expect(await progressCard(page, 'P-3')).toContainText(new RegExp(`${fig(6)}\\s*[–-]\\s*10 (?:calendar )?days`));
  await expect(await progressCard(page, 'P-3')).toContainText(new RegExp(`n\\s*=\\s*${fig(2)}|${fig(2)} finished loaded parents`, 'i'));
  expect(await page.evaluate(() => state.filtered.map(row => row.key).sort()))
    .toEqual(['C-1', 'C-2', 'C-3', 'C-4', 'C-5']);

  const parked = complete.map(issue => issue.key === 'C-4' ? {
    ...issue, status: 'To Do', moves: [...issue.moves!, ['In Progress', 'To Do', at(12)] as Move],
  } : issue);
  await upload(page, parked);
  await commitments(page, [['C-4', 'P-3', '2026-01-06T00:00:00.000Z']]);
  await progress(page, 'P-3', 0, 1, 1);
  await expect(await progressCard(page, 'P-3')).toContainText(/age\s*:?\s*15 (?:calendar )?days/i);
});

test('parent items keep elapsed context without comparison when all loaded children finish', async ({ page }) => {
  const issues = [parent('P-2', true), child('C-3', 'P-2', 5, 11), parent('P-4'), child('C-6', 'P-4', 3, 10),
    parent('P-C', true), { ...child('C-C', 'P-C', 3), status: 'Cancelled', resolution: "Won't Do",
      resolved: at(8), moves: [['To Do', 'In Progress', at(3)], ['In Progress', 'Cancelled', at(8)]] as Move[] }];
  await upload(page, issues);
  await commitments(page, [['C-6', 'P-4', '2026-01-03T00:00:00.000Z'], ['C-C', 'P-C', '2026-01-03T00:00:00.000Z']]);
  await view(page);
  await expect(await progressCard(page, 'P-4')).toContainText('Parent still open; all loaded children finished.');
  await expect(await progressCard(page, 'P-4')).toContainText(/check parent status.*children.*missing/i);
  await expect(await progressCard(page, 'P-4')).toContainText(/Days since first loaded child started\s*:?\s*18 (?:calendar )?days/i);
  await expect(await progressCard(page, 'P-4')).not.toContainText(/Parent lead time|Parent age|finished loaded parents|observed range/i);
  await expect(await progressCard(page, 'P-C')).toContainText(new RegExp(`${fig(1)} cancelled`, 'i'));
  await expect(await progressCard(page, 'P-C')).toContainText(/unavailable.*cancel|cancel.*unavailable/i);
  await expect(await progressCard(page, 'P-C')).not.toContainText(/Parent lead time\s*:?\s*\d/);

  const reopened = issues.map(issue => issue.key === 'C-6' ? {
    ...issue, status: 'In Progress', moves: [...issue.moves!, ['Done', 'In Progress', at(15)] as Move],
  } : issue);
  await upload(page, reopened);
  await page.locator('#filtersToggle').click();
  await page.locator('#completionRule').selectOption('resolutionDone');
  await page.locator('#filtersClose').click();
  expect(await page.evaluate(() => state.completionRule)).toBe('resolutionDone');
  expect(await page.evaluate(() => isCompleted(state.rows.find(row => row.key === 'C-6')!))).toBeTruthy();
  expect(await page.evaluate(() => effectiveStatusCategory(state.rows.find(row => row.key === 'C-6')!))).toBe('active');
  await commitments(page, [['C-6', 'P-4', '2026-01-03T00:00:00.000Z']]);
  expect(await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'C-6')!;
    return { status: row.status, resolution: row.resolution, completion: getCompletionDate(row)?.toISOString(),
      latest: new Date(Math.max(...row.transitions!.map(move => move.at))).toISOString() };
  })).toEqual({ status: 'In Progress', resolution: 'Done', completion: '2026-01-10T00:00:00.000Z', latest: '2026-01-15T00:00:00.000Z' });
  await progress(page, 'P-4', 0, 1, 0);
  await expect(await progressCard(page, 'P-4')).toContainText(/age\s*:?\s*18 (?:calendar )?days/i);
  await expect(await progressCard(page, 'P-4')).toContainText(/Observed range:\s*\b6\s*[–-]\s*6 (?:calendar )?days/i);
  await expect(await progressCard(page, 'P-4')).toContainText(new RegExp(`n\\s*=\\s*${fig(1)}|${fig(1)} finished loaded parent`, 'i'));
  await expect(await progressCard(page, 'P-4')).toContainText(/Latest observed child status change/i);
  await expect(await progressCard(page, 'P-4')).toContainText(new RegExp(`${fig('15 Jan 2026')}|Jan 15,? ${fig(2026)}|${fig('2026-01-15')}`));
  await expect(await progressCard(page, 'P-4')).toContainText(new RegExp(`${fig('1 of 1')}|${fig('1/1')}`));
  await expect(await progressCard(page, 'P-4')).not.toContainText(/all loaded children finished|no work since/i);
});

test('parent items explain absent links and unavailable histories', async ({ page }) => {
  await upload(page, [{ key: 'SOLO', status: 'Done', resolution: 'Done', resolved: at(10) }], true);
  expect(await page.evaluate(() => state.rows[0].parentKey)).toBeNull();
  await view(page);
  await expect(body(page)).toContainText(/No parent links in this dataset/i);
  await expect(body(page)).toContainText(/Parent key.*Epic Link.*sub-issues.*reload/i);
  await expect(body(page).getByRole('table')).toHaveCount(0);

  await upload(page, [parent('P-S', true), child('C-S', 'P-S', 3, 10)], true);
  await commitments(page, [['C-S', 'P-S', null]]);
  await progress(page, 'P-S', 1, 0, 0);
  await expect(await progressCard(page, 'P-S')).toContainText(/unavailable/i);
  await expect(await progressCard(page, 'P-S')).toContainText(/status.*history/i);
  await expect(await progressCard(page, 'P-S')).not.toContainText(/Parent lead time\s*:?\s*\d|\bNaN\b/);

  await upload(page, [child('C-M', 'MISSING', 3, 10)]);
  await commitments(page, [['C-M', 'MISSING', '2026-01-03T00:00:00.000Z']]);
  await progress(page, 'MISSING', 1, 0, 0);
  await expect(await progressCard(page, 'MISSING')).toContainText(/parent status unavailable|parent.*not loaded/i);
  await expect(await progressCard(page, 'MISSING')).toContainText(/include|load|export/i);
  await expect(await progressCard(page, 'MISSING')).not.toContainText(/Parent lead time\s*:?\s*\d|Parent age\s*:?\s*\d/);

  await upload(page, [parent('P-B', true),
    { ...child('C-B', 'P-B', 12), status: 'Done', resolution: 'Done', resolved: at(9) },
    parent('P-I', true), { ...child('C-I', 'P-I', 3, 10), moves: [
      ['To Do', 'In Progress', at(3)], ['In Progress', 'Done', 'not-a-date'],
    ] }, parent('P-U'), { key: 'C-U', parent: 'P-U' },
  ]);
  expect(await page.evaluate(() => ['C-B', 'C-I', 'C-U'].map(key => {
    const row = state.rows.find(row => row.key === key)!;
    return [key, row.invalidTransitionRows, row.transitions!.map(move => new Date(move.at).toISOString())];
  }))).toEqual([
    ['C-B', 0, ['2026-01-12T00:00:00.000Z']], ['C-I', 1, ['2026-01-03T00:00:00.000Z']], ['C-U', 0, []],
  ]);
  for (const key of ['P-B', 'P-I', 'P-U']) {
    await expect(await progressCard(page, key)).toContainText(/unavailable/i);
    await expect(await progressCard(page, key)).toContainText(/history|timestamp|start/i);
    await expect(await progressCard(page, key)).not.toContainText(/\bNaN\b|-\d+ days|Parent lead time\s*:?\s*\d|Parent age\s*:?\s*\d/);
  }
  const malformed = await inspectParent(page, 'P-U');
  await expect(malformed.getByRole('listitem').filter({ hasText: 'C-U' })).toContainText('Age unavailable');
  await expect(await progressCard(page, 'P-U')).toContainText(new RegExp(`unknown|no usable history|${fig('0 of 1')}|${fig('0/1')}`, 'i'));

  await page.clock.setFixedTime(new Date('2026-09-01T00:00:00Z'));
  const repository = await page.evaluate(read => {
    const mapped = GITHUB_REPOSITORY_SOURCE.map(read as GithubRepositoryRead);
    const result = commitDataset({ ...mapped.dataset!, fresh: true });
    renderDashboard(); refresh();
    return { ok: result.ok, repositoryMode: state.githubRepository !== null,
      parentKeys: state.rows.map(row => row.parentKey) };
  }, REPOSITORY_READ);
  expect(repository.ok).toBe(true);
  expect(repository.repositoryMode).toBe(true);
  expect(repository.parentKeys.length).toBeGreaterThan(0);
  expect(repository.parentKeys.every(key => key === null)).toBe(true);
  await expect.soft(body(page).locator('.card-empty')).toHaveText('Parent links are unavailable in this repository read.');
  await expect.soft(body(page)).not.toContainText(/Include Parent key|Epic Link|link issues as sub-issues/i);

  await upload(page, [{ ...parent('P-R', true), resolution: '' }, child('C-R', 'P-R', 3, 10)]);
  await page.locator('#filtersToggle').click();
  await page.locator('#completionRule').selectOption('resolutionDone');
  await page.locator('#filtersClose').click();
  expect(await page.evaluate(() => state.completionRule)).toBe('resolutionDone');
  expect(await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'P-R')!;
    return { key: row.key, category: effectiveStatusCategory(row), completed: Boolean(isCompleted(row)) };
  })).toEqual({ key: 'P-R', category: 'done', completed: false });
  const loadedParent = await progressCard(page, 'P-R');
  await expect.soft(loadedParent).toContainText(/completion settings/i);
  await expect.soft(loadedParent).not.toContainText(/include.*parent.*export/i, { useInnerText: true });

  await upload(page, [parent('P-T'), { key: 'C-T', parent: 'P-T', status: 'To Do' }]);
  expect(await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'C-T')!;
    return { transitions: row.transitions, committed: row.flow?.committed, category: effectiveStatusCategory(row) };
  })).toEqual({ transitions: [], committed: false, category: 'todo' });
  const untouchedParent = await progressCard(page, 'P-T');
  await expect(untouchedParent).toContainText('Not started');
  await expect.soft(untouchedParent).toContainText(/none recorded/i);
  await expect.soft(untouchedParent).not.toContainText(/no usable history|Include status history/i);
});

test('parent items with no links lead with what is missing, then the scope sentence', async ({ page }) => {
  await upload(page, [{ key: 'S-1', status: 'In Progress', moves: moves(3) }]);
  const paragraphs = body(page).locator(':scope > p');
  await expect(paragraphs).toHaveCount(2);
  await expect(paragraphs.nth(0)).toHaveClass(/card-empty/);
  await expect(paragraphs.nth(0)).toContainText('No parent links in this dataset.');
  await expect(paragraphs.nth(1)).toHaveClass(/card-subtitle/);
  await expect(paragraphs.nth(1)).toHaveText(SCOPE_SENTENCE);
});

test('parent items preserve loaded scope and source names through filtering', async ({ page }) => {
  const hostile = '<img src=x onerror="window.parentNameExecuted=true">';
  await upload(page, [...complete, { ...parent('__proto__', true), summary: hostile }, { ...child('C-P', '__proto__', 5, 11), summary: hostile },
    { ...child('SPLIT', 'P-1', 2, 15), type: 'Sub-task' },
    { ...parent('NESTED', true), parent: 'P-1' },
  ]);
  await commitments(page, [['C-1', 'P-1', '2026-01-03T00:00:00.000Z'], ['C-P', '__proto__', '2026-01-05T00:00:00.000Z']]);
  expect(await page.evaluate(() => state.filtered.map(row => row.key).sort()))
    .toEqual(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-P']);
  await view(page);
  await progress(page, 'P-1', 2, 0, 0);
  await expect(parentRow(page, '__proto__').getByRole('rowheader')).toContainText(hostile);
  await expect(body(page).locator('img')).toHaveCount(0);
  const inspector = await inspectParent(page, '__proto__');
  await expect(inspector.locator('.detail-panel-summary')).toHaveText(hostile);
  await expect(inspector.getByRole('listitem').filter({ hasText: 'C-P' })).toContainText(hostile);
  await expect(inspector.locator('img')).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => ({ executed: (window as unknown as { parentNameExecuted?: boolean }).parentNameExecuted,
    polluted: Object.prototype.hasOwnProperty.call(Object.prototype, 'C-P') })))
    .toEqual({ executed: undefined, polluted: false });
  const before = await body(page).getByRole('table').innerText();
  await page.locator('#filtersToggle').click();
  await page.locator('#excludeContainersToggle').uncheck();
  await page.locator('[data-col="type"]').getByLabel('Story', { exact: true }).uncheck();
  await page.locator('#dateFrom').fill('2026-01-12');
  await page.locator('#dateFrom').press('Tab');
  await page.locator('#filtersClose').click();
  expect(await page.evaluate(() => state.filtered.map(row => row.key).sort()))
    .toEqual(['NESTED', 'P-1', 'P-2', '__proto__']);
  await expect(body(page).getByRole('table')).toHaveText(before, { useInnerText: true });
  await progress(page, 'P-3', 0, 1, 1);
  await expect(await progressCard(page, 'P-3')).toContainText(/age\s*:?\s*15 (?:calendar )?days/i);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  const region = body(page).getByRole('region');
  await expect(region).toHaveAttribute('tabindex', '0');
  await expect(region).toHaveAccessibleName('Epics table');
  await region.focus();
  await expect(region).toBeFocused();
  const left = await region.evaluate(node => node.scrollLeft);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => region.evaluate(node => node.scrollLeft)).toBeGreaterThan(left);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});


async function forecastCard(page: Page, key: string) {
  return (await inspectParent(page, key)).getByRole('region', { name: 'Finish forecast', exact: true });
}
const chanceLine = (card: Locator, chance: number) => card.getByRole('button', {
  name: new RegExp(`^${chance}% chance`),
});
const forecastDate = (day: number) => `(?:${day} Jan 2026|Jan ${day},? 2026|2026-01-${day})(?![\\d]|[.,]\\d)`;

function forecastIssues(key: string, perDay = 1, remaining = 5): Issue[] {
  return [parent(key),
    ...Array.from({ length: 14 * perDay }, (_, i) => child(`${key}-D${i}`, key, 2, 6 + Math.floor(i / perDay))),
    ...Array.from({ length: remaining }, (_, i) => i < 2
      ? child(`${key}-R${i}`, key, 3)
      : { key: `${key}-R${i}`, parent: key, status: 'To Do' }),
  ];
}

async function chanceDates(page: Page, key: string, day: number) {
  const cell = await forecastCard(page, key);
  await expect(cell).toBeVisible();
  for (const chance of [50, 70, 85, 95]) {
    const percentile = chanceLine(cell, chance);
    await expect(percentile.getByText(new RegExp(forecastDate(day)))).toBeVisible();
    await expect(percentile.getByText('On or before', { exact: true })).toBeVisible();
  }
}

async function withheldForecast(page: Page, key: string, reason: RegExp, action: RegExp) {
  const cell = await forecastCard(page, key);
  await expect(cell).toBeVisible();
  await expect(cell).toContainText(reason);
  await expect(cell).toContainText(action);
  await expect(cell.getByText('On or before', { exact: true })).toHaveCount(0);
  await expect(cell).not.toContainText(/NaN|Invalid Date/);
}

test('parent forecasts use their own loaded child delivery history', async ({ page }) => {
  const issues = [...forecastIssues('P-A'), ...forecastIssues('P-B', 2),
    ...forecastIssues('P-OTHER', 3, 0).map(issue => issue.key === 'P-OTHER' ? parent('P-OTHER', true) : issue),
    { ...parent('P-NESTED', true), parent: 'P-A' },
    ...Array.from({ length: 14 }, (_, i) => ({ ...child(`SPLIT-${i}`, 'P-A', 2, 6 + i), type: 'Sub-task' })),
  ];
  for (const snapshot of [false, true]) {
    await upload(page, issues, snapshot);
    await chanceDates(page, 'P-A', 25);
    await chanceDates(page, 'P-B', 23);
    for (const [key, delivered] of [['P-A', 14], ['P-B', 28]] as const) {
      const cell = await forecastCard(page, key);
      await expect(cell).toContainText(new RegExp(`${fig(5)} (?:loaded children )?remaining|remaining[^\\d]*${fig(5)}`, 'i'));
      await expect(cell).toContainText(new RegExp(`${fig(delivered)} (?:retained )?(?:completed|delivered)|(?:completed|delivered)[^\\d]*${fig(delivered)}`, 'i'));
      await expect(cell).toContainText(new RegExp(`${fig(14)} (?:complete|whole) days|(?:complete|whole) days[^\\d]*${fig(14)}`, 'i'));
      await expect(cell).toContainText(/thin|limited.*history|small.*sample/i);
    }
    const tip = page.locator('#parentItemsCard .info-btn[aria-label="About Epics"]');
    await expect(tip).toHaveAttribute('data-tip', /own.*(?:child|children).*past|(?:child|children).*own.*pace/i);
    await expect(tip).toHaveAttribute('data-tip', /unchanged|same.*(?:scope|conditions)/i);
    await expect(tip).toHaveAttribute('data-tip', /loaded.child.*completion|complet.*loaded.child/i);
    await expect(tip).toHaveAttribute('data-tip', /parent closure|parent.*close/i);
    await expect(tip).toHaveAttribute('data-tip', /portfolio|commitment/i);
    await view(page);
    if (snapshot) await expect(await progressCard(page, 'P-A')).toContainText(/unavailable/i);
  }
});

test('parent forecasts withhold dates for insufficient or invalid evidence', async ({ page }) => {
  const eligible = forecastIssues('P-E');
  const remaining = eligible.filter(issue => !issue.key.includes('-D'));
  await upload(page, remaining);
  await withheldForecast(page, 'P-E', /history|deliveries/i, /include|load|more/i);

  await upload(page, [...remaining, ...[6, 9, 12, 15, 19].map((day, i) => child(`THIN-${i}`, 'P-E', 2, day))]);
  await withheldForecast(page, 'P-E', /history|deliveries|sample/i, /include|load|more/i);

  await upload(page, [...remaining, ...Array.from({ length: 14 }, (_, i) => child(`SHORT-${i}`, 'P-E', 2, 19))]);
  await withheldForecast(page, 'P-E', /days|history|sample/i, /include|load|more/i);

  await upload(page, forecastIssues('P-E', 1, 1));
  await withheldForecast(page, 'P-E', new RegExp(`one|${fig(1)}.*remaining`, 'i'), /item.*age|age.*item/i);
  await upload(page, forecastIssues('P-E', 1, 0));
  await withheldForecast(page, 'P-E', new RegExp(`no|zero|${fig(0)}|all.*finish`, 'i'), /parent.*status|missing|complet.*source/i);
  await upload(page, eligible.filter(issue => issue.key !== 'P-E'));
  await withheldForecast(page, 'P-E', /parent.*(?:missing|unknown|not loaded|unavailable)/i, /include|load|export/i);
  await upload(page, eligible.map(issue => issue.key === 'P-E' ? parent('P-E', true) : issue));
  await withheldForecast(page, 'P-E', /closed|done|not open/i, /check|review/i);
  await upload(page, eligible.map(issue => issue.key === 'P-E'
    ? { ...issue, status: 'Cancelled', resolution: "Won't Do" } : issue));
  await withheldForecast(page, 'P-E', /cancel/i, /check|review/i);
  await upload(page, eligible.map(issue => issue.key === 'P-E-R0'
    ? { ...issue, status: 'Cancelled', resolution: "Won't Do" } : issue));
  await withheldForecast(page, 'P-E', /cancel/i, /check|review/i);

  await upload(page, eligible);
  await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'P-E-R0')!;
    row.status = 'Done'; row.statusCategory = 'Done'; row.resolution = '';
    state.completionRule = 'resolutionDone';
    refresh();
  });
  await withheldForecast(page, 'P-E', /unknown|contradict|status|completion/i, /check|review/i);

  await upload(page, eligible);
  const originalParentStatus = await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'P-E')!;
    const original = { status: row.status, statusCategory: row.statusCategory };
    row.status = 'Unmapped parent status'; row.statusCategory = '';
    refresh();
    return original;
  });
  expect(await page.evaluate(() => effectiveStatusCategory(state.rows.find(row => row.key === 'P-E')!))).toBeNull();
  await expect(await progressCard(page, 'P-E')).toContainText(/parent status unavailable/i);
  await withheldForecast(page, 'P-E', /open parent cannot be established|status cannot be established|unknown parent status/i,
    /review|check/i);
  await page.evaluate(original => {
    Object.assign(state.rows.find(row => row.key === 'P-E')!, original);
    refresh();
  }, originalParentStatus);
  await page.evaluate(() => {
    state.rows = [...state.rows, { ...state.rows.find(row => row.key === 'P-E-D0')! }];
    refresh();
  });
  await withheldForecast(page, 'P-E', /duplicate|ambiguous|identit/i, /unique|load|review/i);

  await upload(page, eligible.map(issue => issue.key === 'P-E-D0'
    ? { ...issue, moves: [['To Do', 'In Progress', at(2)], ['In Progress', 'Done', 'not-a-date']] as Move[] } : issue));
  await withheldForecast(page, 'P-E', /invalid|history|timestamp|date/i, /review|check|valid/i);
  await upload(page, eligible.map(issue => issue.key === 'P-E-D0'
    ? { ...issue, resolved: at(22) } : issue), true);
  await withheldForecast(page, 'P-E', /future|invalid|date/i, /review|check|valid/i);

  await upload(page, eligible, true);
  await page.evaluate(() => {
    state.rows.find(row => row.key === 'P-E-D0')!.resolved = new Date(NaN);
    refresh();
  });
  await withheldForecast(page, 'P-E', /invalid|date/i, /review|check|valid/i);
  await upload(page, eligible, true);
  await page.evaluate(() => {
    state.rows.find(row => row.key === 'P-E-D0')!.created = new Date('2026-01-07T00:00:00Z');
    refresh();
  });
  await withheldForecast(page, 'P-E', /invalid|date|before.*creat/i, /review|check|valid/i);

  const noon = '2026-01-20T12:00:00Z';
  await upload(page, [...remaining,
    ...[6, 9, 12, 15, 19].map((day, i) => child(`WHOLE-${i}`, 'P-E', 2, day)),
    ...Array.from({ length: 6 }, (_, i) => ({ ...child(`PARTIAL-${i}`, 'P-E', 2),
      status: 'Done', resolution: 'Done', resolved: noon,
      moves: [['To Do', 'In Progress', at(2)], ['In Progress', 'Done', noon]] as Move[] })),
  ].map(issue => ({ ...issue, updated: noon })));
  await withheldForecast(page, 'P-E', /history|deliveries|sample/i, /include|load|more/i);
  await expect(await forecastCard(page, 'P-E')).toContainText(new RegExp(`${fig(5)} (?:retained )?(?:completed|delivered)|(?:completed|delivered)[^\\d]*${fig(5)}`, 'i'));
  await expect(await forecastCard(page, 'P-E')).toContainText(new RegExp(`${fig(14)} (?:complete|whole) days|(?:complete|whole) days[^\\d]*${fig(14)}`, 'i'));
});

type ForecastProbe = { calls: { scope: number; counts: number[]; sims: number; horizon: number;
  split: { lo: number; hi: number }; currentRandom: boolean }[]; unavailable: boolean };
declare global { interface Window { parentForecastProbe: ForecastProbe } }

function gappedForecastIssues(): Issue[] {
  return [parent('P-C'), ...[6, 8, 10, 12, 14, 16].map((day, i) => child(`P-C-D${i}`, 'P-C', 2, day)),
    ...forecastIssues('P-C').filter(issue => issue.key.includes('-R'))];
}

async function probeForecast(page: Page, censored = false, scenarioMedian?: number) {
  await page.evaluate(({ censored, scenarioMedian }) => {
    window.parentForecastProbe = { calls: [], unavailable: false };
    const original = calculateMonteCarloWhen;
    // @ts-expect-error — a deliberate override of the page's calculateMonteCarloWhen, wrapped to record each call
    calculateMonteCarloWhen = (scope: number, counts: number[], sims: number, horizon: number, split: { lo: number; hi: number }, rng: () => number) => {
      const parentPool = counts.length === 14 && (scope === 5 || scope === 6)
        && counts.every(count => count >= 0 && count <= 2);
      if (!parentPool) return original(scope, counts, sims, horizon, split, rng);
      window.parentForecastProbe.calls.push({ scope, counts: [...counts], sims, horizon,
        split: { ...split }, currentRandom: rng === Math.random });
      if (censored && counts.join(',') === '1,0,1,0,1,0,1,0,1,0,1,0,0,0') {
        if (window.parentForecastProbe.unavailable) return null;
        const p50 = scope === 6 && scenarioMedian !== undefined ? scenarioMedian : 2;
        return { p50, p70: 3, p85: null, p95: null, samples: [p50, 3], runawayFraction: 0.2 };
      }
      return original(scope, counts, sims, horizon, split, rng);
    };
  }, { censored, scenarioMedian });
}

test('parent forecasts preserve censored and unavailable engine outcomes', async ({ page }) => {
  const issues = gappedForecastIssues();
  await upload(page, issues, false, page => probeForecast(page, true));
  const cell = await forecastCard(page, 'P-C');
  await expect(cell).toBeVisible();
  expect(await page.evaluate(() => window.parentForecastProbe.calls)).toEqual([{
    scope: 5, counts: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 0, 0], sims: 10000, horizon: 1000,
    split: { lo: 1, hi: 1 }, currentRandom: true,
  }]);
  for (const [chance, day] of [[50, 22], [70, 23]]) {
    const percentile = chanceLine(cell, chance);
    await expect(percentile.getByText(new RegExp(forecastDate(day)))).toBeVisible();
    await expect(percentile.getByText('On or before', { exact: true })).toBeVisible();
  }
  for (const chance of [85, 95]) {
    const percentile = chanceLine(cell, chance);
    await expect(percentile).toContainText(/(?:exceeds|beyond|outside).*horizon/i);
    await expect(percentile).toContainText(new RegExp(`${fig(1000)}.*day`, 'i'));
    await expect(percentile.getByText('On or before', { exact: true })).toHaveCount(0);
  }
  await expect(cell).toContainText(new RegExp(`${fig(6)} (?:retained )?(?:completed|delivered)|(?:completed|delivered)[^\\d]*${fig(6)}`, 'i'));
  await expect(cell).toContainText(new RegExp(`${fig(14)} (?:complete|whole) days|(?:complete|whole) days[^\\d]*${fig(14)}`, 'i'));
  await expect(cell).toContainText(/thin|limited.*history|small.*sample/i);
  await expect(cell).toContainText(/20% of trials did not finish within 1000 days/i);
  await chanceLine(cell, 50).click();
  await page.evaluate(() => { window.parentForecastProbe.unavailable = true; });
  await cell.getByRole('button', { name: 'Add one child to scope' }).click();
  await expect(cell).toContainText(/scenario forecast unavailable within the 1000-day horizon/i);
  await expect(cell.getByRole('group', { name: 'Select confidence percentile' })).toHaveCount(0);
  await expect(cell.getByRole('img', { name: /finish date histogram/i })).toHaveCount(0);
  await expect(parentRow(page, 'P-C').getByRole('cell').last()).toHaveText(new RegExp(forecastDate(22)));
  expect(await page.evaluate(() => window.parentForecastProbe.calls.map(call => call.scope))).toEqual([5, 6]);
  await page.keyboard.press('Escape');
  await uploadCsv(page, {
    name: 'synthetic-parent-items.csv', mimeType: 'text/csv', buffer: Buffer.from(csv(issues, false)),
  });
  await withheldForecast(page, 'P-C', new RegExp(`${fig(1000)}.day.*horizon|horizon.*${fig(1000)}.day`, 'i'), /history|review|check|load/i);
  expect(await page.evaluate(() => window.parentForecastProbe.calls.length)).toBe(3);
});

test('parent forecasts remain stable across unrelated refreshes and reset for changed inputs', async ({ page }) => {
  const issues = [...forecastIssues('P-A'), ...forecastIssues('P-B', 2)];
  await upload(page, issues, false, probeForecast);
  await chanceDates(page, 'P-A', 25);
  await chanceDates(page, 'P-B', 23);
  const recordedForecasts = async () => {
    const forecasts = [];
    for (const key of ['P-A', 'P-B']) forecasts.push(await (await forecastCard(page, key)).innerText());
    await page.keyboard.press('Escape');
    return forecasts;
  };
  const before = await recordedForecasts();
  const calls = await page.evaluate(() => window.parentForecastProbe.calls.length);
  expect(calls).toBe(2);
  const stable = async () => {
    expect(await recordedForecasts()).toEqual(before);
    expect(await page.evaluate(() => window.parentForecastProbe.calls.length)).toBe(calls);
  };
  await page.locator('#filtersToggle').click();
  await page.locator('[data-col="type"]').getByLabel('Story', { exact: true }).uncheck();
  await page.locator('#dateTo').fill('2026-01-12');
  await page.locator('#dateTo').press('Tab');
  await page.locator('#filtersClose').click();
  await stable();
  await page.evaluate(() => {
    state.mcSamplingWindow = { from: new Date('2026-01-15T00:00:00Z'), to: new Date('2026-01-19T00:00:00Z') };
    state.mcThroughputScale = 2; state.mcSplitRate = { lo: 1, hi: 3 }; state.mcForecastGroup = 'Story';
    refresh();
  });
  await stable();
  await page.locator('[data-tab="risk"]').click();
  await page.locator('[data-tab="forecast"]').click();
  await page.locator('[data-tab="now"]').click();
  await stable();
  await page.locator('#appearanceBtn').click();
  await page.locator('#themeToggle').getByRole('button', { name: 'Light', exact: true }).click();
  await page.locator('#appearanceBtn').click();
  await stable();
  await page.evaluate(() => {
    for (const key of ['P-A', 'P-B']) {
      const remaining = state.rows.find(row => row.key === `${key}-R0`)!;
      state.rows = [...state.rows, { ...remaining, key: `${key}-R5` }];
    }
    refresh();
  });
  await chanceDates(page, 'P-A', 26);
  await chanceDates(page, 'P-B', 23);
  expect(await page.evaluate(() => window.parentForecastProbe.calls.length)).toBe(calls + 2);
  await page.keyboard.press('Escape');
  await page.locator('#fileInput').setInputFiles({
    name: 'synthetic-parent-items.csv', mimeType: 'text/csv', buffer: Buffer.from(csv(issues, false)),
  });
  await chanceDates(page, 'P-A', 25);
  await chanceDates(page, 'P-B', 23);
  expect(await page.evaluate(() => window.parentForecastProbe.calls.length)).toBe(calls + 4);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  const region = body(page).getByRole('region');
  await expect(region).toHaveAttribute('tabindex', '0');
  await expect(region).toHaveAccessibleName('Epics table');
  await region.focus();
  await expect(region).toBeFocused();
  const left = await region.evaluate(node => node.scrollLeft);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => region.evaluate(node => node.scrollLeft)).toBeGreaterThan(left);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

const epicKey = (key: string) => new RegExp(`\\b${key}\\b`);
const epicRow = (page: Page, key: string) => body(page).getByRole('row').filter({
  has: page.getByRole('rowheader', { name: epicKey(key) }),
});
const epicDate = (day: number) =>
  new RegExp(`^(?:${day} Jan(?:uary)?(?: 2026)?|Jan(?:uary)? ${day}(?:,? 2026)?|2026-01-${day})$`, 'i');
const epicFinish = (row: Locator) => row.getByRole('cell').last();

// new behaviour: a censored rank sorts behind a finite finish and loses its selected marker.
test('Epics filter and sort on the selected finish confidence', async ({ page }) => {
  const issues = [
    ...forecastIssues('P-B', 2),
    ...gappedForecastIssues(),
    { ...parent('P-L'), status: 'To Do' }, { key: 'P-L-R0', parent: 'P-L', status: 'To Do' },
    parent('P-W'), child('P-W-D0', 'P-W', 3, 9), child('P-W-R0', 'P-W', 3),
    { key: 'P-W-R1', parent: 'P-W', status: 'To Do' },
    parent('P-D', true), child('P-D-D0', 'P-D', 3, 9),
  ];
  await upload(page, issues, false, page => probeForecast(page, true));

  const table = body(page).getByRole('table');
  await expect(table).toBeVisible();
  const filters = body(page).getByRole('group', { name: 'Filter epics', exact: true });
  await expect(filters).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Epics', exact: true })).toBeVisible();
  const rowheaders = table.getByRole('rowheader');
  for (const [label, keys] of [
    ['Open', ['P-B', 'P-C', 'P-L', 'P-W']],
    ['In progress', ['P-B', 'P-C', 'P-W']],
    ['Done', ['P-D']],
    ['All', ['P-B', 'P-C', 'P-L', 'P-W', 'P-D']],
  ] as const) {
    const filter = filters.getByRole('button', { name: new RegExp(`^${label}\\s+${fig(keys.length)}$`, 'i') });
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
    await expect(rowheaders).toHaveCount(keys.length);
    for (const key of keys) await expect(epicRow(page, key)).toBeVisible();
  }

  const tracks = table.getByRole('progressbar');
  await expect(tracks).toHaveCount(5);
  await expect(tracks.first()).toBeVisible();
  await expect.poll(() => tracks.evaluateAll(nodes => {
    const heights = nodes.map(node => node.getBoundingClientRect().height);
    return heights.every(height => height > 0 && height === heights[0]);
  })).toBe(true);
  await expect(epicRow(page, 'P-L').getByText(/last (?:loaded )?child|one (?:loaded )?child remaining/i)).toBeVisible();
  await expect(epicRow(page, 'P-W').getByText(figure('6 deliveries'))).toBeVisible();
  await expect(epicRow(page, 'P-D').getByText(/lead time/i)).toBeVisible();

  const confidence = page.getByRole('group', { name: 'Forecast confidence', exact: true });
  const censored = epicRow(page, 'P-C');
  const marker = censored.locator('.forecast-marker');
  await confidence.getByRole('button', { name: '50%', exact: true }).click();
  await expect(rowheaders.first()).toHaveText(epicKey('P-C'));
  await expect(epicFinish(censored)).toHaveText(epicDate(22));
  await expect(marker).toBeVisible();
  const markerAt50 = await marker.evaluate(node => node.getBoundingClientRect().left);
  await confidence.getByRole('button', { name: '70%', exact: true }).click();
  await expect(epicFinish(censored)).toHaveText(epicDate(23));
  await expect(marker).toBeVisible();
  await expect.poll(() => marker.evaluate(node => node.getBoundingClientRect().left)).toBeGreaterThan(markerAt50);

  await confidence.getByRole('button', { name: '85%', exact: true }).click();
  await expect(rowheaders.first()).toHaveText(epicKey('P-B'));
  await expect(epicFinish(epicRow(page, 'P-B'))).toHaveText(epicDate(23));
  await expect(epicFinish(censored)).toHaveText(/^[^0-9]*(?:1,?000[- ]day )?[^0-9]*\bhorizon\b[^0-9]*$/i);
  await expect(marker).toBeHidden();
});

// new behaviour: what-if simulations change the Inspector forecast without changing its loaded work or the list forecast.
test('Epic Inspector scopes the simulation and restores focus', async ({ page }) => {
  await upload(page, forecastIssues('P-A'), false, probeForecast);
  const row = epicRow(page, 'P-A');
  await expect(row).toBeVisible();
  const opener = row.getByRole('button', { name: /inspect/i });
  await expect(opener).toBeVisible();
  await opener.click();

  const inspector = page.getByRole('dialog', { name: /epic inspector/i });
  await expect(inspector).toBeVisible();
  const percentile = inspector.getByRole('group', { name: 'Select confidence percentile', exact: true });
  const chance = (level: number) => percentile.getByRole('button', { name: new RegExp(`^${fig(`${level}%`)}(?:\\s|$)`) });
  const histogram = inspector.getByRole('img', { name: /finish date.*histogram/i });
  const assertDate = async (day: number) => {
    const date = epicDate(day);
    await expect(chance(50).getByText(date, { exact: true })).toBeVisible();
    await expect(histogram).toBeVisible();
    await expect(histogram.getByText(date, { exact: true }).first()).toBeVisible();
    await expect(epicFinish(row)).toHaveText(epicDate(25));
  };
  await assertDate(25);
  await inspector.getByRole('button', { name: 'Add one child to scope', exact: true }).click();
  await assertDate(26);

  const childFilters = inspector.getByRole('group', { name: 'Filter epic children', exact: true });
  const children = inspector.getByRole('list').getByRole('listitem');
  for (const [label, count] of [['All', 19], ['Open', 5], ['Done', 14], ['Active', 2]] as const) {
    const filter = childFilters.getByRole('button', { name: new RegExp(`^${label}\\s+${fig(count)}$`, 'i') });
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
    await expect(children).toHaveCount(count);
  }
  await expect(children.filter({ hasText: epicKey('P-A-R0') })
    .getByText(new RegExp(`${fig(18)} (?:calendar )?days`, 'i'))).toBeVisible();

  await inspector.getByRole('button', { name: 'Remove one child from scope', exact: true }).click();
  await assertDate(25);
  const settings = {
    counts: Array<number>(14).fill(1), sims: 10000, horizon: 1000, split: { lo: 1, hi: 1 }, currentRandom: true,
  };
  expect(await page.evaluate(() => window.parentForecastProbe.calls))
    .toEqual([{ scope: 5, ...settings }, { scope: 6, ...settings }]);

  await expect(chance(70)).toHaveAttribute('aria-pressed', 'false');
  await chance(70).click();
  await expect(chance(70)).toHaveAttribute('aria-pressed', 'true');
  await expect(chance(70)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(inspector).toBeHidden();
  await expect(opener).toBeFocused();
  const listConfidence = page.getByRole('group', { name: 'Forecast confidence', exact: true });
  await expect(listConfidence.getByRole('button', { name: '70%', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

// new behaviour: a shorter sampled median cannot establish that adding work hastens the finish.
test('Epic scope explains simulation variation', async ({ page }) => {
  await upload(page, gappedForecastIssues(), false, page => probeForecast(page, true, 1));
  const forecast = await forecastCard(page, 'P-C');
  const median = chanceLine(forecast, 50);
  await median.click();
  await expect(median).toHaveAttribute('aria-pressed', 'true');
  await expect(median.getByText(epicDate(22))).toBeVisible();
  await forecast.getByRole('button', { name: 'Add one child to scope', exact: true }).click();
  expect(await page.evaluate(() => window.parentForecastProbe.calls.map(call => call.scope))).toEqual([5, 6]);
  await expect.soft(forecast).toContainText(/simulation variation|sampling variation|(?:simulations|samples) (?:can|may) (?:vary|differ)/i);
  await expect.soft(forecast).not.toContainText(/finish date moves [^.]* earlier/i);
});

// new behaviour: the Inspector announces why the scenario failed and how to recover.
test('Epic scope announces a failed forecast', async ({ page }) => {
  await upload(page, gappedForecastIssues(), false, page => probeForecast(page, true));
  const forecast = await forecastCard(page, 'P-C');
  await page.evaluate(() => { window.parentForecastProbe.unavailable = true; });
  await forecast.getByRole('button', { name: 'Add one child to scope', exact: true }).click();
  const reason = new RegExp(`scenario forecast unavailable within the ${fig(1000)}-day horizon`, 'i');
  await expect(forecast).toContainText(reason);
  const status = epicDialog(page).getByRole('status');
  await expect.soft(status).toContainText(reason);
  await expect.soft(status).toContainText(/adjust (?:the change in )?scope|review (?:the )?child delivery history/i);
});

// new behaviour: ambiguous child identities leave status and counts unestablished.
test('Epics with ambiguous children withhold status and counts', async ({ page }) => {
  await upload(page, [parent('P-A'), child('P-A-R0', 'P-A', 3),
    parent('P-D', true), child('P-D-D0', 'P-D', 3, 9)]);
  await page.evaluate(() => {
    const duplicates = state.rows.filter(row => row.key === 'P-A-R0' || row.key === 'P-D-D0');
    state.rows = [...state.rows, ...duplicates.map(row => ({ ...row }))];
    refresh();
  });

  const filters = body(page).getByRole('group', { name: 'Filter epics', exact: true });
  await filters.getByRole('button', { name: new RegExp(`^All ${fig(2)}$`, 'i') }).click();
  for (const key of ['P-A', 'P-D']) await expect(epicRow(page, key)).toBeVisible();
  const doneFinish = epicFinish(epicRow(page, 'P-D'));
  await Promise.all([
    ...['Open', 'In progress', 'Done'].map(label => expect.soft(filters.getByRole('button', {
      name: new RegExp(`^${label}\\b`, 'i'),
    })).toHaveAccessibleName(new RegExp(`^${label} ${fig(0)}$`, 'i'))),
    expect.soft(doneFinish.getByText('Done', { exact: true })).toHaveCount(0),
    expect.soft(doneFinish).toHaveText('Unavailable'),
  ]);

  for (const key of ['P-A', 'P-D']) {
    const inspector = await inspectParent(page, key);
    const children = inspector.getByRole('region', { name: 'Children', exact: true });
    await expect.soft(children).toContainText(/child identities are ambiguous.*load unique item identities/i);
    await expect.soft(children.getByRole('group', { name: 'Filter epic children', exact: true })).toHaveCount(0);
  }
});

// new behaviour: a child of unknown delivery state withholds its epic's remaining count.
test('Epics with a child of unknown delivery state withhold the remaining count', async ({ page }) => {
  const unresolved = (key: string, parentKey: string): Issue => ({ key, parent: parentKey, status: 'Done' });
  await upload(page, [
    parent('P-K'), { key: 'C-K', parent: 'P-K', status: 'To Do' },
    parent('P-A'), child('C-M', 'P-A', 3), unresolved('C-MU', 'P-A'),
    parent('P-U'), unresolved('C-U', 'P-U'),
  ]);
  await page.locator('#filtersToggle').click();
  await page.locator('#completionRule').selectOption('resolutionDone');
  await page.locator('#filtersClose').click();
  expect(await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'C-U')!;
    return { category: effectiveStatusCategory(row), completed: Boolean(isCompleted(row)) };
  })).toEqual({ category: 'done', completed: false });

  await expect(epicRow(page, 'P-K')).toContainText(new RegExp(`${fig(1)} left`));
  // For a view already drawn: a short wait lets every missing behaviour be listed within the test's time limit.
  const settled = expect.configure({ soft: true, timeout: 500 });
  const unavailable = new RegExp(`Remaining unavailable: ${fig(1)} unknown \\(not delivered\\)`);
  for (const key of ['P-A', 'P-U']) {
    await settled(epicRow(page, key)).toContainText(unavailable);
    await settled(epicRow(page, key)).not.toContainText(/\bleft\b/);
  }
  await settled(body(page).getByRole('table').getByRole('rowheader'))
    .toHaveText([epicKey('P-K'), epicKey('P-A'), epicKey('P-U')]);

  const note = new RegExp(`Known open leaves out ${fig(1)} unknown \\(not delivered\\)\\. Check status history and completion settings\\.`);
  for (const [key, label, count] of [['P-K', 'Open', 1], ['P-A', 'Known open', 1], ['P-U', 'Known open', 0]] as const) {
    const children = (await inspectParent(page, key)).getByRole('region', { name: 'Children', exact: true });
    const filters = children.getByRole('group', { name: 'Filter epic children', exact: true });
    await settled(filters.getByRole('button', { name: new RegExp(`^${label} ${fig(count)}$`) })).toHaveCount(1);
    if (label === 'Open') {
      await settled(children).not.toContainText(/Known open leaves out/);
    } else {
      await settled(children).toContainText(note);
      await settled(filters.getByRole('button', { name: /^Open \d+$/ })).toHaveCount(0);
    }
  }
});

// The canvas paints each background over the ones behind it, so translucent layers composite as on screen.
function labelContrast(label: Locator) {
  return label.evaluate(node => {
    const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
      .getContext('2d', { willReadFrequently: true })!;
    const paint = (colour: string) => {
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
    };
    // WCAG 2.x relative luminance of the painted pixel.
    const luminance = () => [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map(channel => {
      const c = channel / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const layers: string[] = [];
    for (let element: Element | null = node; element; element = element.parentElement) {
      layers.unshift(getComputedStyle(element).backgroundColor);
    }
    layers.forEach(paint);
    const background = luminance();
    paint(getComputedStyle(node).color);
    const ink = luminance();
    return (Math.max(ink, background) + 0.05) / (Math.min(ink, background) + 0.05);
  });
}

// new behaviour: the selected chance label meets text contrast in every appearance.
test('selected chance label is readable in every appearance', async ({ page }) => {
  await upload(page, forecastIssues('P-C'));
  const html = page.locator('html');
  for (const [theme, palette] of [['dark', 'standard'], ['light', 'standard'], ['dark', 'colour-blind'], ['light', 'colour-blind']] as const) {
    // The open inspector covers the appearance menu.
    if (await epicDialog(page).isVisible()) {
      await page.keyboard.press('Escape');
      await expect(epicDialog(page)).toBeHidden();
    }
    if (theme === 'light') await goLight(page);
    else {
      const button = page.locator('#appearanceBtn');
      if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
      await page.locator('#themeToggle button[data-theme-val="dark"]').click();
    }
    await page.locator('#cvdPaletteToggle').setChecked(palette === 'colour-blind');
    await page.keyboard.press('Escape');
    const card = await forecastCard(page, 'P-C');
    if (theme === 'light') await expect(html).toHaveAttribute('data-theme', 'light');
    else await expect(html).not.toHaveAttribute('data-theme');
    if (palette === 'colour-blind') await expect(html).toHaveAttribute('data-cvd', 'on');
    else await expect(html).not.toHaveAttribute('data-cvd');

    for (const chance of [50, 70, 85, 95]) {
      const line = chanceLine(card, chance);
      await line.click();
      await expect(line).toHaveClass(/\bactive\b/);
      // A fill still fading in would read as the unselected background and pass.
      await settled(page);
      await expect.configure({ soft: true }).poll(() => labelContrast(line.locator('> span').first()), {
        message: `${theme} ${palette} ${chance}% chance label contrast`, timeout: 2_000,
      }).toBeGreaterThanOrEqual(4.5);
    }
  }
});
