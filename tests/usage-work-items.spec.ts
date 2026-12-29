import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML, githubProjectScript, installUsageStub, usageCallsOf, showUsageTab, leaveUsageTab, ejectToStart, loadRepositoryBoard, pickUsageRepo, pickUsageSubview, pickUsageRange, type UsageScript } from './_helpers';
import { openPricing } from './_usage-view';

const FIXTURE = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'work-items.jsonl'), 'utf8');

// The Project loads through the GitHub tab as a user loads it; READ is the fixture's `expected` read, the
// bytes github_project_fetch hands the page. Today is fixed, as in usage-view.spec.ts.
const READ = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'github-projects-current.json'), 'utf8')).expected;
const PROJECT_URL = 'https://github.com/orgs/flowgauge-labs/projects/7';
const XSS_FIXTURE = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'xss.jsonl'), 'utf8');
const TODAY = new Date('2026-09-14T12:00:00-07:00');
async function openUsage(page: Page, usageText: string, withProject: boolean, read = READ, usageScript: UsageScript = {}) {
  await installUsageStub(page, {
    usage_extent: { store: usageText },
    github_session_status: { ok: { connected: true, login: 'octocat', expiresInS: 7200, expired: false } },
    ...githubProjectScript(read),
    ...usageScript,
  });
  await page.clock.setFixedTime(TODAY);
  // The reload starts at the start screen: the desktop app reopens the last board and the last tab, Usage included.
  if (page.url().startsWith('file://')) await page.evaluate(() => { localStorage.removeItem('flowgauge.liveRestore.last'); localStorage.removeItem('flowDash.activeTab'); });
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  if (withProject) {
    await page.getByRole('tab', { name: 'GitHub' }).click();
    await page.locator('#githubProjectUrl').fill(PROJECT_URL);
    await page.locator('#githubProjectLoad').click();
    await expect(page.locator('body')).toHaveClass(/has-data/);
  }
  if (!withProject) await loadRepositoryBoard(page);
  await showUsageTab(page);
  await pickUsageSubview(page, 'Delivery & PRs');
  await expect(page.locator('#usagePrCostCard')).toBeVisible();
}

// The loaded board's repository is picked as Usage opens (see the seeding case); these cases read All repositories.
async function openUsageAll(...args: Parameters<typeof openUsage>) {
  await openUsage(...args);
  await pickUsageRepo(args[0], 'All repositories');
  await expect(args[0].locator('#usageView')).not.toHaveAttribute('aria-busy', 'true');
}

