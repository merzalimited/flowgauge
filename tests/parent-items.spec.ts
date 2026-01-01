import { test, expect, type Locator, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { figure, INDEX_HTML } from './_helpers';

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
  has: page.getByRole('rowheader').filter({ hasText: new RegExp(`^${key}(?:\\s|$)`) }),
});
const progress = async (page: Page, key: string, done: number, active: number, todo: number) => {
  const row = parentRow(page, key);
  await expect(row).toContainText(new RegExp(`\\b${fig(done)} done\\b`, 'i'), { useInnerText: true });
  await expect(row).toContainText(new RegExp(`\\b${fig(active)} in progress\\b`, 'i'), { useInnerText: true });
  await expect(row).toContainText(new RegExp(`\\b${fig(todo)} not started\\b`, 'i'), { useInnerText: true });
};

async function view(page: Page) {
  await expect(page.getByRole('heading', { name: /^Parent items/ })).toBeVisible();
  await expect(body(page).locator('.card-subtitle')).toHaveText(SCOPE_SENTENCE);
  await expect(page.locator('#parentItemsCard .info-btn[aria-label="About Parent items"]')).toHaveAttribute('data-tip', PARENT_TIP);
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
  await expect(parentRow(page, 'P-1')).toContainText(/Parent lead time\s*:?\s*10 (?:calendar )?days/i);
  await expect(parentRow(page, 'P-2')).toContainText(/Parent lead time\s*:?\s*6 (?:calendar )?days/i);
  await progress(page, 'P-3', 0, 1, 1);
  await expect(parentRow(page, 'P-3')).toContainText(/age\s*:?\s*15 (?:calendar )?days/i);
  await expect(parentRow(page, 'P-3')).toContainText(new RegExp(`${fig(6)}\\s*[–-]\\s*10 (?:calendar )?days`));
  await expect(parentRow(page, 'P-3')).toContainText(new RegExp(`n\\s*=\\s*${fig(2)}|${fig(2)} finished loaded parents`, 'i'));
  expect(await page.evaluate(() => state.filtered.map(row => row.key).sort()))
    .toEqual(['C-1', 'C-2', 'C-3', 'C-4', 'C-5']);

  const parked = complete.map(issue => issue.key === 'C-4' ? {
    ...issue, status: 'To Do', moves: [...issue.moves!, ['In Progress', 'To Do', at(12)] as Move],
  } : issue);
  await upload(page, parked);
  await commitments(page, [['C-4', 'P-3', '2026-01-06T00:00:00.000Z']]);
  await progress(page, 'P-3', 0, 1, 1);
  await expect(parentRow(page, 'P-3')).toContainText(/age\s*:?\s*15 (?:calendar )?days/i);
});

