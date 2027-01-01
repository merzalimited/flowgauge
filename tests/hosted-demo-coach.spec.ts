import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import { serveRepoOverHttp, ejectToStart, loadDashboard, stubDesktopRuntime, CONSTANT_CSV, SHOWCASE_CSV } from './_helpers';

// THE HOSTED DEMO'S SAMPLE COACH CONVERSATION: written in advance about the sample board, and it takes no input.
// scripts/lib/coach-tools.test.mjs checks its figures against the Coach's own tools.

const DEMO_ORIGIN = 'http://app.flowgauge.app';
const NOTE = 'Written in advance about the whole sample board as it first opens. No AI runs on this page and it takes no questions. In Flowgauge Desktop, Coach answers your own questions with a provider key you supply or a model server on your computer.';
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
  // The web build has no Coach chat: neither its panel nor its bubble.
  await expect(page.locator('#coachAiPanel')).toHaveCount(0);
  await expect(page.locator('#coachAiBubble')).toHaveCount(0);
  expect(offSite).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __sentBeacons: unknown[] }).__sentBeacons)).toEqual([]);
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
