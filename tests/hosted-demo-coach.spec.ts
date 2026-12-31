import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import { serveRepoOverHttp, ejectToStart, loadDashboard, stubDesktopRuntime, CONSTANT_CSV, SHOWCASE_CSV } from './_helpers';

// THE HOSTED DEMO'S SAMPLE COACH CONVERSATION: written in advance about the sample board, and it takes no input.
// Its figures are checked against the page's own Coach tool, which the written conversation does not feed.

const DEMO_ORIGIN = 'http://app.flowgauge.app';
const NOTE = 'Written in advance about the whole sample board as it first opens. No AI runs on this page and it takes no questions. In Flowgauge Desktop, Coach answers your own questions with a provider key you supply.';
const FIRST_QUESTION = 'How long does our work usually take?';
const FIRST_ANSWER = 'Half of your delivered items had a Cycle Time of 12.9 days or less, and 85% took 23 days or less. That is based on 388 delivered items. If someone asks how long a new item will take once started, 23 days is the safer answer.';
const SECOND_QUESTION = 'What should we look at first in stand-up?';
const SECOND_ANSWER = 'Start with NOVA-426 and NOVA-425. They are your two oldest items in progress, both are in Code Review and both are flagged as blocked. Each is already older than 35 days, the Cycle Time that 95% of your delivered items stayed within. NOVA-428 is blocked too, in In Progress. Agree who will clear the two reviews before anyone starts new work.';

const findings = (page: Page) => page.locator('#coachPane [data-coach-view-body="findings"]');
const sampleCard = (page: Page) => findings(page).locator('.card')
  .filter({ has: page.getByRole('heading', { name: /^Sample Coach conversation/ }) });
const openCoach = (page: Page) => page.locator('#tabStrip button[data-tab="coach"]').click();

async function openDemoCoach(page: Page) {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  await page.goto(DEMO_ORIGIN);
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  await openCoach(page);
}

test('the hosted demo shows a read-only sample Coach conversation', async ({ page }) => {
  const offSite: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^(https?|wss?):$/.test(url.protocol) && url.origin !== DEMO_ORIGIN) offSite.push(request.url());
  });
  await openDemoCoach(page);

  const sample = sampleCard(page);
  await expect(sample).toBeVisible();
  await expect(sample.getByText('Sample', { exact: true })).toBeVisible();
  const inOrder = [
    sample.getByRole('heading', { name: /^Sample Coach conversation/ }),
    sample.getByText(NOTE, { exact: true }),
    sample.getByText(FIRST_QUESTION, { exact: true }),
    sample.getByText('Computed: percentileOf (metric = cycle, percentile = 50)', { exact: true }),
    sample.getByText('Computed: percentileOf (metric = cycle, percentile = 85)', { exact: true }),
    sample.getByText(FIRST_ANSWER, { exact: true }),
    sample.getByText(SECOND_QUESTION, { exact: true }),
    sample.getByText('Computed: agingAndBlocked', { exact: true }),
    sample.getByText('Computed: percentileOf (metric = cycle, percentile = 95)', { exact: true }),
    sample.getByText(SECOND_ANSWER, { exact: true }),
    findings(page).locator('.coach-cards'),
  ];
  let bottom = 0;
  for (const [index, part] of inOrder.entries()) {
    await expect(part, `part ${index}`).toBeVisible();
    const box = (await part.boundingBox())!;
    expect(box.y, `part ${index} is below the one before it`).toBeGreaterThanOrEqual(bottom);
    bottom = box.y + box.height;
  }

  for (const role of ['textbox', 'searchbox', 'combobox', 'link', 'button'] as const) {
    await expect(sample.getByRole(role), role).toHaveCount(0);
  }
  await expect(sample.locator('a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]')).toHaveCount(0);
  await expect(page.locator('input[type="password"]').filter({ visible: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: /key/i })).toHaveCount(0);
  expect(offSite).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __sentBeacons: unknown[] }).__sentBeacons)).toEqual([]);
});

