import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { serveRepoOverHttp, ejectToStart, pickUsageSubview, pickUsageTool, CONSTANT_CSV } from './_helpers';
import { AL, sectionsPainted, subviewButton, tile, view } from './_usage-view';

// THE HOSTED DEMO'S SAMPLE USAGE: made-up figures from fixtures/demo_usage_summary.json, shown only with the sample board.
// Expected figures are read from that file or worked out from it by hand, never from the page's own calculation.

const DEMO_ORIGIN = 'http://app.flowgauge.app';
const USAGE_URL = DEMO_ORIGIN + '/fixtures/demo_usage_summary.json';
const SAMPLE_NOTE = 'Made-up usage for the made-up sample board. Nothing was read from your computer. Flowgauge Desktop builds this view from your own Claude Code, Codex and Antigravity logs.';
const OTHER_BOARD = 'The sample AI usage belongs to the sample board, and another board is open.';
const LOAD_FAILED = 'Could not load the sample AI usage. Check your connection, then try again.';
const NO_CLAUDE_ALLOWANCE = 'No weekly allowance readings were saved for Claude Code.';

const SAMPLE = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'demo_usage_summary.json'), 'utf8')) as {
  asOf: string; summary: object; pullRequests: { pullRequests: { mergedAt: string | null }[] };
};

// Each selection's `total.cost` to the nearest cent, `total.turns` and priced merged pull requests in the file. A cost that
// includes Antigravity is marked as a lower bound, because its logs leave charges out.
const TOOLS = [
  { name: 'All tools', cost: `${AL}$85.96`, turns: '991', pullRequests: 40 },   // 85.959786785
  { name: 'Claude Code', cost: '$54.50', turns: '433', pullRequests: 16 },      // 54.499313535
  { name: 'Codex', cost: '$23.17', turns: '377', pullRequests: 16 },            // 23.1706565
  { name: 'Antigravity', cost: `${AL}$8.29`, turns: '181', pullRequests: 8 },   // 8.28981675
];

const visible = (locator: Locator) => locator.filter({ visible: true });
const tabButton = (page: Page, name: string) => page.locator('#tabStrip').getByRole('button', { name });
const usageCost = (page: Page) => tile(page, 'Equivalent cost').locator('.kpi-value');
const failureText = (page: Page) => view(page).getByText(LOAD_FAILED, { exact: true });

// The fixed scope and its last day; the date's own order and punctuation are the page's choice.
function scopeLine(page: Page, monthDay: string, year: string) {
  const [month, day] = monthDay.split(' ');
  return view(page).getByText(new RegExp(`^30 days to (?=.*\\b${month})(?=.*\\b${day}\\b.*, repository)(?=.*\\b${year}\\b).+, repository nova-sample/storefront, all branches\\.$`));
}

async function openUsage(page: Page) {
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  await expect(tabButton(page, 'Usage')).toBeVisible();
  await tabButton(page, 'Usage').click();
}

async function openDemoUsage(page: Page) {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  await page.goto(DEMO_ORIGIN);
  await openUsage(page);
}

async function expectSampleUsage(page: Page, { cost, turns } = TOOLS[0]) {
  await expect(usageCost(page)).toHaveText(cost);
  await expect(usageCost(page)).toBeVisible();
  await expect(tile(page, 'Turns & sessions').locator('.kpi-value')).toHaveText(turns);
  await sectionsPainted(page);
}

// A chart's canvas is on screen and holds painted pixels.
async function expectDrawn(canvas: Locator) {
  await expect(canvas).toBeVisible();
  await expect.poll(() => canvas.evaluate((element) => {
    const { width, height } = element as HTMLCanvasElement;
    if (!width || !height) return false;
    return (element as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, width, height).data.some((value) => value !== 0);
  })).toBe(true);
}

async function openDisclosure(root: Locator) {
  if (await root.getAttribute('open') === null) await root.locator(':scope > summary').click();
  await expect(root).toHaveAttribute('open');
}