test.describe('Usage with a loaded board (desktop)', () => {
  test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

  test('Jira CSV requests all start types and keeps Project comparison unavailable', async ({ page }) => {
    const jiraUsage = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'jira-keys.jsonl'), 'utf8');
    await installUsageStub(page, { usage_read: { text: jiraUsage } });
    await page.clock.setFixedTime(TODAY);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('#fileInput').setInputFiles(path.resolve(__dirname, '..', 'fixtures', 'jira_tiny_no_tis.csv'));
    await expect(page.locator('body')).toHaveClass(/has-data/);
    await showUsageTab(page);
    await pickUsageRange(page, '30d');
    await page.locator('#usageCompare').selectOption('previous');
    expect(await usageCallsOf(page, 'usage_summary')).toContainEqual(expect.objectContaining({
      query: expect.objectContaining({ workItems: expect.objectContaining({ source: 'jira', startType: null }) }),
    }));
    const needsProject = 'Needs a GitHub Project with Status history. Connect one from the start screen, then open Usage.';
    for (const label of ['Delivered work items per day', 'Equivalent cost ÷ items delivered', 'Turns ÷ items delivered']) {
      const row = page.locator('#usageComparison tr').filter({ has: page.getByRole('rowheader', { name: label, exact: true }) });
      await expect(row.locator('td')).toHaveText([needsProject, needsProject]);
    }
  });

  test('leaving Usage with no work items returns to the board source choices', async ({ page }) => {
    await openUsage(page, FIXTURE, false);
    await ejectToStart(page);
    await expect(page.locator('#uploadCsvBtn')).toBeVisible();
    await page.locator('#connectSourceTabGithub').click();
    await expect(page.locator('#githubProjectLoad')).toBeVisible();
    await page.locator('#connectSourceTabJira').click();
    await expect(page.getByRole('heading', { name: 'Connect to Jira' })).toBeVisible();
  });

  test('GitHub rows without Project context never use Jira matching', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await leaveUsageTab(page);
    await page.evaluate(() => { state.githubProject = null; });
    await showUsageTab(page);
    await expect.poll(async () => (await usageCallsOf(page, 'usage_summary')).at(-1)).toMatchObject({ query: { workItems: null } });
  });

  // new behaviour: Usage opens on the loaded board's one repository when the usage file records it. READ's issues all live
  // in flowgauge-labs/flow-metrics-dashboard, which work-items.jsonl records and xss.jsonl does not; the clone moves one
  // issue to flowgauge-labs/unrecorded, so that board names two repositories. The recorded spelling may differ in case from the board's.
  test('Usage opens scoped to the loaded board.s repository, and to All repositories when the board names none or several', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    const scope = () => page.evaluate(() => (state.usage.repo === USAGE_FILTER_ALL ? 'All repositories' : state.usage.repo));
    await openUsage(page, FIXTURE, true);
    await expect.poll(scope).toBe('github.com/flowgauge-labs/flow-metrics-dashboard');

    await openUsage(page, XSS_FIXTURE, true);
    await expect.poll(scope).toBe('All repositories');

    const twoRepositories = structuredClone(READ);
    const moved = twoRepositories.items.find((item: { issue?: { repository?: string } }) => item.issue?.repository === 'flowgauge-labs/flow-metrics-dashboard');
    Object.assign(moved.issue, { repository: 'flowgauge-labs/unrecorded', repositoryId: 'R_u' });
    await openUsage(page, FIXTURE, true, twoRepositories);
    await expect.poll(scope).toBe('All repositories');

    const mixedCase = 'github.com/Flowgauge-Labs/Flow-Metrics-Dashboard';
    await openUsage(page, FIXTURE.replaceAll('github.com/flowgauge-labs/flow-metrics-dashboard', mixedCase), true);
    await expect.poll(scope).toBe(mixedCase);
    await expect(page.locator('#usageRepo')).toHaveText(mixedCase);
    expect(errors).toEqual([]);
  });

  test('hostile names in the repository picker render as literal text', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await openUsageAll(page, XSS_FIXTURE, true);
    await page.locator('#usageRepo').click();
    const labels = await page.locator('#usageRepoPanel button').allTextContents();
    expect(labels.filter(name => name.includes('<img')).sort()).toEqual([
      '"><img id=xss-repository-attr src=x onerror=window.__xss=1>',
      '<img id=xss-repository src=x onerror=window.__xss=1>',
    ].sort());
    await expect(page.locator('#usageRepoPanel img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
    expect(errors).toEqual([]);
  });
});
const FRAME_ORDER = ['#usageViewControls', '#usageSubnav', '#usageViewFigures .usage-tiles'];
const FRAME_HEADING = ['H2', 'Claude Code, Codex and Antigravity usage'];
const SUBVIEWS = [
  { name: 'Overview' as const,
    order: [...FRAME_ORDER, '#usageTakeaway', '#usageTokenFlow', '#usageDaily', '#usageAllowance', '#usageCostTrend'],
    headings: [FRAME_HEADING, ['H3', 'Token flow'], ['H3', 'Daily cost and merged PRs'], ['H3', 'Weekly subscription allowance'], ['H3', 'Cost trend']],
    regions: ['#usageViewControls', '#usageSubnav', '#usageViewFigures', '#usageTakeaway', '#usageTokenFlow', '#usageDaily', '#usageAllowance', '#usageCostTrend'],
    // With no GitHub read the takeaway holds no button, so it is no stop; Token flow's recovery button, the daily chart's switch and the allowance are.
    stops: [0, 1, 2, 4, 5, 6] },
  { name: 'Delivery & PRs' as const,
    order: [...FRAME_ORDER, '#usagePrCostCard', '#usageRepositoryCard'],
    headings: [FRAME_HEADING, ['H3', 'Cost per Merged PR'], ['H4', 'Cycle Time vs Equivalent Cost'], ['H3', 'Merged Pull Requests']],
    regions: ['#usageViewControls', '#usageSubnav', '#usageViewFigures', '#usagePrCostCard', '#usageRepositoryCard'],
    stops: [0, 1, 2, 3] },
  { name: 'Activity & Details' as const,
    order: [...FRAME_ORDER, '#usageActivityTop', '#usageSessionCard'],
    headings: [FRAME_HEADING, ['H3', 'Weekday × Hour Activity'], ['H3', 'Cost by model'], ['H3', 'Largest sessions']],
    regions: ['#usageViewControls', '#usageSubnav', '#usageViewFigures', '#usageActivityTop', '#usageSessionCard'],
    stops: [0, 1, 2, 3, 4] },
];
// Every section the order lists can sit in some sub-view, so each pick is also checked to show only its own.
const EVERY_SECTION = [...new Set(SUBVIEWS.flatMap(({ order }) => order))];