test('every figure in the sample Coach conversation matches the sample board', async ({ browser }) => {
  for (const now of ['2026-12-31T12:00:00Z', '2027-04-15T12:00:00+01:00']) await test.step(now, async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(now));
    await openDemoCoach(page);

    const computed = await page.evaluate(() => {
      const filter = { assignee: '', type: '', label: '', project: '', from: '', to: '' };
      const read = (name: string, input: object) => {
        const result = aiRunTool(name, input);
        if (result.isError) throw new Error(result.content);
        return JSON.parse(result.content);
      };
      const [p50, p85, p95] = ['50', '85', '95'].map((percentile) => read('percentileOf', { metric: 'cycle', percentile, filter }));
      const aging = read('agingAndBlocked', { filter }) as {
        items: { key: string; status: string; ageDays: number; blocked: boolean }[];
        blocked: { key: string; status: string }[];
      };
      return { p50, p85, p95, aging };
    });
    const { p50, p85, p95, aging } = computed;
    // The list ends with a count of the younger items it leaves out, which has no age.
    const [oldest, second, third] = aging.items.filter((item) => item.ageDays !== undefined).sort((a, b) => b.ageDays - a.ageDays);

    const answers = sampleCard(page).locator('.coach-ai-turn[data-role="assistant"] p:not(.coach-ai-computed)');
    await expect(answers).toHaveCount(2);
    const [first, standUp] = await answers.allInnerTexts();
    const days = first.match(/Cycle Time of ([\d.]+) days or less, and (\d+)% took ([\d.]+) days or less\. That is based on (\d+) delivered items\..+ once started, ([\d.]+) days is the safer answer\./);
    expect(days, first).not.toBeNull();
    const [, median, share85, within85, delivered, safer] = days!.map(Number);
    expect(first).toMatch(/^Half of your delivered items/);
    expect(p50.percentile).toBe(50);
    expect(median, 'days at 50 percent').toBe(p50.days);
    expect(share85, 'the 85 percent share').toBe(p85.percentile);
    expect(within85, 'days at 85 percent').toBe(p85.days);
    expect(safer, 'the safer answer').toBe(p85.days);
    expect(delivered, 'delivered items').toBe(p50.sample.delivered);
    expect(delivered, 'items the percentile rests on').toBe(p50.sample.items);

    const start = standUp.match(/^Start with (NOVA-\d+) and (NOVA-\d+)\. They are your two oldest items in progress, both are in (.+?) and both are flagged as blocked\. Each is already older than ([\d.]+) days, the Cycle Time that (\d+)% of your delivered items stayed within\. (NOVA-\d+) is blocked too, in (.+?)\. /);
    expect(start, standUp).not.toBeNull();
    const [, firstKey, secondKey, stage, within95, share95, otherKey, otherStage] = start!;
    expect(firstKey, 'the oldest item').toBe(oldest.key);
    expect(secondKey, 'the second oldest item').toBe(second.key);
    expect(third.ageDays, 'no tie for second oldest').toBeLessThan(second.ageDays);
    expect(Number(within95), 'days at 95 percent').toBe(p95.days);
    expect(Number(share95), 'the 95 percent share').toBe(p95.percentile);
    for (const item of [oldest, second]) {
      expect(item.status, `${item.key} stage`).toBe(stage);
      expect(item.blocked, `${item.key} blocked flag`).toBe(true);
      expect(item.ageDays, `${item.key} age`).toBeGreaterThan(Number(within95));
    }
    expect(aging.blocked.find((item) => item.key === otherKey)?.status, `${otherKey} blocked in its stage`).toBe(otherStage);
    await context.close();
  });
});

test('the sample Coach conversation is absent with another board or off the hosted demo', async ({ page }) => {
  const expectNoSample = async () => {
    await expect(findings(page).locator('.coach-cards, .coach-empty')).toBeVisible();
    for (const text of ['Sample Coach conversation', FIRST_QUESTION, SECOND_QUESTION]) {
      await expect(page.getByText(text), text).toHaveCount(0);
    }
  };
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  // A same-origin page without the app, so storage is seeded once, before the app first loads.
  await page.goto(DEMO_ORIGIN + '/seed-storage');
  await page.evaluate((text) => {
    localStorage.setItem('flowDash.cachedCsv.v1', text);
    localStorage.setItem('flowDash.cachedCsv.name', 'saved-board.csv');
    localStorage.setItem('flowDash.cachedCsv.loadedAt', new Date().toISOString());
  }, fs.readFileSync(CONSTANT_CSV, 'utf8'));
  await page.goto(DEMO_ORIGIN);
  // The sample conversation is on screen first, so it has something to leave behind.
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  await openCoach(page);
  await expect(sampleCard(page)).toBeVisible();

  await ejectToStart(page);
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.locator('#fileStatus')).toContainText('saved-board.csv');
  await openCoach(page);
  await expectNoSample();

  await loadDashboard(page, SHOWCASE_CSV);
  await openCoach(page);
  await expectNoSample();

  // Off the hosted demo the Load sample button still loads the sample board, so only the hosted check keeps the
  // conversation away: on the web build at another host, then on Desktop. Each has its own origin, so nothing is saved there.
  const expectNoSampleAfterLoadingItAt = async (origin: string) => {
    await serveRepoOverHttp(page, origin);
    await page.goto(origin);
    await page.locator('#loadSampleBtn').click();
    await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
    expect(await page.evaluate(() => state.sampleWeeks), 'the loaded board is marked as the sample').not.toBeNull();
    await openCoach(page);
    await expectNoSample();
  };
  await expectNoSampleAfterLoadingItAt('http://flow-demo.test');
  await stubDesktopRuntime(page);
  await expectNoSampleAfterLoadingItAt('http://flow-desktop.test');
  expect(await page.evaluate(() => IS_DESKTOP), 'the last page ran as Desktop').toBe(true);
});