test('the hosted demo shows the sample Token Flow, Cost per Merged PR and Cycle Time vs Equivalent Cost', async ({ page }) => {
  await openDemoUsage(page);
  await expectSampleUsage(page);

  const flow = page.locator('#usageTokenFlow');
  await expect(flow.getByRole('heading', { name: 'Token flow', exact: true })).toBeVisible();
  // Claude Code reaches all four destinations, Codex all but the unlinked branch, Antigravity merged pull requests and main.
  await expect(visible(flow.locator('[data-usage-ribbon]'))).toHaveCount(9);
  for (const tool of ['Antigravity', 'Claude Code', 'Codex']) {
    await expect(visible(flow.locator('.usage-flow-source')).getByText(tool, { exact: true })).toBeVisible();
  }
  await expect(visible(flow.locator('.usage-flow-destination .usage-flow-label > span:first-child')))
    .toHaveText(['Merged PRs', 'In-flight PRs', 'Main / coordinator', 'Unlinked branches']);

  await pickUsageSubview(page, 'Delivery & PRs');
  await expect(view(page).getByRole('heading', { name: 'Cost per Merged PR', exact: true })).toBeVisible();
  await expectDrawn(page.locator('#usagePrCostScatter'));
  await expect(visible(page.locator('[data-usage-pr-dot]'))).toHaveCount(40);
  await expect(view(page).getByRole('heading', { name: 'Cycle Time vs Equivalent Cost', exact: true })).toBeVisible();
  await expectDrawn(page.locator('#usagePrCycleScatter'));
  await expect(visible(page.locator('[data-usage-pr-cycle-dot]'))).toHaveCount(40);

  // PR 301: input 0.6325615 + cache read 0.5936327 + cache write 0.653498125 + output 2.10477 = 3.984462325 dollars;
  // opened 12 May 20:21:00, merged 13 May 09:11:56, so 12 h 50 min 56 s = 12.8 hours.
  const name = '#301 NOVA-329 Reports export hangs on datasets over 10k rows: $3.98';
  await expect(view(page).getByRole('button', { name, exact: true })).toBeVisible();
  await expect(view(page).getByRole('button', { name: `${name}, 12.8h cycle time`, exact: true })).toBeVisible();
  await view(page).getByRole('button', { name: 'Inspect #301', exact: true }).click();
  const inspector = view(page).getByRole('region', { name: 'Pull request inspector' });
  const fact = (term: string) => inspector.locator('dl > div').filter({ has: page.getByText(term, { exact: true }) }).locator('dd');
  await expect(fact('Equivalent cost')).toHaveText('$3.98');
  await expect(fact('Cycle time')).toHaveText('12.8h');
  await expect(fact('Tools')).toHaveText('Claude Code');
  await expect(fact('Turns')).toHaveText('29');
});

test('the sample usage says it is made up and names its period and repository', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-31T12:00:00Z'));
  await openDemoUsage(page);
  await expectSampleUsage(page);

  for (const subview of ['Overview', 'Delivery & PRs', 'Activity & Details'] as const) {
    await pickUsageSubview(page, subview);
    await expect(page.locator('.usage-view-head').getByText('Sample', { exact: true })).toBeVisible();
    await expect(view(page).getByText(SAMPLE_NOTE, { exact: true })).toBeVisible();
    await expect(scopeLine(page, 'Dec 30', '2026')).toBeVisible();
  }
});

