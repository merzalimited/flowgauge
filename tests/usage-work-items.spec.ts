import { test, expect, type Locator, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML, figure, githubProjectScript, installUsageStub, usageCallsOf, showUsageTab, leaveUsageTab, pickUsageRepo, pickUsageSubview, pickUsageRange, pickUsageTool, expectUsageScope, type UsageScript } from './_helpers';

// THE JOIN BETWEEN USAGE TURNS AND PROJECT WORK ITEMS: the reference engine's join (tests/_usage-reference-engine.js),
// which the Rust summary matches, is pinned in scripts/lib/usage-join.test.mjs. The cases here drive the Usage view's
// "Per delivered work item" card (src/script/01g-usage-results.js) through its Range, Tool and Repository selects, and
// usageWorkItemLines. Every expected figure is hand-derived below from the fixture, never read back from the
// implementation.
//
// fixtures/usage-view/work-items.jsonl, R = github.com/flowgauge-labs/flow-metrics-dashboard. No cache, so
// tokens processed = input + output. Timestamps are 10:00 to 15:00 UTC, 03:00 to 08:00 the same day in
// America/Los_Angeles (UTC-7 in August and September).
//   j1312a 09-01 CC    1,000/100 = 1,100  branch job/1312                       -> #1312
//   j1312b 09-02 CC      500/50  =   550  folder .claude/worktrees/job-1312     -> #1312
//   j1312c 08-01 CC      200/20  =   220  branch job/1312 (folder /jobs/1312)   -> #1312, outside 30d
//   j1315  09-03 CC      300/30  =   330  folder /home/test/jobs/1315, branch main -> #1315
//   j1311  09-04 Codex   400/40  =   440  branch job/1311                       -> #1311
//   p1301  09-05 CC      100/10  =   110  branch job/1301                       -> #1301, on the Project, not delivered
//   n1     09-06 CC    1,000/100 = 1,100  branch main, repository root          -> line (c), no number
//   n2     09-07 CC      100/10  =   110  branch job/9999                       -> line (c), not in the Project
//   o1     09-08 Codex   100/10  =   110  github.com/other/repo, branch job/1312 -> line (b) other/repo
//   o2     09-09 CC      100/10  =   110  github.com/other/repo                 -> line (b) other/repo
//   u1     09-10 CC      100/10  =   110  repository null, branch job/1312      -> line (b) Unattributed
//   h1..h6 09-11 CC  6 x 100/10  =   660  job/01312, JOB/1312, "job/1312 ", job/__proto__, folder
//                                         job-1312-old, folder "/home/test/jobs/1312/" -> line (c)
//
// Project (fixtures/github-projects-current.json `expected`): issues 1220, 650 and 1301..1316 except 1313,
// all in R. Delivered, with the delivery instant tallied by the case 'a Project card is delivered at its first
// move into Done, else at its close date' in tests/github-projects.spec.ts (each is the
// same calendar day in Los Angeles): #1303 08-10 15:00Z, #1305 08-12 09:00Z, #1307 07-15 09:00Z (close),
// #1309 08-15 09:00Z, #1311 08-17 12:00Z (close), #1312 08-19 11:00Z, #1315 08-22 09:00Z (close).
// Today 2026-09-14: 30d is 08-16..09-14, cohort {1311, 1312, 1315}; 7d is 09-08..09-14, cohort empty.
//
// Per item, any date, filters applied:
//   all tools   #1312 = 1,100 + 550 + 220 = 1,870, #1315 = 330, #1311 = 440
//   cost        #1312 = 1,700 in x $5/M + 170 out x $25/M = 0.0085 + 0.00425 = $0.01275
//               #1315 =   300 x 5 + 30 x 25 = 0.0015 + 0.00075 = $0.00225
//               #1311 (gpt-5.5, 5 / 30)  400 x 5 + 40 x 30 = 0.002 + 0.0012 = $0.0032
//
// Selections (Turns / tokens processed):
//   30d all      16 / 4,730 (j1312c out). (a) j1312a, j1312b, j1315, j1311, p1301 = 5 / 2,530, not delivered
//                p1301 = 1 / 110; (b) o1, o2, u1 = 3 / 330 (other/repo 2 / 220, Unattributed 1 / 110);
//                (c) n1, n2, h1..h6 = 8 / 1,870. 2,530 + 330 + 1,870 = 4,730. Coverage 3 of 3.
//   30d Claude   no j1311, o1: 14 / 4,180. (a) 4 / 2,090, not delivered 1 / 110; (b) o2, u1 = 2 / 220;
//                (c) 8 / 1,870. 2,090 + 220 + 1,870 = 4,180. Per item #1312 1,870, #1315 330: 2 of 3.
//   30d Codex    j1311, o1: 2 / 550. (a) 1 / 440; (b) 1 / 110; (c) 0 / 0. Per item #1311 440: 1 of 3.
//   30d other    o1, o2: 2 / 220, all (b). No joined Turn passes the filter: 0 of 3.
//   All time     17 / 4,950. (a) 6 / 2,750 (j1312c joins); (b) 3 / 330; (c) 8 / 1,870. Cohort all 7
//                delivered: 3 of 7; a delivered item whose key has no issue number is an eighth, never joined.
//   7d           o1, o2, u1, h1..h6: 9 / 990. (a) 0 / 0; (b) 3 / 330; (c) 6 / 660. Cohort empty: 0 of 0.
//
// The card. Figures are over the k cohort items with usage: tokens per item is the mean of the per-item
// tokens, cost per item the mean of the per-item costs; percentiles interpolate at idx = p/100 x (k - 1)
// over the sorted per-item tokens and need k >= 3. Coverage k / n below 30% withholds the figures, below 60%
// prepends the caveat. Each line's share is of the selection's tokens processed, to one decimal place by
// largest remainder, so the three shown shares sum to exactly 100.0%; a repository under line (b) splits
// line (b)'s shown tenths the same way, by largest remainder, so the repository rows always sum to line (b)
// as shown. The work-items note states the undelivered Turns and their tokens.
//   30d all      tokens (1,870 + 330 + 440) / 3 = 880; cost (0.01275 + 0.00225 + 0.0032) / 3 = 0.0060667
//                -> $0.0061. Sorted [330, 440, 1,870]: p50 idx 1 = 440; p85 idx 1.7 = 440 + 0.7 x 1,430
//                = 1,441; p95 idx 1.9 = 440 + 0.9 x 1,430 = 1,727. Shares of 4,730: 2,530 -> 53.49 = 53.5%,
//                330 -> 6.98 = 7.0% (70 tenths), 1,870 -> 39.53 = 39.5% (sum 100.0); note "(of which 1 Turn,
//                110 tokens on items not delivered)". Line (b)'s 220:110 split 70 tenths 46.67 / 23.33,
//                floors 46 + 23 = 69, the spare tenth to the larger remainder (.67): other/repo 47 = 4.7%,
//                Unattributed 23 = 2.3%. 3 of 3 = 100%, no caveat.
//   30d Claude   (1,870 + 330) / 2 = 1,100; (0.01275 + 0.00225) / 2 = $0.0075; k = 2, percentiles withheld.
//                Shares of 4,180: 2,090 -> 50.0%, 220 -> 5.26 = 5.3% (53 tenths), 1,870 -> 44.74 = 44.7%;
//                note as above. Line (b)'s 110:110 split 53 tenths 26.5 / 26.5, floors 26 + 26 = 52, the
//                spare tenth to the first in rank order on the tie (usageRanked orders github.com/other/repo
//                before Unattributed, and the sort is stable): other/repo 27 = 2.7%, Unattributed 26 = 2.6%.
//                2 of 3 = 67%, no caveat.
//   30d Codex    440 / 1 = 440, $0.0032; k = 1, percentiles withheld; 1 of 3 = 33%: caveat. Shares of 550:
//                440 -> 80.0%, 110 -> 20.0%, 0 -> 0.0%; no Turn not delivered, no note; other/repo 20.0%.
//   30d other    0 of 3 = 0%, below 30%: no figure, the repository filter is named. Shares of 220: 0.0%,
//                100.0%, 0.0%; other/repo 100.0%.
//   All time     the same three items: 880, $0.0061, the same percentiles; 3 of 7 = 43%: caveat. Shares of
//                4,950: 2,750 -> 55.556, 330 -> 6.667 (67 tenths), 1,870 -> 37.778. Rounded half up they
//                would read 55.6 + 6.7 + 37.8 = 100.1; largest remainder takes the tenths 555 + 66 + 377 =
//                998 and gives the two spare tenths to the largest remainders (.78, then .67): 55.5% / 6.7%
//                / 37.8% = 100.0%; note as above. Line (b)'s 220:110 split 67 tenths 44.67 / 22.33, floors
//                44 + 22 = 66, the spare tenth to the larger remainder (.67): other/repo 45 = 4.5%,
//                Unattributed 22 = 2.2%.
//   7d           cohort empty: no figure, the lines still render. Shares of 990: 0 -> 0.0%, 330 -> 33.3%,
//                660 -> 66.7%; no note. Other/repo 220 -> 22.2%, Unattributed 110 -> 11.1%.
//   From 09-13   no Turn on or after 09-13: the view's own no-usage message.
//   xss.jsonl    two Turns on 09-10 whose repositories are hostile markup: both on line (b), 0 of 3.

const FIXTURE = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'work-items.jsonl'), 'utf8');