for (const width of [1280, 390]) {
  test(`at ${width}px each Usage sub-view reads its sections in order, and Tab follows that order`, async ({ page }) => {
    const [header, ...turns] = FIXTURE.trimEnd().split('\n');
    const withAllowance = [header.replace('"schema":1', '"schema":2'), ...turns, JSON.stringify({
      kind: 'weeklyAllowance', runtime: 'codex', timestamp: '2026-09-12T10:00:00Z', usedPercent: 100, resetsAtSeconds: null,
    })].join('\n');
    await openUsageAll(page, withAllowance, true);
    await page.setViewportSize({ width, height: 844 });
    // The tiles run four across at desktop width and one at phone width, so the width under test is the one measured.
    await expect(page.locator('#usageViewFigures .usage-tiles')).toHaveCSS('grid-template-columns', width === 1280 ? /^\S+( \S+){3}$/ : /^\S+$/);
    const pricingReached: string[] = [];
    for (const { name, order, headings, regions, stops: expectedStops } of SUBVIEWS) {
      await pickUsageSubview(page, name);
      await expect.poll(() => page.evaluate((selectors) => selectors
        .flatMap((selector) => {
          const element = document.querySelector(selector);
          return element && element.getClientRects().length > 0 ? [{ selector, top: element.getBoundingClientRect().top + window.scrollY }] : [];
        })
        .sort((a, b) => a.top - b.top)
        .map((entry) => entry.selector), EVERY_SECTION), name).toEqual(order);
      expect(await page.locator('#usageView').evaluate((view) => [...view.querySelectorAll('h2, h3, h4')]
        .filter((heading) => heading.getClientRects().length > 0)
        .map((heading) => [heading.tagName, heading.textContent!.trim()])), name).toEqual(headings);
      // Close sits in the header now, so the walk starts at the view's title, where the open view puts focus.
      await page.locator('#usageViewTitle').focus();
      const stops: number[] = [];
      for (let press = 0; press < 200; press++) {
        await page.keyboard.press('Tab');
        const stop = await page.evaluate((regionSelectors) => ({
          inView: !!document.activeElement?.closest('#usageView'),
          region: regionSelectors.findIndex((selector) => document.activeElement?.closest(selector)),
          pricing: document.activeElement?.id === 'usagePricingBtn',
        }), regions);
        if (!stop.inView) break;
        stops.push(stop.region);
        if (stop.pricing) pricingReached.push(name);
      }
      expect(stops, name).not.toContain(-1);
      expect(stops, name).toEqual([...stops].sort((a, b) => a - b));
      expect([...new Set(stops)], name).toEqual(expect.arrayContaining(expectedStops));
    }
    // The Pricing & data button is a Tab stop of the sub-nav in every sub-view.
    expect(pricingReached).toEqual(SUBVIEWS.map(({ name }) => name));
  });
}