test('parent items keep elapsed context without comparison when all loaded children finish', async ({ page }) => {
  const issues = [parent('P-2', true), child('C-3', 'P-2', 5, 11), parent('P-4'), child('C-6', 'P-4', 3, 10),
    parent('P-C', true), { ...child('C-C', 'P-C', 3), status: 'Cancelled', resolution: "Won't Do",
      resolved: at(8), moves: [['To Do', 'In Progress', at(3)], ['In Progress', 'Cancelled', at(8)]] as Move[] }];
  await upload(page, issues);
  await commitments(page, [['C-6', 'P-4', '2026-01-03T00:00:00.000Z'], ['C-C', 'P-C', '2026-01-03T00:00:00.000Z']]);
  await view(page);
  await expect(parentRow(page, 'P-4')).toContainText('Parent still open; all loaded children finished.');
  await expect(parentRow(page, 'P-4')).toContainText(/check parent status.*children.*missing/i);
  await expect(parentRow(page, 'P-4')).toContainText(/Days since first loaded child started\s*:?\s*18 (?:calendar )?days/i);
  await expect(parentRow(page, 'P-4')).not.toContainText(/Parent lead time|Parent age|finished loaded parents|observed range/i);
  await expect(parentRow(page, 'P-C')).toContainText(new RegExp(`${fig(1)} cancelled`, 'i'));
  await expect(parentRow(page, 'P-C')).toContainText(/unavailable.*cancel|cancel.*unavailable/i);
  await expect(parentRow(page, 'P-C')).not.toContainText(/Parent lead time\s*:?\s*\d/);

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
  await expect(parentRow(page, 'P-4')).toContainText(/age\s*:?\s*18 (?:calendar )?days/i);
  await expect(parentRow(page, 'P-4')).toContainText(/Observed range:\s*\b6\s*[–-]\s*6 (?:calendar )?days/i);
  await expect(parentRow(page, 'P-4')).toContainText(new RegExp(`n\\s*=\\s*${fig(1)}|${fig(1)} finished loaded parent`, 'i'));
  await expect(parentRow(page, 'P-4')).toContainText(/Latest observed child status change/i);
  await expect(parentRow(page, 'P-4')).toContainText(new RegExp(`${fig('15 Jan 2026')}|Jan 15,? ${fig(2026)}|${fig('2026-01-15')}`));
  await expect(parentRow(page, 'P-4')).toContainText(new RegExp(`${fig('1 of 1')}|${fig('1/1')}`));
  await expect(parentRow(page, 'P-4')).not.toContainText(/all loaded children finished|no work since/i);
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
  await expect(parentRow(page, 'P-S')).toContainText(/unavailable/i);
  await expect(parentRow(page, 'P-S')).toContainText(/status.*history/i);
  await expect(parentRow(page, 'P-S')).not.toContainText(/Parent lead time\s*:?\s*\d|\bNaN\b/);

  await upload(page, [child('C-M', 'MISSING', 3, 10)]);
  await commitments(page, [['C-M', 'MISSING', '2026-01-03T00:00:00.000Z']]);
  await progress(page, 'MISSING', 1, 0, 0);
  await expect(parentRow(page, 'MISSING')).toContainText(/parent status unavailable|parent.*not loaded/i);
  await expect(parentRow(page, 'MISSING')).toContainText(/include|load|export/i);
  await expect(parentRow(page, 'MISSING')).not.toContainText(/Parent lead time\s*:?\s*\d|Parent age\s*:?\s*\d/);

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
    await expect(parentRow(page, key)).toContainText(/unavailable/i);
    await expect(parentRow(page, key)).toContainText(/history|timestamp|start/i);
    await expect(parentRow(page, key)).not.toContainText(/\bNaN\b|-\d+ days|Parent lead time\s*:?\s*\d|Parent age\s*:?\s*\d/);
  }
  await expect(parentRow(page, 'P-U')).toContainText(new RegExp(`unknown|no usable history|${fig('0 of 1')}|${fig('0/1')}`, 'i'));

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
  const loadedParent = parentRow(page, 'P-R');
  await expect.soft(loadedParent.getByRole('cell').nth(2)).toContainText(/completion settings/i);
  await expect.soft(loadedParent).not.toContainText(/include.*parent.*export/i, { useInnerText: true });

  await upload(page, [parent('P-T'), { key: 'C-T', parent: 'P-T', status: 'To Do' }]);
  expect(await page.evaluate(() => {
    const row = state.rows.find(row => row.key === 'C-T')!;
    return { transitions: row.transitions, committed: row.flow?.committed, category: effectiveStatusCategory(row) };
  })).toEqual({ transitions: [], committed: false, category: 'todo' });
  const untouchedParent = parentRow(page, 'P-T');
  await expect(untouchedParent.getByRole('cell').nth(2)).toContainText('Not started');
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
  await upload(page, [...complete, { ...parent('__proto__', true), summary: hostile }, child('C-P', '__proto__', 5, 11),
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
  await expect(parentRow(page, 'P-3')).toContainText(/age\s*:?\s*15 (?:calendar )?days/i);
  await page.setViewportSize({ width: 390, height: 844 });
  const region = body(page).getByRole('region');
  await expect(region).toHaveAttribute('tabindex', '0');
  await expect(region).toHaveAccessibleName(/parent/i);
  await region.focus();
  await expect(region).toBeFocused();
  const left = await region.evaluate(node => node.scrollLeft);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => region.evaluate(node => node.scrollLeft)).toBeGreaterThan(left);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});