test.describe('usage joined to Project work items', () => {
  test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
  });

  test('usageWorkItemLines pluralises the no-work-item label once projectRepositories is more than one', async ({ page }) => {
    const labels = await page.evaluate(() => {
      const lines = { workItems: { ...usageTally(), sessions: 0, workingDirectories: 0 }, notDelivered: { ...usageTally(), sessions: 0, workingDirectories: 0 }, otherRepositories: { ...usageTally(), sessions: 0, workingDirectories: 0 }, byOtherRepository: new Map(), noWorkItem: { ...usageTally(), sessions: 0, workingDirectories: 0 } };
      return {
        one: String(usageWorkItemLines(lines, 1, 'github', 'Usage in this selection, inside the range', '')),
        two: String(usageWorkItemLines(lines, 2, 'github', 'Usage in this selection, inside the range', '')),
      };
    });
    expect(labels.one).toContain('This Project’s repository, no work item');
    expect(labels.two).toContain('This Project’s repositories, no work item');
  });

  test('a repository whose Turns record no tokens shows 0.0% under a 0.0% Other repositories line, never NaN', async ({ page }) => {
    const html = await page.evaluate(() => {
      const workItems = { ...usageTally(), sessions: 0, workingDirectories: 0 };
      workItems.turns = 1;
      workItems.tokens.output = 100;
      const zeroRepo = { ...usageTally(), sessions: 0, workingDirectories: 0 };
      zeroRepo.turns = 1;
      const otherRepositories = { ...usageTally(), sessions: 0, workingDirectories: 0 };
      otherRepositories.turns = 1;
      const byOtherRepository = new Map([['github.com/zero/repo', zeroRepo]]);
      const lines = { workItems, notDelivered: { ...usageTally(), sessions: 0, workingDirectories: 0 }, otherRepositories, byOtherRepository, noWorkItem: { ...usageTally(), sessions: 0, workingDirectories: 0 } };
      return String(usageWorkItemLines(lines, 1, 'github', 'Usage in this selection, inside the range', ''));
    });
    expect(html).not.toContain('NaN');
    const rows = await page.evaluate((markup) => {
      const doc = new DOMParser().parseFromString(markup, 'text/html');
      return [...doc.querySelectorAll('tr')].map((tr) => [...tr.children].map((cell) => cell.textContent!.replace(/\s+/g, ' ').trim()));
    }, html);
    const otherRepositoriesRow = rows.find((r) => r[0] === 'Other repositories')!;
    const zeroRepoRow = rows.find((r) => r[0] === 'github.com/zero/repo')!;
    expect(otherRepositoriesRow[3]).toBe('0.0%');
    expect(zeroRepoRow[3]).toBe('0.0%');
  });

  test('usageMeanCost averages whole nanodollars and keeps the mean\'s fraction to display', async ({ page }) => {
    expect(await page.evaluate(() => [
      usageMeanCost([1000000000.125]),
      usageMeanCost([0.0015, 0.0015, 0.00225]),
      usageMeanCost([11258999068.426239]),
    ])).toEqual([1000000000.125, 0.00175, 11258999068.426239]);
    // 10 nanodollars over 21 items stays a positive cost, and a mean a hair under a midpoint rounds down.
    expect(await page.evaluate(() => [
      usageFormatCost(usageMeanCost([0.00000001, ...Array(20).fill(0)])),
      usageFormatCost(usageMeanCost([1.00499999, ...Array(20).fill(1.005)])),
      usageFormatCost(usageMeanCost([0.00174999, ...Array(20).fill(0.00175)])),
    ])).toEqual(['< $0.0001', '$1.00', '$0.0017']);
  });
});

// ── THE "PER DELIVERED WORK ITEM" CARD IN THE USAGE VIEW ─────────────────────────────────────────
// The Project loads through the GitHub tab as a user loads it; READ is the fixture's `expected` read, the
// bytes github_project_fetch hands the page. Today is fixed, as in usage-view.spec.ts.
const READ = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'github-projects-current.json'), 'utf8')).expected;
const PROJECT_URL = 'https://github.com/orgs/flowgauge-labs/projects/7';
const XSS_FIXTURE = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'xss.jsonl'), 'utf8');
const TODAY = new Date('2026-09-14T12:00:00-07:00');
// A lower-bound figure's text: its marker, announced "At least", then the figure.
const AL = 'At least ≥';
// The one line the Work section shows when no Jira board or GitHub Project is loaded.
const NO_BOARD_LINE = 'To see usage per work item and parent item, upload a Jira CSV, connect Jira or load a GitHub Project from the start screen, then open Usage.';

const card = (page: Page) => page.locator('#usageView .card').filter({ has: page.locator('.card-title', { hasText: 'Per delivered work item' }) });
const cardTile = (page: Page, label: string) => card(page).locator('.kpi').filter({ has: page.locator('.kpi-label', { hasText: label }) });
const coverage = (page: Page) => card(page).locator('#usageWorkItemCoverage');
// Each line row as [label, Turns, tokens processed, share], whitespace collapsed.
const lineRows = (page: Page) => card(page).locator('table tbody tr').evaluateAll((trs) =>
  trs.map((tr) => [...tr.children].map((cell) => cell.textContent!.replace(/\s+/g, ' ').trim())));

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
  await showUsageTab(page);
  await pickUsageSubview(page, 'Delivery & PRs');
  await expect(withProject ? card(page) : page.locator('#usageNoBoard')).toBeVisible();
}

// The loaded board's repository is picked as Usage opens (see the seeding case); these cases read All repositories.
async function openUsageAll(...args: Parameters<typeof openUsage>) {
  await openUsage(...args);
  await pickUsageRepo(args[0], 'All repositories');
  await expect(args[0].locator('#usageView')).not.toHaveAttribute('aria-busy', 'true');
}

const CYCLE_COST_TITLE = 'Cycle Time vs. equivalent AI cost';
const cycleCostPlot = (page: Page) => card(page).getByRole('region', { name: CYCLE_COST_TITLE, exact: true });
const cycleCostDetail = (page: Page) => cycleCostPlot(page).locator('#usageWorkItemCycleCostDetail');
const cycleCostList = (page: Page) => cycleCostPlot(page).getByRole('button', { name: `List items in ${CYCLE_COST_TITLE}` });

async function cycleCostPoints(canvas: Locator) {
  await expect(canvas).toBeVisible();
  return canvas.evaluate((node) => {
    const chart = Chart.getChart(node as HTMLCanvasElement)!;
    const box = chart.canvas.getBoundingClientRect();
    return chart.data.datasets.flatMap(({ data }, datasetIndex) => data.map((point, index) => {
      const { x, y } = point as { x: number; y: number };
      const mark = chart.getDatasetMeta(datasetIndex).data[index];
      const { backgroundColor: fill } = mark.options as { backgroundColor?: string };
      return { x, y, fill, center: { x: box.left + mark.x, y: box.top + mark.y } };
    }));
  });
}