// The top figures are four tiles on the tiles' own ladder: four across at 1280px, two at 1100px and one column at
// 560px.
test('the top figures run four, two and one across', async ({ page }) => {
  await openUsageAll(page, FIXTURE, true);
  const top = page.locator('#usageViewFigures .usage-tiles');
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(top).toHaveCSS('grid-template-columns', /^\S+( \S+){3}$/);
  await page.setViewportSize({ width: 1100, height: 844 });
  await expect(top).toHaveCSS('grid-template-columns', /^\S+ \S+$/);
  await page.setViewportSize({ width: 560, height: 844 });
  await expect(top).toHaveCSS('grid-template-columns', /^\S+$/);
});

// ── EVERYTHING STAYS REACHABLE ───────────────────────────────────────────────────────
// The hand inventory of the page: each figure, chart and table is on screen, or one
// click, selection or opened disclosure away.
test('every figure, chart and table stays reachable with a board loaded', async ({ page }) => {
  await openUsageAll(page, FIXTURE, true);
  const view = page.locator('#usageView');
  for (const label of ['Equivalent cost', 'Recorded tokens', 'Turns']) {
    await expect(view.locator('#usageViewFigures .kpi-label', { hasText: label })).toBeVisible();
  }
  await expect(view.locator('#usageViewFigures .usage-average-cost')).toBeVisible();
  await pickUsageSubview(page, 'Overview');
  await expect(view.locator('#usageCostTrendChart')).toBeVisible();
  await pickUsageSubview(page, 'Activity & Details');
  for (const selector of ['.usage-heatmap', '#usageCostByModel', '#usageSessionCard']) await expect(view.locator(selector)).toBeVisible();
  await pickUsageSubview(page, 'Overview');
  await view.locator('#usageCostData > summary').click();
  await expect(view.locator('#usagePeriodTable')).toBeVisible();
  await pickUsageSubview(page, 'Activity & Details');
  await openPricing(page, '#usageTokenNotes');
  for (const summary of ['#usagePriceSources > summary', '#usageTelemetry details > summary']) {
    await view.locator(summary).click();
  }
  for (const selector of ['#usageTokenNotes', '#usageViewSource', '#usageTelemetrySnippet']) {
    await expect(view.locator(selector), selector).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await page.locator('#usageCompare').selectOption('previous');
  await expect(view.locator('#usageComparison')).toBeVisible();
  await pickUsageRepo(page, 'github.com/flowgauge-labs/flow-metrics-dashboard');
  await pickUsageSubview(page, 'Delivery & PRs');
  await expect(view.locator('#usagePullRequestTable')).toBeVisible();
});

// The cost trend switch shares the period toggle's look and nothing of its behaviour: Throughput keeps its own period.
test('a Usage chart switch leaves the Throughput period alone', async ({ page }) => {
  await openUsageAll(page, FIXTURE, true);
  const throughput = page.locator('.period-toggle[aria-label="Throughput period"] button[aria-pressed="true"]');
  const cost = page.locator('#usageCostPeriodSwitch');
  await expect(throughput).toHaveText('Week');
  await pickUsageSubview(page, 'Overview');
  await cost.getByRole('button', { name: 'Week' }).click();
  await expect(cost.getByRole('button', { name: 'Week' })).toHaveAttribute('aria-pressed', 'true');
  await expect(throughput).toHaveText('Week');
  await cost.getByRole('button', { name: 'Day' }).click();
  await expect(cost.getByRole('button', { name: 'Day' })).toHaveAttribute('aria-pressed', 'true');
  await expect(throughput).toHaveText('Week');
  await cost.getByRole('button', { name: 'Month' }).click();
  await page.evaluate(() => syncControlsFromState());
  await expect(cost.getByRole('button', { name: 'Month' })).toHaveAttribute('aria-pressed', 'true');
  await expect(cost.getByRole('button', { name: 'Week' })).toHaveAttribute('aria-pressed', 'false');
  await expect(throughput).toHaveText('Week');
});