const forecastCell = (page: Page, key: string) => parentRow(page, key).getByRole('cell').nth(4);
// Each forecast line is its own div; textContent joins sibling lines with no separator, so a line's figure is
// read inside that line, not against the digits of the line before or after it.
const chanceLine = (cell: Locator, chance: number) => cell.locator('div').filter({ hasText: new RegExp(`^${chance}%`) });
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
  const cell = forecastCell(page, key);
  await expect(cell).toBeVisible();
  for (const chance of [50, 70, 85, 95]) {
    await expect(chanceLine(cell, chance)).toContainText(new RegExp(`${fig(chance)}% chance: on or before ${forecastDate(day)}`));
  }
}

async function withheldForecast(page: Page, key: string, reason: RegExp, action: RegExp) {
  const cell = forecastCell(page, key);
  await expect(cell).toBeVisible();
  await expect(cell).toContainText(reason);
  await expect(cell).toContainText(action);
  await expect(cell).not.toContainText(/(?:50|70|85|95)% chance: on or before/);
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
      const cell = forecastCell(page, key);
      await expect(cell).toContainText(new RegExp(`${fig(5)} (?:loaded children )?remaining|remaining[^\\d]*${fig(5)}`, 'i'));
      await expect(cell).toContainText(new RegExp(`${fig(delivered)} (?:retained )?(?:completed|delivered)|(?:completed|delivered)[^\\d]*${fig(delivered)}`, 'i'));
      await expect(cell).toContainText(new RegExp(`${fig(14)} (?:complete|whole) days|(?:complete|whole) days[^\\d]*${fig(14)}`, 'i'));
      await expect(cell).toContainText(/thin|limited.*history|small.*sample/i);
    }
    const tip = page.locator('#parentItemsCard .info-btn[aria-label="About Parent items"]');
    await expect(tip).toHaveAttribute('data-tip', /own.*(?:child|children).*past|(?:child|children).*own.*pace/i);
    await expect(tip).toHaveAttribute('data-tip', /unchanged|same.*(?:scope|conditions)/i);
    await expect(tip).toHaveAttribute('data-tip', /loaded.child.*completion|complet.*loaded.child/i);
    await expect(tip).toHaveAttribute('data-tip', /parent closure|parent.*close/i);
    await expect(tip).toHaveAttribute('data-tip', /portfolio|commitment/i);
    await view(page);
    if (snapshot) await expect(parentRow(page, 'P-A').getByRole('cell').nth(2)).toContainText(/unavailable/i);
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
  await expect(parentRow(page, 'P-E').getByRole('cell').nth(1)).toContainText(/parent status unavailable/i);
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
  await expect(forecastCell(page, 'P-E')).toContainText(new RegExp(`${fig(5)} (?:retained )?(?:completed|delivered)|(?:completed|delivered)[^\\d]*${fig(5)}`, 'i'));
  await expect(forecastCell(page, 'P-E')).toContainText(new RegExp(`${fig(14)} (?:complete|whole) days|(?:complete|whole) days[^\\d]*${fig(14)}`, 'i'));
});

type ForecastProbe = { calls: { scope: number; counts: number[]; sims: number; horizon: number;
  split: { lo: number; hi: number }; currentRandom: boolean }[]; unavailable: boolean };
declare global { interface Window { parentForecastProbe: ForecastProbe } }

async function probeForecast(page: Page, censored = false) {
  await page.evaluate(censor => {
    window.parentForecastProbe = { calls: [], unavailable: false };
    const original = calculateMonteCarloWhen;
    // @ts-expect-error — a deliberate override of the page's calculateMonteCarloWhen, wrapped to record each call
    calculateMonteCarloWhen = (scope: number, counts: number[], sims: number, horizon: number, split: { lo: number; hi: number }, rng: () => number) => {
      const parentPool = counts.length === 14 && (scope === 5 || scope === 6)
        && counts.every(count => count >= 0 && count <= 2);
      if (!parentPool) return original(scope, counts, sims, horizon, split, rng);
      window.parentForecastProbe.calls.push({ scope, counts: [...counts], sims, horizon,
        split: { ...split }, currentRandom: rng === Math.random });
      return censor ? window.parentForecastProbe.unavailable ? null
        : { p50: 2, p70: 3, p85: null, p95: null, samples: [2, 3], runawayFraction: 0.2 }
        : original(scope, counts, sims, horizon, split, rng);
    };
  }, censored);
}