test.describe('the Per delivered work item card (desktop)', () => {
  test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

  test('30 days, all tools: 880 tokens and $0.0061 per item, 3 of 3, p85 1,441 with p50 440 and p95 1,727, lines 53.5 / 7.0 / 39.5%', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await expectUsageScope(page, { range: '30d' });
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('3 of 3');
    await expect(coverage(page)).toHaveCount(0);
    // Four tiles fill the row, outside the table's scrolling wrap, and the table sits below them with a gap.
    await expect(card(page).locator('.usage-tiles > .kpi')).toHaveCount(4);
    await expect(card(page).locator('.usage-table-wrap .kpi')).toHaveCount(0);
    await expect(card(page).locator('.usage-table-wrap table')).toHaveCount(1);
    const tilesBottom = (await card(page).locator('.usage-tiles').boundingBox())!;
    const wrapTop = (await card(page).locator('.usage-table-wrap').boundingBox())!;
    expect(wrapTop.y).toBeGreaterThan(tilesBottom.y + tilesBottom.height);
    await expect(cardTile(page, 'Tokens per delivered item').locator('.kpi-value')).toHaveText('880');
    await expect(cardTile(page, 'Equivalent cost per delivered item').locator('.usage-cost-amount')).toHaveText('$0.0061');
    await expect(cardTile(page, 'Equivalent cost per delivered item')).toContainText('Equivalent list-price API cost, not what you pay');
    const percentilesTile = cardTile(page, 'Tokens per item, 85th percentile');
    await expect(percentilesTile.locator('.kpi-value')).toHaveText('1,441');
    await expect(percentilesTile.locator('.kpi-context')).toHaveText('p50 440 · p95 1,727 · Tokens processed per delivered item with usage');
    expect(await lineRows(page)).toEqual([
      ['Work items in this Project (of which 1 Turn, 110 tokens on items not delivered)', '5', '2,530', '53.5%'],
      ['Other repositories', '3', '330', '7.0%'],
      ['github.com/other/repo', '2', '220', '4.7%'],
      ['Unattributed', '1', '110', '2.3%'],
      ['This Project’s repository, no work item', '8', '1,870', '39.5%'],
    ]);
  });

  // j1312a's output unrecorded: its 100 output tokens are a placeholder, left out of tokens and cost. #1312 =
  // 1,000 + 550 + 220 = 1,770 tokens and 1,700 in x $5/M + 70 out x $25/M = 0.0085 + 0.00175 = $0.01025.
  // Tokens per item (1,770 + 330 + 440) / 3 = 846.67 -> 847; cost (0.01025 + 0.00225 + 0.0032) / 3 = 0.0052333
  // -> $0.0052. Sorted [330, 440, 1,770]: p50 440; p85 440 + 0.7 x 1,330 = 1,371; p95 440 + 0.9 x 1,330 = 1,637.
  // The work-items line is 2,530 - 100 = 2,430; no other line holds j1312a.
  test('30 days, all tools, one unrecorded Turn: every token and cost figure it feeds is marked a lower bound and the card explains why', async ({ page }) => {
    const unrecorded = FIXTURE.split('\n').map((line) => (line.includes('"turnId":"j1312a"') ? line.replace('"outputRecorded":true', '"outputRecorded":false') : line)).join('\n');
    expect(unrecorded).not.toBe(FIXTURE);
    await openUsageAll(page, unrecorded, true);
    const costNote = 'Output not recorded on 1 Turn; this cost is a lower bound.';
    const tokensNote = 'Output not recorded on 1 Turn; token figures are lower bounds.';
    const tokensTile = cardTile(page, 'Tokens per delivered item');
    await expect(tokensTile.locator('.kpi-value')).toHaveText(AL + '847');
    await expect(tokensTile.locator('.kpi-context')).toContainText(tokensNote);
    const costTile = cardTile(page, 'Equivalent cost per delivered item');
    await expect(costTile.locator('.usage-cost-amount')).toHaveText('$0.0052');
    await expect(costTile.locator('.usage-lower-bound')).toHaveCount(1);
    await expect(costTile).toContainText(costNote);
    const percentilesTile = cardTile(page, 'Tokens per item, 85th percentile');
    await expect(percentilesTile.locator('.kpi-value')).toHaveText(AL + '1,371');
    await expect(percentilesTile.locator('.kpi-context')).toContainText('p50 440 · p95 1,637 · Tokens processed per delivered item with usage');
    await expect(percentilesTile.locator('.kpi-context')).toContainText(tokensNote);
    // Each line's Tokens processed cell, marker included.
    const tokenCells = await card(page).locator('table tbody tr').evaluateAll((trs) => trs.map((tr) => tr.children[2].textContent!.replace(/\s+/g, ' ').trim()));
    expect(tokenCells).toEqual([AL + '2,430', '330', '220', '110', '1,870']);
    const reasons = card(page).locator('caption .usage-reasons');
    await expect(reasons).toContainText('Output not recorded on some Turns');
    await expect(reasons).not.toContainText('Cache fields');
    await expect(reasons).not.toContainText('Unpriced Turns');
  });

  test('30 days, Claude Code: 2 of 3 have usage, and the percentiles are withheld below 3 items, never zero', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await pickUsageTool(page, 'Claude Code');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('2 of 3');
    await expect(coverage(page)).toHaveCount(0);
    await expect(cardTile(page, 'Tokens per delivered item').locator('.kpi-value')).toHaveText('1,100');
    await expect(cardTile(page, 'Equivalent cost per delivered item').locator('.usage-cost-amount')).toHaveText('$0.0075');
    const percentilesTile = cardTile(page, 'Tokens per item, 85th percentile');
    await expect(percentilesTile.locator('.kpi-value')).toHaveText('Unavailable');
    await expect(percentilesTile).toContainText('Percentiles need at least 3 delivered items with usage; 2 have.');
    await expect(percentilesTile).not.toContainText('p50');
    expect(await lineRows(page)).toEqual([
      ['Work items in this Project (of which 1 Turn, 110 tokens on items not delivered)', '4', '2,090', '50.0%'],
      ['Other repositories', '2', '220', '5.3%'],
      ['github.com/other/repo', '1', '110', '2.7%'],
      ['Unattributed', '1', '110', '2.6%'],
      ['This Project’s repository, no work item', '8', '1,870', '44.7%'],
    ]);
  });

  test('30 days, Codex: 1 of 3 renders the figure under the under-60% caveat', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await pickUsageTool(page, 'Codex');
    await expect(coverage(page)).toHaveText('Under 60% coverage: the figure comes from a minority of delivered items.');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('1 of 3');
    await expect(cardTile(page, 'Tokens per delivered item').locator('.kpi-value')).toHaveText('440');
    await expect(cardTile(page, 'Equivalent cost per delivered item').locator('.usage-cost-amount')).toHaveText('$0.0032');
    await expect(cardTile(page, 'Tokens per item, 85th percentile').locator('.kpi-value')).toHaveText('Unavailable');
    await expect(cardTile(page, 'Tokens per item, 85th percentile')).toContainText('Percentiles need at least 3 delivered items with usage; 1 have.');
    expect(await lineRows(page)).toEqual([
      ['Work items in this Project', '1', '440', '80.0%'],
      ['Other repositories', '1', '110', '20.0%'],
      ['github.com/other/repo', '1', '110', '20.0%'],
      ['This Project’s repository, no work item', '0', '0', '0.0%'],
    ]);
  });

  test('30 days, repository other/repo: below 30% coverage no figure shows and the repository filter is named', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await pickUsageRepo(page, 'github.com/other/repo');
    await expect(coverage(page)).toHaveText(
      '0 of 3 delivered items have usage in this selection; the figure needs at least 30%. Clear the repository filter or widen the range.');
    await expect(card(page).locator('.kpi')).toHaveCount(0);
    expect(await lineRows(page)).toEqual([
      ['Work items in this Project', '0', '0', '0.0%'],
      ['Other repositories', '2', '220', '100.0%'],
      ['github.com/other/repo', '2', '220', '100.0%'],
      ['This Project’s repository, no work item', '0', '0', '0.0%'],
    ]);
  });

  // Three Turns on 09-08: w 2,497,000 + 1,000 = 2,498,000 (job/1312), o 900 + 100 = 1,000 (other/repo), n 900 + 100
  // = 1,000 (no work item). Total 2,500,000, so the exact tenths are 999.2 / 0.4 / 0.4 and the floors 999 / 0 / 0.
  // The one spare tenth goes to the first of the two equal largest remainders (.4), the Other repositories line:
  // 999 / 1 / 0 and the child takes that one tenth. Yet o and n are each 0.04% of the total, so the three lines that
  // hold only 1,000 tokens (Other repositories, its child and the no work item line) read "< 0.1%", never "0.1%"
  // or "0.0%".
  test('a tiny positive share on any work-item line reads under a tenth of a percent, never none or a tenth', async ({ page }) => {
    const turn = (id: string, n: number, branch: string, workingDirectory: string, repository: string, inputTokens: number, outputTokens: number) => JSON.stringify({
      kind: 'turn', runtime: 'claude-code', turnId: id, sessionId: `00000032-0000-4000-8000-00000000000${n}`,
      timestamp: '2026-09-08T10:00:00.000Z', model: 'claude-opus-5', inputTokens, outputTokens, outputRecorded: true,
      outputSource: 'transcript', cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheWriteTokens: null,
      thinkingTokens: null, thread: 'main', agentType: null, workingDirectory, branch, repository, repositoryRule: 'remote',
    });
    const usageText = [
      '{"kind":"header","schema":1,"displayName":null}',
      turn('w', 1, 'job/1312', '/home/test/app/.claude/worktrees/job-1312', 'github.com/flowgauge-labs/flow-metrics-dashboard', 2497000, 1000),
      turn('o', 2, 'main', '/home/test/app', 'github.com/other/repo', 900, 100),
      turn('n', 3, 'main', '/home/test/app', 'github.com/flowgauge-labs/flow-metrics-dashboard', 900, 100),
    ].join('\n');
    await openUsageAll(page, usageText, true);
    expect(await lineRows(page)).toEqual([
      ['Work items in this Project', '1', '2,498,000', '99.9%'],
      ['Other repositories', '1', '1,000', '< 0.1%'],
      ['github.com/other/repo', '1', '1,000', '< 0.1%'],
      ['This Project’s repository, no work item', '1', '1,000', '< 0.1%'],
    ]);
  });

  test('all time: 3 of 7 renders under the caveat, and the repository rows sum to the Other repositories line', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await pickUsageRange(page, 'All time');
    await expect(coverage(page)).toHaveText('Under 60% coverage: the figure comes from a minority of delivered items.');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('3 of 7');
    await expect(cardTile(page, 'Tokens per delivered item').locator('.kpi-value')).toHaveText('880');
    await expect(cardTile(page, 'Equivalent cost per delivered item').locator('.usage-cost-amount')).toHaveText('$0.0061');
    const percentilesTile = cardTile(page, 'Tokens per item, 85th percentile');
    await expect(percentilesTile.locator('.kpi-value')).toHaveText('1,441');
    await expect(percentilesTile.locator('.kpi-context')).toHaveText('p50 440 · p95 1,727 · Tokens processed per delivered item with usage');
    expect(await lineRows(page)).toEqual([
      ['Work items in this Project (of which 1 Turn, 110 tokens on items not delivered)', '6', '2,750', '55.5%'],
      ['Other repositories', '3', '330', '6.7%'],
      ['github.com/other/repo', '2', '220', '4.5%'],
      ['Unattributed', '1', '110', '2.2%'],
      ['This Project’s repository, no work item', '8', '1,870', '37.8%'],
    ]);
  });

  // #1303 is delivered (08-10) and no fixture Turn names it, so as a parent item it moves only the cohort:
  // all time, 7 delivered with 3 joined (#1311, #1312, #1315) is 3 of 6 without #1303 and 3 of 7 with it.
  test('the delivered-item cohort leaves parent items out by default and takes them back with the toggle', async ({ page }) => {
    const read = structuredClone(READ);
    read.items.find((item: { issue?: { number: number } }) => item.issue?.number === 1303).issue.subIssueCount = 2;
    await openUsageAll(page, FIXTURE, true, read);
    await pickUsageRange(page, 'All time');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('3 of 6');
    await leaveUsageTab(page);
    await page.evaluate(() => { (window as any).openFiltersDrawer(); });
    await page.locator('#excludeContainersToggle').setChecked(false);
    await page.evaluate(() => { (window as any).closeFiltersDrawer(); });
    await showUsageTab(page);
    await pickUsageRange(page, 'All time');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('3 of 7');
  });

  // #1315 is delivered (08-22, inside 30d) and named by one Turn, j1315 (330 tokens). As a parent item it leaves
  // the cohort, 2 of 2 (#1311, #1312), while j1315 stays on the work items line, 5 / 2,530, and joins p1301 in
  // the not-delivered note: 2 Turns, 110 + 330 = 440 tokens. The no work item line stays 8 / 1,870. Unticked,
  // the card is the stock 30 days, all tools card: 3 of 3, note 1 Turn, 110 tokens.
  test('Turns on a parent item stay on the Project\'s work items line', async ({ page }) => {
    const read = structuredClone(READ);
    read.items.find((item: { issue?: { number: number } }) => item.issue?.number === 1315).issue.subIssueCount = 2;
    await openUsageAll(page, FIXTURE, true, read);
    await expectUsageScope(page, { range: '30d' });
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('2 of 2');
    const on = await lineRows(page);
    expect([on[0], on[4]]).toEqual([
      ['Work items in this Project (of which 2 Turns, 440 tokens on items not delivered)', '5', '2,530', '53.5%'],
      ['This Project’s repository, no work item', '8', '1,870', '39.5%'],
    ]);
    await leaveUsageTab(page);
    await page.evaluate(() => { (window as any).openFiltersDrawer(); });
    await page.locator('#excludeContainersToggle').setChecked(false);
    await page.evaluate(() => { (window as any).closeFiltersDrawer(); });
    await showUsageTab(page);
    await pickUsageRange(page, '30d');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('3 of 3');
    const off = await lineRows(page);
    expect([off[0], off[4]]).toEqual([
      ['Work items in this Project (of which 1 Turn, 110 tokens on items not delivered)', '5', '2,530', '53.5%'],
      ['This Project’s repository, no work item', '8', '1,870', '39.5%'],
    ]);
  });

  test('7 days: no delivery in range shows the no-completions message and next action, the lines still render', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await pickUsageRange(page, '7d');
    await expect(coverage(page)).toHaveText('No work items delivered in this range. Widen the range or pick All time.');
    await expect(card(page).locator('.kpi')).toHaveCount(0);
    expect(await lineRows(page)).toEqual([
      ['Work items in this Project', '0', '0', '0.0%'],
      ['Other repositories', '3', '330', '33.3%'],
      ['github.com/other/repo', '2', '220', '22.2%'],
      ['Unattributed', '1', '110', '11.1%'],
      ['This Project’s repository, no work item', '6', '660', '66.7%'],
    ]);
  });

  test('from 09-13: a range with no Turns shows the view\'s own no-usage message in the card', async ({ page }) => {
    await openUsageAll(page, FIXTURE, true);
    await pickUsageRange(page, 'From a date');
    await page.locator('#usageFrom').fill('2026-09-13');
    await expect(card(page).locator('.card-body')).toHaveText('No usage recorded in this range. Widen the range or pick All time.');
    await expect(card(page).locator('.kpi, table')).toHaveCount(0);
  });

  test('start type lens keeps selected and all-route delivered coverage', async ({ page }) => {
    const [header, ...turns] = FIXTURE.trimEnd().split('\n');
    const lifetimeTurn = turns.find((line) => JSON.parse(line).turnId === 'j1312c');
    expect(lifetimeTurn).toBeDefined();
    await openUsageAll(page, FIXTURE, true, READ, {
      usage_extent: [{ store: FIXTURE }, { store: [header, lifetimeTurn].join('\n') + '\n' }],
    });
    const usage = page.locator('#usageView');
    const work = card(page);
    const startType = work.getByRole('combobox', { name: 'Start type', exact: true }).and(work.locator('select'));
    const selected = startType.locator('option:checked');
    const matched = cardTile(page, 'Delivered items with usage').locator('.kpi-value');
    const tokens = cardTile(page, 'Tokens per delivered item').locator('.kpi-value');
    const cost = cardTile(page, 'Equivalent cost per delivered item').locator('.usage-cost-amount');
    await expectUsageScope(page, { range: '30d' });
    await expect(matched).toHaveText('3 of 3');
    await expect(startType).toBeVisible();
    await expect(startType.locator('option')).toHaveText(['All start types', 'Desktop app', 'Launcher', 'Terminal', 'Unattributed']);
    await expect(selected).toHaveText('All start types');
    const allRouteLines = await lineRows(page);
    expect(allRouteLines).toHaveLength(5);

    await startType.focus();
    await startType.selectOption({ label: 'Launcher' });
    await expect(work.getByText('The range selects delivered items. Matched Turns may be from any date.', { exact: true })).toBeVisible();
    await expect(work).toContainText(figure('1 of 3 delivered items have Launcher usage · 3 of 3 have usage across all start types'));
    // #1312's two Launcher Turns include Aug 1: 700 input and 70 output tokens at $5/$25 per million.
    // The exact sum is 5,250,000 nanodollars, $0.00525, which rounds up at four decimal places.
    await expect(tokens).toHaveText('770');
    await expect(cost).toHaveText('$0.0053');
    await expect(startType).toBeFocused();
    await expect(work.getByText('Usage in this range across all start types', { exact: true })).toBeVisible();
    expect(await lineRows(page)).toEqual(allRouteLines);

    const plot = cycleCostPlot(page);
    const plotCoverage = plot.locator('#usageWorkItemCycleCostCoverage');
    await expect(plotCoverage).toContainText(figure('1 of 3'));
    await expect(plotCoverage).toContainText('Launcher');
    const list = cycleCostList(page);
    await list.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'List items in ' + CYCLE_COST_TITLE });
    const items = dialog.getByRole('button', { name: /#\d+/ });
    const item = items.filter({ hasText: /#1312\b/ });
    await expect(items).toHaveCount(1);
    await expect(item).toContainText(figure('$0.0053'));
    await item.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(list).toBeFocused();
    const detail = cycleCostDetail(page);
    await expect(detail).toContainText(/#1312\b/);
    await expect(detail.getByText('770', { exact: true })).toBeVisible();
    await expect(detail.locator('.usage-cost-amount')).toHaveText('$0.0053');

    await startType.press('ArrowDown');
    await expect(selected).toHaveText('Terminal');
    await expect(work).toContainText(figure('1 of 3 delivered items have Terminal usage · 3 of 3 have usage across all start types'));
    await expect(startType).toBeFocused();
    await pickUsageTool(page, 'Claude Code');
    await expect(work).toContainText(figure('0 of 3 delivered items have Terminal usage · 2 of 3 have usage across all start types'));
    await expect(startType).toBeEnabled();
    await expect(selected).toHaveText('Terminal');

    await leaveUsageTab(page);
    await showUsageTab(page);
    await expect(selected).toHaveText('Terminal');
    await expectUsageScope(page, { tool: 'Claude Code' });
    await pickUsageTool(page, 'All tools');
    await startType.selectOption({ label: 'All start types' });
    await expect(selected).toHaveText('All start types');
    await pickUsageRange(page, 'From a date');
    await page.locator('#usageFrom').fill('2026-08-19');
    await startType.selectOption({ label: 'Launcher' });

    // The empty selection paints four cards valued "No usage", each with the next action as its context.
    await expect(usage.locator('#usageViewFigures .kpi-value')).toHaveText(Array(4).fill('No usage'));
    await expect(usage.locator('#usageViewFigures .kpi-context')).toHaveText(Array(4).fill('No usage recorded in this range. Widen the range or pick All time.'));
    const heading = page.getByRole('heading', { name: 'How sessions were started', exact: true });
    await pickUsageSubview(page, 'Activity & Details');
    await expect(heading).toBeVisible();
    await expect(usage.locator('#usageBreakdownsSection .card').filter({ has: heading }).locator('.usage-rank-row')).toHaveCount(0);
    // The Aug 19–Sep 14 cohort is #1312 and #1315. Only #1312 has a Turn, on Aug 1.
    await expect(work).toContainText(figure('1 of 2 delivered items have Launcher usage · 1 of 2 have usage across all start types'));
    await expect(tokens).toHaveText('220');
    await expect(cost).toHaveText('$0.0015');
  });

  test('plots filtered lifetime work item cost and inspects coincident items', async ({ page }) => {
    const project = structuredClone(READ);
    const source = project.items.find((item: { issue?: { number: number } }) => item.issue?.number === 1312);
    const target = project.items.find((item: { issue?: { number: number } }) => item.issue?.number === 1316);
    const hostileTitle = '<img id=usage-plot-injected src=x>';
    const targetTitle = 'Trim the coach prompts';
    project.items[project.items.indexOf(target)] = {
      ...source,
      id: target.id,
      issue: { ...source.issue, id: target.issue.id, number: 1316, title: targetTitle },
    };
    source.issue.title = hostileTitle;

    const [header, ...lines] = FIXTURE.trim().split('\n');
    const originalTurns = new Map(lines.map((line) => {
      const turn = JSON.parse(line);
      return [turn.turnId as string, turn];
    }));
    const turn = (from: string, date: string, overrides = {}) =>
      JSON.stringify({ ...originalTurns.get(from), timestamp: `2026-${date}T10:00:00.000Z`, ...overrides });
    const noPrice = { model: 'fixture-no-price-model' };
    const usage = [
      header,
      turn('j1312a', '08-03'),
      turn('j1312c', '08-20', { branch: null }),
      turn('j1312a', '08-03', { turnId: 'j1316a', branch: 'job/1316', workingDirectory: '/home/test/app/.claude/worktrees/job-1316' }),
      turn('j1312c', '08-20', { turnId: 'j1316c', branch: null, workingDirectory: '/home/test/jobs/1316' }),
      turn('j1311', '08-04', noPrice),
      turn('j1311', '08-04', { ...noPrice, turnId: 'j1312-unpriced', branch: 'job/1312' }),
      turn('j1315', '08-05'),
      turn('o1', '09-08'),
      turn('o2', '09-09'),
    ].join('\n');
    await openUsageAll(page, usage, true, project);
    await expectUsageScope(page, { range: '30d' });
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('4 of 4');
    const plot = cycleCostPlot(page);
    await expect(plot.getByRole('heading', { name: CYCLE_COST_TITLE, level: 5 })).toBeVisible();
    await expect(plot).toContainText(figure('2 of 4 delivered items plotted'));
    await expect(plot).toContainText(figure('1 wholly unpriced'));
    await expect(plot).toContainText(figure('1 without Cycle Time'));
    await expect(plot).toContainText(/hollow.*lower bound/i);

    // Aug 15 09:00Z through Aug 19 11:00Z is 98 hours. Separately, the two
    // priced Turns cost $0.0075 before the range and $0.0015 after delivery.
    const canvas = plot.locator('canvas');
    const points = await cycleCostPoints(canvas);
    expect(points).toHaveLength(2);
    expect(points[0].x).toBeCloseTo(98 / 24, 10);
    expect(points[0].y).toBeCloseTo(0.009, 10);
    expect(points[1]).toMatchObject({ x: points[0].x, y: points[0].y, center: points[0].center });
    expect(points[0].fill).toBeDefined();
    expect(points[1].fill).toBeDefined();
    expect(points[0].fill).not.toBe(points[1].fill);

    const detail = cycleCostDetail(page);
    const amount = detail.locator('.usage-cost-amount');
    const lowerBound = detail.locator('.usage-cost-line .usage-lower-bound');
    await expect(detail).toContainText(/#1312\b/);
    await expect(detail).toContainText(hostileTitle);
    await expect(detail.locator('#usage-plot-injected')).toHaveCount(0);
    await expect(detail.getByText('4.08 days', { exact: true })).toBeVisible();
    await expect(amount).toHaveText('$0.009');
    await expect(lowerBound).toBeVisible();
    await expect(detail.getByText('1,760', { exact: true })).toBeVisible();
    await expect(detail).toContainText('Claude Code');
    await expect(detail).toContainText('Codex');

    const list = cycleCostList(page);
    await list.click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /Trim the coach prompts/ }) });
    await expect(dialog).toBeVisible();
    const hostileRow = dialog.getByRole('button', { name: /#1312\b/ });
    await expect(hostileRow).toContainText(hostileTitle);
    await expect(hostileRow.locator('#usage-plot-injected')).toHaveCount(0);
    const coincidentRow = dialog.getByRole('button', { name: /Trim the coach prompts/ });
    await coincidentRow.focus();
    await expect(coincidentRow).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(list).toBeFocused();
    await expect(detail).toContainText(/#1316\b/);
    await expect(detail).toContainText(targetTitle);
    await expect(detail.getByText('4.08 days', { exact: true })).toBeVisible();
    await expect(amount).toHaveText('$0.009');
    await expect(lowerBound).toHaveCount(0);
    await expect(detail.getByText('1,320', { exact: true })).toBeVisible();
    await expect(detail).toContainText('Claude Code');
    await expect(detail).not.toContainText('Codex');

    await canvas.scrollIntoViewIfNeeded();
    const { center } = (await cycleCostPoints(canvas))[0];
    await page.mouse.click(center.x, center.y);
    await expect(detail).toContainText(/#1312\b/);
    await expect(lowerBound).toBeVisible();

    await pickUsageTool(page, 'Claude Code');
    await expect(detail).toContainText(/#1312\b/);
    await expect(amount).toHaveText('$0.009');
    await expect(lowerBound).toHaveCount(0);
    await expect(detail.getByText('1,320', { exact: true })).toBeVisible();
    const branch = page.locator('#usageBranch');
    await pickUsageRange(page, 'All time');
    await branch.selectOption({ label: 'job/1312' });
    await expect(coverage(page)).toHaveText('1 of 8 delivered items have usage in this selection; the figure needs at least 30%. Clear the branch filter or widen the range.');
    await expect(plot).toContainText(figure('1 of 8 delivered items plotted'));
    await expect(amount).toHaveText('$0.0075');
    await expect(detail.getByText('1,100', { exact: true })).toBeVisible();
    await pickUsageRange(page, '30d');
    await expect(branch).toHaveValue('job/1312');
    await expect(card(page).locator('#usageWorkItems')).toContainText('No usage recorded for this branch in this range. Clear the filter or widen the range.');
    await expect(plot).toContainText(figure('1 of 4 delivered items plotted'));
    await expect(amount).toHaveText('$0.0075');
    await expect(detail.getByText('1,100', { exact: true })).toBeVisible();
    await expect(plot.getByText('The date range selects delivered items. Matched usage can come from any date.', { exact: true })).toBeVisible();

    await pickUsageRange(page, 'All time');
    await branch.selectOption({ index: 0 });
    await pickUsageRepo(page, 'github.com/other/repo');
    await expect(plot).toContainText(figure('0 of 8 delivered items plotted'));
    await expect(plot).toContainText(figure('8 without matched usage'));
    await expect(plot).toContainText(/clear the repository filter/i);
    await expect(canvas).toBeHidden();
    await pickUsageRange(page, '7d');
    await expect(plot).toContainText(figure('0 of 0 delivered items plotted'));
    await expect(plot).toContainText(/widen the range/i);
  });

  test('withholds an inexact recorded token total in the work item plot', async ({ page }) => {
    const [header, first] = FIXTURE.split('\n');
    const turn = JSON.stringify({ ...JSON.parse(first), inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 2 });
    await openUsageAll(page, [header, turn].join('\n'), true);
    const plot = cycleCostPlot(page);
    await expect(plot).toContainText(figure('1 of 3 delivered items plotted'));
    await expect(plot.locator('canvas')).toBeVisible();
    const detail = cycleCostDetail(page);
    await expect(detail).toContainText(/#1312\b/);
    // 9,007,199,254,740,991 + 2 is 9,007,199,254,740,993, beyond safe integer precision.
    await expect(detail.getByText('Recorded token total is too large to show exactly', { exact: true })).toBeVisible();
    await expect(detail).not.toContainText('9,007,199,254,740,992');
  });

  test('keeps work item list focus while an unrelated pull request read completes', async ({ page }) => {
    const nameWithOwner = 'flowgauge-labs/flow-metrics-dashboard';
    const repository = { id: 'R_APP', installationId: 101, nameWithOwner, isPrivate: true, isArchived: false, hasIssues: false };
    await openUsageAll(page, FIXTURE, true, READ, {
      github_repositories: { ok: [repository] },
      github_usage_pull_requests: { err: { kind: 'network-error' }, hold: true },
    });
    await pickUsageRepo(page, `github.com/${nameWithOwner}`);
    const status = page.locator('#usagePrStatus');
    await page.getByRole('button', { name: 'Refresh pull requests', exact: true }).click();
    await expect.poll(() => usageCallsOf(page, 'github_usage_pull_requests')).toHaveLength(1);
    await expect(status).toContainText('Reading pull requests');
    const list = cycleCostList(page);
    await list.click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /Harden the token refresh/ }) });
    const item = dialog.getByRole('button', { name: /Harden the token refresh/ });
    await expect(dialog).toBeVisible();
    await item.focus();
    await expect(item).toBeFocused();
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
    await expect(status).toContainText('PR matching unavailable. Retry.');
    await expect(dialog).toBeVisible();
    await expect(item).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(list).toBeFocused();
    await expect(cycleCostDetail(page)).toContainText('Harden the token refresh');
  });

  test('rounds work item minimum costs down in the detail list and tooltip', async ({ page }) => {
    const [header, first] = FIXTURE.split('\n');
    const priced = { ...JSON.parse(first), model: 'claude-haiku-4-5-20251001', inputTokens: 100, outputTokens: 15 };
    const unpriced = { ...priced, turnId: 'j1312a-no-price', model: 'fixture-no-price-model', inputTokens: 0, outputTokens: 0 };
    await openUsageAll(page, [header, JSON.stringify(priced), JSON.stringify(unpriced)].join('\n'), true);
    const plot = cycleCostPlot(page);
    await expect(plot).toContainText(figure('1 of 3 delivered items plotted'));
    const canvas = plot.locator('canvas');
    await canvas.scrollIntoViewIfNeeded();
    const points = await cycleCostPoints(canvas);
    expect(points).toHaveLength(1);
    // 100 input at $1 per million and 15 output at $5 per million is $0.000175.
    expect(points[0].y).toBeCloseTo(0.000175, 12);
    const detail = cycleCostDetail(page);
    await expect(detail).toContainText(/#1312\b/);
    await expect(detail.locator('.usage-cost-line .usage-lower-bound')).toBeVisible();
    await expect(detail.locator('.usage-cost-amount')).toHaveText('$0.0001');

    const { center } = points[0];
    await page.mouse.move(center.x, center.y);
    await expect.poll(() => canvas.evaluate((node) => {
      const chart = Chart.getChart(node as HTMLCanvasElement) as MountedChart & { tooltip?: { body?: { lines: string[] }[] } };
      return chart.tooltip?.body?.flatMap(({ lines }) => lines).join(' ') ?? '';
    })).toMatch(figure('At least $0.0001'));

    await cycleCostList(page).click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /Harden the token refresh/ }) });
    await expect(dialog.getByRole('button', { name: /Harden the token refresh/ })).toContainText(figure('At least $0.0001'));
  });

  test('plots genuine zero and withholds unusable Jira evidence', async ({ page }) => {
    const [header, first, second] = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'jira-keys.jsonl'), 'utf8').split('\n');
    const firstTurn = JSON.stringify({ ...JSON.parse(first), inputTokens: 0, outputTokens: 0 });
    const corrupt = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'corrupt.jsonl'), 'utf8');
    const validUsage = { text: [header, firstTurn, second].join('\n') };
    await installUsageStub(page, { usage_read: [validUsage, validUsage, { text: corrupt }] });
    await page.clock.setFixedTime(TODAY);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });

    const rows = [
      ['Earlier duplicate', 'TINY-1', '172800000', '691200000'],
      ['Authoritative zero', 'TINY-1', '864000000', '0'],
      ['Unreadable duration', 'TINY-2', '9'.repeat(400), '86400000'],
      ['No matching usage', 'TINY-3', '432000000', '432000000'],
    ];
    const loadJira = async (withTimeInStatus: boolean) => {
      const fields = 'Summary,Issue key,Issue id,Issue Type,Status,Project key,Project name,Priority,Resolution,Assignee,Reporter,Created,Updated,Resolved,Labels,Status Category,Status Category Changed';
      const lines = rows.map(([title, key, todo, active], index) => {
        const row = `${title},${key},3000${index + 1},Story,Done,TINY,Tiny Project,Medium,Done,Person 1,Person 1,2026-05-01 09:00,2026-05-11 09:00,2026-05-11 09:00,,Done,2026-05-11 09:00`;
        return withTimeInStatus ? `${row},1_*:*_1_*:*_${todo}_*|*_3_*:*_1_*:*_${active}` : row;
      });
      const csv = [withTimeInStatus ? `${fields},Custom field ([CHART] Time in Status)` : fields, ...lines].join('\n');
      await page.locator('#fileInput').setInputFiles({ name: 'cycle-cost.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
      await expect.poll(() => page.evaluate(() => state.rows.map((row) => [row.summary, Object.hasOwn(row.timeInStatus, '1')])))
        .toEqual(rows.map(([title]) => [title, withTimeInStatus]));
      await expect(page.locator('body')).toHaveClass(/has-data/);
      await showUsageTab(page);
      await pickUsageRange(page, 'All time');
      await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('2 of 4');
    };
    await loadJira(true);
    const plot = cycleCostPlot(page);
    await pickUsageSubview(page, 'Delivery & PRs');
    await expect(plot.getByRole('heading', { name: CYCLE_COST_TITLE, level: 5 })).toBeVisible();
    await expect(plot).toContainText(figure('1 of 4 delivered items plotted'));
    await expect(plot).toContainText(figure('2 without matched usage'));
    await expect(plot).toContainText(figure('1 without Cycle Time'));
    const canvas = plot.locator('canvas');
    const points = await cycleCostPoints(canvas);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ x: 0, y: 0 });

    const detail = cycleCostDetail(page);
    const list = cycleCostList(page);
    await expect(detail).toContainText('TINY-1');
    await expect(detail).toContainText('Authoritative zero');
    await expect(detail).not.toContainText('Earlier duplicate');
    await expect(detail.getByText('0.00 days', { exact: true })).toBeVisible();
    await expect(detail.locator('.usage-cost-amount')).toHaveText('$0.00');
    await expect(detail.getByText('0', { exact: true })).toBeVisible();
    await list.click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /Authoritative zero/ }) });
    await expect(dialog.getByRole('button', { name: /TINY-1/ })).toHaveCount(1);
    await expect(dialog).not.toContainText('Earlier duplicate');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await loadJira(false);
    await expect(plot).toContainText(figure('0 of 4 delivered items plotted'));
    await expect(plot).toContainText(figure('2 without matched usage'));
    await expect(plot).toContainText(figure('2 without Cycle Time'));
    await expect(plot).toContainText(/re-export.*time in status/i);
    await expect(canvas).toBeHidden();
    await expect(list).toBeHidden();
    await expect(detail).not.toContainText('Authoritative zero');
    await leaveUsageTab(page);
    await showUsageTab(page);
    await expect(page.locator('#usageView')).toContainText('The old usage file could not be read');
    await expect(canvas).toBeHidden();
    await expect(list).toBeHidden();
    await expect(plot).toHaveCount(0);
  });

  test('Jira CSV joins usage into two honest groups and keeps comparison unavailable', async ({ page }) => {
    const jiraUsage = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'jira-keys.jsonl'), 'utf8');
    const limitation = 'Branch names are a matching convention, not verified Jira links. Repeated copies of one key count once; branches with different keys stay unjoined, including keys outside this board. Identical keys on different Jira sites cannot be distinguished; use the Repository filter to narrow the usage.';
    await installUsageStub(page, { usage_read: { text: jiraUsage } });
    await page.clock.setFixedTime(TODAY);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('#fileInput').setInputFiles(path.resolve(__dirname, '..', 'fixtures', 'jira_tiny_no_tis.csv'));
    await expect(page.locator('body')).toHaveClass(/has-data/);
    await showUsageTab(page);
    await expect(card(page).locator('.card-subtitle')).toHaveText('Usage matched to loaded work items by one uppercase Jira key in the branch name.');
    await expect(coverage(page)).toHaveText('No work items delivered in this range. Widen the range or pick All time.');
    await expect(card(page)).toContainText(limitation);
    await pickUsageRange(page, 'All time');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('3 of 3');
    await expect(cardTile(page, 'Tokens per delivered item').locator('.kpi-value')).toHaveText('257');
    // The three items cost exactly $0.0015, $0.0015 and $0.00225; their mean in nanodollars is
    // 1,750,000, $0.00175, which rounds up at four decimal places.
    await expect(cardTile(page, 'Equivalent cost per delivered item').locator('.usage-cost-amount')).toHaveText('$0.0018');
    await expect(cardTile(page, 'Tokens per item, 85th percentile').locator('.kpi-value')).toHaveText('297');
    await expect(cardTile(page, 'Tokens per item, 85th percentile').locator('.kpi-context')).toHaveText('p50 220 · p95 319 · Tokens processed per delivered item with usage');
    expect(await lineRows(page)).toEqual([
      ['Matched usage for loaded work items (of which 1 Turn, 110 tokens on items not delivered)', '5', '880', '61.5%'],
      ['Not joined to a loaded work item', '5', '550', '38.5%'],
      ['github.com/example/app', '3', '330', '23.1%'],
      ['<img id=xss-jira-repo src=x onerror=window.__jiraXss=1>', '1', '110', '7.7%'],
      ['Unattributed', '1', '110', '7.7%'],
    ]);
    await expect(card(page)).toContainText(limitation);
    await expect(card(page).locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __jiraXss?: unknown }).__jiraXss)).toBeUndefined();
    await pickUsageRepo(page, 'Unattributed');
    await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('1 of 3');
    await expect(cardTile(page, 'Tokens per delivered item').locator('.kpi-value')).toHaveText('330');
    expect(await lineRows(page)).toEqual([
      ['Matched usage for loaded work items', '1', '330', '75.0%'],
      ['Not joined to a loaded work item', '1', '110', '25.0%'],
      ['Unattributed', '1', '110', '25.0%'],
    ]);
    await pickUsageRepo(page, 'All repositories');
    await page.locator('#usageBranch').selectOption({ label: 'TINY-1-OTHER-5' });
    await expect(coverage(page)).toHaveText('0 of 3 delivered items have usage in this selection; the figure needs at least 30%. Clear the branch filter or widen the range.');
    await expect(card(page).locator('.kpi')).toHaveCount(0);
    await expect(card(page)).toContainText(limitation);
    expect(await lineRows(page)).toEqual([
      ['Matched usage for loaded work items', '0', '0', '0.0%'],
      ['Not joined to a loaded work item', '1', '110', '100.0%'],
      ['github.com/example/app', '1', '110', '100.0%'],
    ]);
    await page.locator('#usageBranch').selectOption({ index: 0 });
    await pickUsageRange(page, '30d');
    await page.locator('#usageCompare').selectOption({ label: 'Previous period' });
    const needsProject = 'Needs a GitHub Project with Status history. Connect one from the start screen, then open Usage.';
    for (const label of ['Delivered work items per day', 'Equivalent cost ÷ items delivered', 'Turns ÷ items delivered']) {
      const row = page.locator('#usageComparison tr').filter({ has: page.getByRole('rowheader', { name: label, exact: true }) });
      await expect(row.locator('td')).toHaveText([needsProject, needsProject]);
    }
  });

  test('with no board one line names the next step and the start screen offers it', async ({ page }) => {
    await openUsage(page, FIXTURE, false);
    await expect(page.getByRole('heading', { name: 'Work', level: 3 })).toBeVisible();
    await expect(page.locator('#usageNoBoard')).toHaveText(NO_BOARD_LINE);
    expect(await page.locator('#usageNoBoard').evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    })).toBe(1);
    await expect(card(page)).toHaveCount(0);
    await expect(parentCard(page)).toHaveCount(0);
    await expect(page.locator('#usageRepositoryRanking')).toBeVisible();
    await leaveUsageTab(page);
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
    await expect(page.locator('#usageNoBoard')).toHaveText(NO_BOARD_LINE);
    await expect(card(page)).toHaveCount(0);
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

  test('a hostile repository name on the other-repositories line renders as literal text', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await openUsageAll(page, XSS_FIXTURE, true);
    await expect(coverage(page)).toContainText(figure('0 of 3 delivered items have usage in this selection'));
    const labels = (await lineRows(page)).map(([label]) => label);
    expect(labels[0]).toBe('Work items in this Project');
    expect(labels[1]).toBe('Other repositories');
    expect(labels.slice(2, 4).sort()).toEqual([
      '"><img id=xss-repository-attr src=x onerror=window.__xss=1>',
      '<img id=xss-repository src=x onerror=window.__xss=1>',
    ].sort());
    expect(labels[4]).toBe('This Project’s repository, no work item');
    await expect(card(page).locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
    expect(errors).toEqual([]);
  });
});