test("each tool pill shows that tool's own sample figures", async ({ page }) => {
  await openDemoUsage(page);
  await expectSampleUsage(page);
  await expect(page.locator('#usageToolPills').getByRole('button')).toHaveText(['All tools', 'Antigravity', 'Claude Code', 'Codex']);

  // Ends back on All tools, which the first pick left.
  for (const tool of [...TOOLS.slice(1), TOOLS[0]]) {
    await pickUsageTool(page, tool.name);
    await expect(page.locator('#usageToolPills').getByRole('button', { name: tool.name, exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expectSampleUsage(page, tool);
    await expect(tile(page, 'Cost per merged PR').locator('.kpi-context')).toContainText(`${tool.pullRequests} of 40 matched`);
  }
});

// What the demo must not offer. A control's name is matched from its start, because pull request titles hold words such as
// "export"; a line of text is matched whole where the word also has a plain use, such as the allowance's "Range Dec 1 to …".
const DESKTOP_CONTROL = /^(regenerate|export|delete|copy the telemetry|github|refresh|cancel pull request|range|more ranges|other ranges|from\b|repository|repositories|branch|compare|month|recording|pause|resume)/i;
const DESKTOP_TEXT = [/regenerate/i, /telemetry/i, /GitHub/, /refresh pull requests/i, /^export\b/i, /^delete\b/i, /^(range|branch|compare|month|other ranges)$/i, /^select a day/i];

async function expectNothingForDesktop(page: Page, where: string) {
  for (const role of ['button', 'link', 'combobox', 'checkbox', 'textbox', 'group'] as const) {
    await expect(visible(view(page).getByRole(role, { name: DESKTOP_CONTROL })), `${where}: ${role}`).toHaveCount(0);
  }
  await expect(visible(view(page).locator('a[href*="github.com"]')), where).toHaveCount(0);
  const shown = await view(page).evaluate((section) => ({
    lines: (section as HTMLElement).innerText.split('\n').map((line) => line.trim()).filter(Boolean),
    focusable: [...section.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]')]
      .filter((element) => element.checkVisibility({ visibilityProperty: true }) && !element.closest('[inert]'))
      .map((element) => (element.getAttribute('aria-label') ?? (element as HTMLInputElement).labels?.[0]?.textContent ?? element.textContent).trim()),
  }));
  expect(shown.lines.filter((line) => DESKTOP_TEXT.some((pattern) => pattern.test(line))), `${where}: visible text`).toEqual([]);
  expect(shown.focusable.filter((name) => DESKTOP_CONTROL.test(name)), `${where}: focusable`).toEqual([]);
}

test('the sample usage offers no control that needs the desktop app', async ({ page }) => {
  await openDemoUsage(page);
  await expectSampleUsage(page);

  for (const tool of TOOLS) {
    await pickUsageSubview(page, 'Overview');
    await pickUsageTool(page, tool.name);
    await expectSampleUsage(page, tool);
    const trend = page.locator('#usageCostTrend');
    await expect(trend.getByRole('group', { name: 'Cost trend period' }).getByRole('button')).toHaveText(['Day', 'Week']);
    await trend.getByRole('button', { name: 'Day', exact: true }).click();
    await openDisclosure(trend.locator('#usageCostData'));
    await expect(visible(trend.locator('tbody tr'))).toHaveCount(30);
    await expect(trend.locator('tbody').getByRole('button')).toHaveCount(0);
    if (tool.name === 'Claude Code') await expect(visible(view(page).getByText(NO_CLAUDE_ALLOWANCE)).first()).toBeVisible();
    await expectNothingForDesktop(page, `Overview, ${tool.name}`);

    await pickUsageSubview(page, 'Delivery & PRs');
    await expect(visible(page.locator('[data-usage-pr-dot]'))).toHaveCount(tool.pullRequests);
    await visible(view(page).getByRole('button', { name: /^Inspect #/ })).first().click();
    await expect(view(page).getByRole('button', { name: 'Close inspector' })).toBeVisible();
    await expectNothingForDesktop(page, `Delivery & PRs, ${tool.name}`);

    await pickUsageSubview(page, 'Activity & Details');
    await expect(visible(page.locator('#usageSessionTable tbody tr'))).toHaveCount(20);
    await expect(page.locator('#usageSessionTable tbody').getByRole('button')).toHaveCount(0);
    await expectNothingForDesktop(page, `Activity & Details, ${tool.name}`);
  }

  await pickUsageTool(page, 'All tools');
  await view(page).getByRole('button', { name: 'Pricing & data', exact: true }).click();
  const pricing = view(page).getByRole('dialog', { name: 'Pricing and data' });
  for (const name of ['Token and pricing notes', 'Price sources']) {
    await openDisclosure(pricing.locator('details').filter({ has: page.getByText(name, { exact: true }) }));
  }
  await expect(pricing.getByText('92.7%', { exact: true })).toBeVisible();   // the cache hit ratio, 0.92713… in the file
  await expectNothingForDesktop(page, 'Pricing & data');
});

test("the sample usage ends on the sample board's last day, whatever the date or time zone", async ({ browser }) => {
  // The file's days run to `asOf`, 10 June 2026, and the board's newest stamp is that day at 10:00. Each last day is `asOf`
  // plus the whole weeks since: 29, 29 (noon on 6 January in Auckland is still 5 January, 23:00 UTC) and 44.
  expect(SAMPLE.asOf).toBe('2026-06-10');
  const cases = [
    { timezoneId: 'Europe/London', now: '2026-12-31T12:00:00Z', lastDay: '2026-12-30', shown: 'Dec 30', firstShown: 'Dec 1' },
    { timezoneId: 'Pacific/Auckland', now: '2027-01-06T12:00:00+13:00', lastDay: '2026-12-30', shown: 'Dec 30', firstShown: 'Dec 1' },
    { timezoneId: 'America/Los_Angeles', now: '2027-04-15T12:00:00-07:00', lastDay: '2027-04-14', shown: 'Apr 14', firstShown: 'Mar 16' },
  ];
  // Pull requests merged on each of the period's 30 days, 12 May to 10 June in the file's own time.
  const mergedByDay = Array.from({ length: 30 }, (_, index) => {
    const day = new Date(Date.UTC(2026, 4, 12 + index)).toISOString().slice(0, 10);
    return String(SAMPLE.pullRequests.pullRequests.filter(({ mergedAt }) => mergedAt?.startsWith(day)).length);
  });
  expect(mergedByDay.reduce((sum, count) => sum + Number(count), 0)).toBe(40);

  for (const { timezoneId, now, lastDay, shown, firstShown } of cases) await test.step(timezoneId, async () => {
    const context = await browser.newContext({ timezoneId });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(now));
    await openDemoUsage(page);
    await expectSampleUsage(page);
    expect(await page.evaluate(() => JSON.stringify(state.rawRows).match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}/g)!.sort().at(-1)!.slice(0, 10))).toBe(lastDay);

    await expect(scopeLine(page, shown, lastDay.slice(0, 4))).toBeVisible();
    await openDisclosure(page.locator('#usageDailyData'));
    const rows = visible(page.locator('#usageDailyTable tbody tr'));
    await expect(rows).toHaveCount(30);
    await expect(rows.first().getByRole('rowheader')).toHaveText(firstShown);
    await expect(rows.last().getByRole('rowheader')).toHaveText(shown);
    // 10 June in the file: Claude Code 0.1544478 and Codex 0.1285228 dollars, no Antigravity Turn and no merge.
    await expect(rows.last().getByRole('cell')).toHaveText(['No Turns', '$0.1544', '$0.1285', '0']);
    await expect(rows.locator('td:last-child')).toHaveText(mergedByDay);
    await context.close();
  });
});

test('another board on the hosted demo shows no sample usage and offers the sample board', async ({ page }) => {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  // A same-origin page without the app, so storage is seeded once, before the app first loads.
  await page.goto(DEMO_ORIGIN + '/seed-storage');
  await page.evaluate((text) => {
    localStorage.setItem('flowDash.cachedCsv.v1', text);
    localStorage.setItem('flowDash.cachedCsv.name', 'saved-board.csv');
    localStorage.setItem('flowDash.cachedCsv.loadedAt', new Date().toISOString());
  }, fs.readFileSync(CONSTANT_CSV, 'utf8'));
  await page.goto(DEMO_ORIGIN);
  // The sample usage is on screen first, so it has something to leave behind.
  await openUsage(page);
  await expectSampleUsage(page);

  await ejectToStart(page);
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.locator('#fileStatus')).toContainText('saved-board.csv');
  await tabButton(page, 'Usage').click();
  await expect(view(page).getByText(OTHER_BOARD, { exact: true })).toBeVisible();
  await expect(visible(view(page).locator('.kpi, canvas, table, [data-usage-ribbon]'))).toHaveCount(0);
  expect(await view(page).innerText()).not.toMatch(/\$\d/);

  await view(page).getByRole('button', { name: 'Load the sample board', exact: true }).click();
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  await expectSampleUsage(page);
  await expect(view(page).getByText(OTHER_BOARD, { exact: true })).toHaveCount(0);
});

test('a sample usage file that is missing or malformed shows an error and a retry', async ({ page }) => {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  const without = (part: string) => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...SAMPLE, summary: { ...SAMPLE.summary, [part]: undefined } }) });
  const answers: [string, Parameters<Route['fulfill']>[0]][] = [
    ['missing', { status: 404, body: 'not found' }],
    ['a web page', { status: 200, contentType: 'text/html', body: '<!doctype html><title>Flowgauge</title><p>Not the sample.</p>' }],
    ['no tool summaries', without('toolSummaries')],
    ['no figures', without('figures')],   // only the view's own decoder reads these
  ];
  for (const [what, answer] of answers) await test.step(what, async () => {
    const fail = (route: Route) => route.fulfill(answer);
    await page.route(USAGE_URL, fail);
    await page.goto(DEMO_ORIGIN);
    await openUsage(page);
    await expect(failureText(page)).toBeVisible();
    await expect(visible(view(page).locator('.kpi, canvas, table, [data-usage-ribbon]'))).toHaveCount(0);

    await page.unroute(USAGE_URL, fail);
    await view(page).getByRole('button', { name: 'Try again', exact: true }).click();
    await expectSampleUsage(page);
    await expect(failureText(page)).toHaveCount(0);
  });
});