test('parent forecasts preserve censored and unavailable engine outcomes', async ({ page }) => {
  const issues = [parent('P-C'), ...[6, 8, 10, 12, 14, 16].map((day, i) => child(`P-C-D${i}`, 'P-C', 2, day)),
    ...forecastIssues('P-C').filter(issue => issue.key.includes('-R'))];
  await upload(page, issues, false, page => probeForecast(page, true));
  const cell = forecastCell(page, 'P-C');
  await expect(cell).toBeVisible();
  expect(await page.evaluate(() => window.parentForecastProbe.calls)).toEqual([{
    scope: 5, counts: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 0, 0], sims: 10000, horizon: 1000,
    split: { lo: 1, hi: 1 }, currentRandom: true,
  }]);
  for (const [chance, day] of [[50, 22], [70, 23]]) {
    await expect(chanceLine(cell, chance)).toContainText(new RegExp(`${fig(chance)}% chance: on or before ${forecastDate(day)}`));
  }
  for (const chance of [85, 95]) {
    await expect(chanceLine(cell, chance)).toContainText(new RegExp(`${fig(chance)}%.*(?:exceeds|beyond|outside).*${fig(1000)}.*(?:day|horizon)`, 'i'));
    await expect(cell).not.toContainText(new RegExp(`${chance}% chance: on or before`));
  }
  await expect(cell).toContainText(new RegExp(`${fig(6)} (?:retained )?(?:completed|delivered)|(?:completed|delivered)[^\\d]*${fig(6)}`, 'i'));
  await expect(cell).toContainText(new RegExp(`${fig(14)} (?:complete|whole) days|(?:complete|whole) days[^\\d]*${fig(14)}`, 'i'));
  await expect(cell).toContainText(/thin|limited.*history|small.*sample/i);
  await page.evaluate(() => { window.parentForecastProbe.unavailable = true; });
  await page.locator('#fileInput').setInputFiles({
    name: 'synthetic-parent-items.csv', mimeType: 'text/csv', buffer: Buffer.from(csv(issues, false)),
  });
  await withheldForecast(page, 'P-C', new RegExp(`${fig(1000)}.day.*horizon|horizon.*${fig(1000)}.day`, 'i'), /history|review|check|load/i);
  expect(await page.evaluate(() => window.parentForecastProbe.calls.length)).toBe(2);
});

test('parent forecasts remain stable across unrelated refreshes and reset for changed inputs', async ({ page }) => {
  const issues = [...forecastIssues('P-A'), ...forecastIssues('P-B', 2)];
  await upload(page, issues, false, probeForecast);
  await chanceDates(page, 'P-A', 25);
  await chanceDates(page, 'P-B', 23);
  const before = await Promise.all(['P-A', 'P-B'].map(key => forecastCell(page, key).innerText()));
  const calls = await page.evaluate(() => window.parentForecastProbe.calls.length);
  expect(calls).toBe(2);
  const stable = async () => {
    expect(await Promise.all(['P-A', 'P-B'].map(key => forecastCell(page, key).innerText()))).toEqual(before);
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
  await page.locator('#fileInput').setInputFiles({
    name: 'synthetic-parent-items.csv', mimeType: 'text/csv', buffer: Buffer.from(csv(issues, false)),
  });
  await chanceDates(page, 'P-A', 25);
  await chanceDates(page, 'P-B', 23);
  expect(await page.evaluate(() => window.parentForecastProbe.calls.length)).toBe(calls + 4);
  await page.setViewportSize({ width: 390, height: 844 });
  const region = body(page).getByRole('region');
  await expect(region).toHaveAttribute('tabindex', '0');
  await expect(region).toHaveAccessibleName(/parent/i);
  await region.focus();
  await expect(region).toBeFocused();
  const left = await region.evaluate(node => node.scrollLeft);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => region.evaluate(node => node.scrollLeft)).toBeGreaterThan(left);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