// Parent coverage uses all direct loaded children, including open and unmatched items.
test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });
const parentCard = (page: Page) => page.locator('#usageView .card').filter({ has: page.locator('.card-title', { hasText: 'Per parent item' }) });
const parentRow = (page: Page, key: string) => parentCard(page).getByRole('row').filter({ has: page.getByRole('rowheader', { name: new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`) }) });
const parentCoverage = (row: ReturnType<typeof parentRow>) => row.getByRole('cell').nth(0);
const parentTokens = (row: ReturnType<typeof parentRow>, value: string) => row.getByRole('cell').nth(1).getByText(value, { exact: true });
const parentCost = (row: ReturnType<typeof parentRow>) => row.getByRole('cell').nth(2).locator('.usage-cost-amount');
function parentRead() {
  const read = structuredClone(READ);
  for (const item of read.items) {
    if ([1220, 650].includes(item.issue?.number)) item.issue.subIssueCount = 1;
    if ([1312, 1311, 1301, 1302].includes(item.issue?.number)) item.issue.parentKey = 'flowgauge-labs/flow-metrics-dashboard#1220';
    if (item.issue?.number === 1315) item.issue.parentKey = 'flowgauge-labs/flow-metrics-dashboard#650';
  }
  return read;
}

test('parent usage follows range and filters with loaded coverage', async ({ page }) => {
  await openUsageAll(page, FIXTURE, true, parentRead());
  await expect(cardTile(page, 'Delivered items with usage').locator('.kpi-value')).toHaveText('3 of 3');
  await expect(parentCard(page)).toBeVisible();
  const p = parentRow(page, 'flowgauge-labs/flow-metrics-dashboard#1220');
  const q = parentRow(page, 'flowgauge-labs/flow-metrics-dashboard#650');
  await expect(parentCoverage(p)).toHaveText('3 of 4');
  await expect(parentTokens(p, '2,200')).toHaveText('2,200');
  await expect(parentCost(p)).toHaveText('$0.0152');
  await expect(parentCoverage(q)).toHaveText('1 of 1');
  await expect(parentTokens(q, '330')).toHaveText('330');
  await expect(parentCost(q)).toHaveText('$0.0023');
  await pickUsageRange(page, 'All time');
  await expect(parentTokens(p, '2,420')).toHaveText('2,420');
  await expect(parentCost(p)).toHaveText('$0.0167');
  await pickUsageRange(page, '30d');
  await pickUsageTool(page, 'Claude Code');
  await expect(parentCoverage(p)).toHaveText('2 of 4');
  await expect(parentTokens(p, '1,760')).toHaveText('1,760');
  await expect(parentCost(p)).toHaveText('$0.012');
  await pickUsageTool(page, 'Codex');
  await expect(parentCoverage(p)).toHaveText('1 of 4');
  await expect(parentTokens(p, '440')).toHaveText('440');
  await expect(parentCost(p)).toHaveText('$0.0032');
  await expect(parentCoverage(q)).toHaveText('0 of 1');
  await pickUsageTool(page, 'All tools');
  await page.locator('#usageBranch').selectOption({ label: 'job/1312' });
  await expect(parentCoverage(p)).toHaveText('1 of 4');
  await expect(parentTokens(p, '1,100')).toHaveText('1,100');
  await expect(parentCost(p)).toHaveText('$0.0075');
  await page.locator('#usageBranch').selectOption({ index: 0 });
  await pickUsageRepo(page, 'github.com/other/repo');
  await expect(parentCoverage(p)).toHaveText('0 of 4');
  await expect(p).toContainText('No recorded matching usage');
  await pickUsageRepo(page, 'All repositories');
  await pickUsageRange(page, '7d');
  await expect(parentCoverage(p)).toHaveText('0 of 4');
  await expect(p).toContainText('No recorded matching usage');
  await pickUsageRange(page, '30d');
  await expect(parentCoverage(p)).toHaveText('3 of 4');
  // The parent table paints last, so it is focused once the view has settled and will not be replaced.
  await expect(page.locator('#usageView')).not.toHaveAttribute('aria-busy', 'true');
  await page.setViewportSize({ width: 400, height: 800 });
  const region = page.getByRole('region', { name: 'Usage per parent item' });
  await region.focus();
  await expect(region).toBeFocused();
  expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  const before = await region.evaluate(el => el.scrollLeft);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBeGreaterThan(before);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('parent usage explains missing links and unmatched children', async ({ page }) => {
  await openUsageAll(page, FIXTURE, true);
  expect(await page.evaluate(() => state.rows.every(row => !row.parentKey))).toBe(true);
  await expect(parentCard(page)).toContainText('No parent links in this dataset. Include Parent key or Epic Link, or link issues as sub-issues and reload.');
  await expect(parentCard(page).locator('table')).toHaveCount(0);
  await expect(parentCard(page).locator('.usage-cost-amount')).toHaveCount(0);

  const ineligible = parentRead();
  for (const item of ineligible.items) {
    if (item.issue?.parentKey) item.issue.parentKey = 'flowgauge-labs/flow-metrics-dashboard#1301';
  }
  await openUsageAll(page, FIXTURE, true, ineligible);
  const linked = await page.evaluate(() => {
    const target = state.rows.find(row => row.key === 'flowgauge-labs/flow-metrics-dashboard#1301');
    return { targetExists: !!target, targetIsContainer: target ? isContainerRow(target) : null,
      links: state.rows.filter(row => row.parentKey === 'flowgauge-labs/flow-metrics-dashboard#1301').length };
  });
  expect(linked).toEqual({ targetExists: true, targetIsContainer: false, links: 5 });
  await expect(parentCard(page)).toContainText('No eligible parent links after excluding parent items, child splits, self-links and links to loaded non-parent items. Include direct delivery-level children and their parent items, then reload.');
  await expect(parentCard(page).locator('table')).toHaveCount(0);
  await expect(parentCard(page).locator('.usage-cost-amount')).toHaveCount(0);

  await openUsage(page, FIXTURE, false);
  expect(await page.evaluate(() => state.rows.length)).toBe(0);
  await expect(page.locator('#usageNoBoard')).toHaveText(NO_BOARD_LINE);
  await expect(parentCard(page)).toHaveCount(0);

  await leaveUsageTab(page);
  const repositoryRead: unknown = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'github-repository-current.json'), 'utf8')).metricRead;
  const repository = await page.evaluate(repositoryRead => {
    const mapped = GITHUB_REPOSITORY_SOURCE.map(repositoryRead as GithubRepositoryRead);
    const result = commitDataset({ ...mapped.dataset!, fresh: true });
    return { ok: result.ok, repositoryMode: state.githubRepository !== null, parentKeys: state.rows.map(row => row.parentKey) };
  }, repositoryRead);
  expect(repository.ok).toBe(true);
  expect(repository.repositoryMode).toBe(true);
  expect(repository.parentKeys.length).toBeGreaterThan(0);
  expect(repository.parentKeys.every(key => key === null)).toBe(true);
  await showUsageTab(page);
  await expect(page.locator('#usageNoBoard')).toHaveText(NO_BOARD_LINE);
  await expect(parentCard(page)).toHaveCount(0);

  const read = parentRead();
  read.items = read.items.filter((item: { issue?: { number: number } }) => item.issue?.number !== 1220);
  await openUsageAll(page, FIXTURE, true, read);
  const p = parentRow(page, 'flowgauge-labs/flow-metrics-dashboard#1220');
  await expect(p).toContainText('Parent not loaded. Include the parent and reload.');
  await expect(parentCoverage(p)).toHaveText('3 of 4');
  await expect(parentTokens(p, '2,200')).toHaveText('2,200');
  await pickUsageRange(page, '7d');
  await expect(parentCoverage(p)).toHaveText('0 of 4');
  await expect(p).toContainText('No recorded matching usage');
  await expect(p).not.toContainText('$0');
  await expect(parentCard(page)).toContainText(/widen the range/i);
});

test('parent usage discloses unpriced and incomplete totals', async ({ page }) => {
  const quality = FIXTURE.split('\n').map(line => {
    if (line.includes('"turnId":"j1311"') || line.includes('"turnId":"j1315"')) line = line.replace(/"model":"[^"]+"/, '"model":"unknown-model"');
    if (line.includes('"turnId":"j1312a"')) line = line.replace('"outputRecorded":true', '"outputRecorded":false');
    if (line.includes('"turnId":"j1312b"')) line = line.replace('"cacheReadTokens":0', '"cacheReadTokens":null');
    return line;
  }).join('\n');
  await openUsageAll(page, quality, true, parentRead());
  const p = parentRow(page, 'flowgauge-labs/flow-metrics-dashboard#1220');
  await expect(parentCoverage(p)).toHaveText('3 of 4');
  await expect(parentTokens(p, '2,100')).toHaveText('2,100');
  await expect(parentCost(p)).toHaveText('$0.0095');
  // Tokens and cost are each marked a lower bound.
  await expect(p.locator('.usage-lower-bound')).toHaveCount(2);
  await parentCard(page).locator('.usage-reasons summary').click();
  await expect(parentCard(page)).toContainText('Output not recorded on some Turns');
  await expect(parentCard(page)).toContainText('Cache fields not reported on some Turns');
  await expect(parentCard(page)).toContainText('Unpriced Turns:');
  const q = parentRow(page, 'flowgauge-labs/flow-metrics-dashboard#650');
  await expect(parentTokens(q, '330')).toHaveText('330');
  await expect(q).toContainText('Unpriced');
  await expect(q).not.toContainText('$0');
});

test('parent usage joins Jira and renders source text safely', async ({ page }) => {
  const jiraUsage = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'jira-keys.jsonl'), 'utf8');
  const csv = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'jira_tiny_no_tis.csv'), 'utf8').trimEnd().split('\n');
  csv[0] += ',Parent key';
  for (let i = 1; i < csv.length; i++) csv[i] += ',EPIC-1';
  csv.push('"<img id=xss-parent src=x onerror=window.__parentXss=1>",EPIC-1,50006,Epic,Open,TINY,Tiny Project,Medium,,Person 1,Person 1,01/May/26 9:00 AM,03/May/26 5:00 PM,,,To Do,03/May/26 5:00 PM,');
  await installUsageStub(page, { usage_read: { text: jiraUsage } });
  await page.clock.setFixedTime(TODAY);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.locator('#fileInput').setInputFiles({ name: 'parents.csv', mimeType: 'text/csv', buffer: Buffer.from(csv.join('\n')) });
  await expect(page.locator('body')).toHaveClass(/has-data/);
  const normalized = await page.evaluate(() => state.rows.map((row: { key: string; parentKey: string | null }) => [row.key, row.parentKey] as [string, string | null]));
  expect(normalized.filter(([key, parent]: [string, string | null]) => key.startsWith('TINY-') && parent === 'EPIC-1')).toHaveLength(5);
  await showUsageTab(page);
  const p = parentRow(page, 'EPIC-1');
  await pickUsageSubview(page, 'Delivery & PRs');
  await expect(parentCoverage(p)).toHaveText('4 of 5');
  await expect(parentTokens(p, '770')).toHaveText('770');
  await expect(parentCost(p)).toHaveText('$0.0053');
  await expect(p).toContainText('<img id=xss-parent src=x onerror=window.__parentXss=1>');
  await expect(parentCard(page).locator('#xss-parent')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__parentXss)).toBeUndefined();
  await pickUsageRange(page, 'All time');
  await expect(parentTokens(p, '880')).toHaveText('880');
  await expect(parentCost(p)).toHaveText('$0.006');
  await pickUsageRepo(page, 'Unattributed');
  await expect(parentCoverage(p)).toHaveText('1 of 5');
  await expect(parentTokens(p, '330')).toHaveText('330');
  await expect(parentCost(p)).toHaveText('$0.0023');
  await leaveUsageTab(page);
  await page.evaluate(() => { const rows = state.rows; rows.push(structuredClone(rows.find((row: { key: string }) => row.key === 'TINY-1')!)); });
  await showUsageTab(page);
  await expect(p).toContainText('Duplicate item identities. Load unique item identities and reload.');
  await expect(p).not.toContainText('1 of 5');
  const corrupt = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'corrupt.jsonl'), 'utf8');
  await installUsageStub(page, { usage_read: { text: corrupt } });
  // The reload starts at the start screen: the desktop app reopens the last tab, Usage included.
  await page.evaluate(() => localStorage.removeItem('flowDash.activeTab'));
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await showUsageTab(page);
  await expect(page.locator('#usageView')).toBeVisible();
  await expect(page.locator('#usageView')).toContainText('The old usage file could not be read');
  await expect(parentCard(page)).toHaveCount(0);
});

// ── THE PAGE ORDER ───────────────────────────────────────────────────────────────────
// Usage shows one sub-view at a time. Each sub-view reads its sections in the order below, at desktop and phone width,
// and Tab walks them in the same order. The lists are the criterion's order and the design system's heading rule
// written out by hand. The head, the status line and the controls frame every sub-view.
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
    order: [...FRAME_ORDER, '#usagePrCostCard', '#usageRepositoryCard', '#usageWorkTitle'],
    headings: [FRAME_HEADING, ['H3', 'Cost per merged pull request'], ['H4', 'By merge date'], ['H4', 'Cycle time vs equivalent cost'],
      ['H3', 'Recorded usage in this period'], ['H3', 'Work'], ['H4', 'Per delivered work item'], ['H4', 'Per parent item']],
    regions: ['#usageViewControls', '#usageSubnav', '#usageViewFigures', '#usagePrCostCard', '#usageRepositoryCard', '#usageWorkSection'],
    // Without a pull request read the cost card holds no stop. Work's list route is conditional on eligible plotted items;
    // the geometry and headings pin its position in either state.
    stops: [0, 1, 2, 4] },
  { name: 'Activity & Details' as const,
    order: [...FRAME_ORDER, '#usageActivityTop', '#usageSessionCard', '#usageBreakdownsTitle', '#usageDataPrivacy'],
    headings: [FRAME_HEADING, ['H3', 'When Turns happen'], ['H3', 'Cost by model'], ['H3', 'Largest sessions'], ['H3', 'Breakdowns'],
      ['H4', 'Cost with a named work item'], ['H4', 'How sessions were started'], ['H4', 'Turns and sessions by day'], ['H4', 'Tokens by class'],
      ['H4', 'Main thread and subagents'], ['H3', 'Data & privacy']],
    regions: ['#usageViewControls', '#usageSubnav', '#usageViewFigures', '#usageActivityTop', '#usageSessionCard', '#usageBreakdownsSection', '#usageDataPrivacy'],
    stops: [0, 1, 2, 3, 4, 5, 6] },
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
          title: document.activeElement?.id === 'usageTelemetryTitle',
          pricing: document.activeElement?.id === 'usagePricingBtn',
        }), regions);
        if (!stop.inView) break;
        stops.push(stop.region);
        if (stop.pricing) pricingReached.push(name);
        if (stop.title) break;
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
// 560px; the Work tiles keep their four tracks.
test('the top figures run four, two and one across, and the Work tiles keep four', async ({ page }) => {
  await openUsageAll(page, FIXTURE, true);
  const top = page.locator('#usageViewFigures .usage-tiles');
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(top).toHaveCSS('grid-template-columns', /^\S+( \S+){3}$/);
  await page.setViewportSize({ width: 1100, height: 844 });
  await expect(top).toHaveCSS('grid-template-columns', /^\S+ \S+$/);
  await page.setViewportSize({ width: 560, height: 844 });
  await expect(top).toHaveCSS('grid-template-columns', /^\S+$/);
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(page.locator('#usageWorkItems .usage-tiles')).toHaveCSS('grid-template-columns', /^\S+( \S+){3}$/);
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
  for (const id of ['usageQuality', 'usageTurnsByDay', 'usageCostByModel', 'usageTokenClassTable', 'usageTokenNotes',
    'usageThreadRanking', 'usageAgentTypeRanking', 'usageTelemetryLine']) {
    await expect(view.locator(`#${id}`), id).toBeVisible();
  }
  await pickUsageSubview(page, 'Delivery & PRs');
  for (const id of ['usageRepositoryRanking', 'usageWorkItems', 'usageParents']) {
    await expect(view.locator(`#${id}`), id).toBeVisible();
  }
  await expect(parentCard(page).locator('.usage-cost-label')).toHaveCount(1);
  await pickUsageSubview(page, 'Overview');
  await view.locator('#usageCostData > summary').click();
  await expect(view.locator('#usagePeriodTable')).toBeVisible();
  await pickUsageSubview(page, 'Activity & Details');
  for (const summary of ['#usagePriceSources > summary', '#usageTelemetry details > summary']) {
    await view.locator(summary).click();
  }
  for (const selector of ['.usage-heatmap', '#usageViewSource', '#usageTelemetrySnippet']) {
    await expect(view.locator(selector), selector).toBeVisible();
  }
  await page.locator('#usageCompare').selectOption('previous');
  await expect(view.locator('#usageComparison')).toBeVisible();
  await pickUsageRepo(page, 'github.com/flowgauge-labs/flow-metrics-dashboard');
  await pickUsageSubview(page, 'Delivery & PRs');
  await expect(view.locator('#usagePullRequestTable')).toBeVisible();
  await expect(view.locator('#usageUnlinkedTable')).toBeVisible();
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