test('the sample usage survives leaving the tab and coming back', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  const fetched = page.waitForEvent('requestfinished', (request) => request.url() === USAGE_URL);
  await page.goto(DEMO_ORIGIN);
  await fetched;
  // The page fetched the file before Usage was opened, so opening it and returning to it need no other fetch.
  let laterRequests = 0;
  await page.route(USAGE_URL, (route) => {
    laterRequests += 1;
    return route.abort();
  });
  await openUsage(page);
  await expectSampleUsage(page);
  const figures = () => page.locator('#usageViewFigures, #usageTakeaway, #usageTokenFlow').evaluateAll((parts) => parts.map((part) => (part as HTMLElement).innerText));
  const before = await figures();

  await tabButton(page, 'Risk').click();
  await expect(view(page)).toBeHidden();
  await expect(page.locator('[data-tab-pane="risk"]').first()).toBeVisible();
  await tabButton(page, 'Usage').click();
  await expectSampleUsage(page);
  await expect(subviewButton(page, 'Overview')).toHaveAttribute('aria-pressed', 'true');
  expect(await figures()).toEqual(before);

  // Returning asks for the usage again, for the tool picked before leaving; the other tools come with that answer.
  const [, claudeCode, codex] = TOOLS;
  await pickUsageTool(page, claudeCode.name);
  await expectSampleUsage(page, claudeCode);
  await tabButton(page, 'Risk').click();
  await expect(view(page)).toBeHidden();
  await tabButton(page, 'Usage').click();
  await expectSampleUsage(page, claudeCode);
  await expect(page.locator('#usageToolPills').getByRole('button', { name: claudeCode.name, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await pickUsageTool(page, codex.name);
  await expectSampleUsage(page, codex);
  expect(laterRequests, 'requests for the sample usage after the first').toBe(0);
  expect(errors).toEqual([]);
});

test('the Sample marking stays in view while the sample scrolls, and only with the sample board', async ({ page }) => {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  // A same-origin page without the app, so storage is seeded once, before the app first loads.
  await page.goto(DEMO_ORIGIN + '/seed-storage');
  await page.evaluate((text) => {
    localStorage.setItem('flowDash.cachedCsv.v1', text);
    localStorage.setItem('flowDash.cachedCsv.name', 'saved-board.csv');
    localStorage.setItem('flowDash.cachedCsv.loadedAt', new Date().toISOString());
  }, fs.readFileSync(CONSTANT_CSV, 'utf8'));
  await page.goto(DEMO_ORIGIN);
  await openUsage(page);
  await expectSampleUsage(page);

  const chip = page.locator('header').getByText('Sample', { exact: true });
  // Scrolls `end` into view from the top of the page, then looks for the chip.
  const expectChipInViewAt = async (end: Locator, where: string) => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await end.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await expect.poll(() => page.evaluate(() => window.scrollY), `${where}: the page scrolled`).toBeGreaterThan(0);
    await expect(chip, where).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${where}: sideways scroll`).toBeLessThanOrEqual(0);
  };
  for (const [width, height] of [[1280, 900], [390, 844], [320, 700]]) await test.step(`${width} by ${height}`, async () => {
    await page.setViewportSize({ width, height });
    await tabButton(page, 'Usage').click();
    await pickUsageSubview(page, 'Delivery & PRs');
    await expectChipInViewAt(visible(page.locator('#usagePullRequestTable tbody tr')).last(), `Delivery & PRs at ${width}`);

    await tabButton(page, 'Coach').click();
    // The last answer of the sample conversation.
    await expectChipInViewAt(page.locator('#coachPane').getByText(/^Start with NOVA-426 and NOVA-425\./), `Coach at ${width}`);
  });

  await ejectToStart(page);
  await expect(chip, 'the start screen').toBeHidden();
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.locator('#fileStatus')).toContainText('saved-board.csv');
  await expect(chip, 'another board').toBeHidden();
});
