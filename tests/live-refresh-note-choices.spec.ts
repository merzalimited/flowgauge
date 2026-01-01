import { test, expect, Page } from '@playwright/test';
import path from 'path';
import { CANNED, SIMPLE_CONFIG, oneBoard, connectAndLoadBoard } from './_live-helpers';
import { INDEX_HTML } from './_helpers';

// "Refresh board" re-reads the SAME live board, so it keeps the reader's note choices the way
// the date-order re-read does: a bell-first note they showed stays on the page and the
// board-setup review (board-disclosure, the only startsInline entry in ADVISORIES) they closed
// stays in the bell. A note that first becomes active on the refresh starts at its fresh-load
// default, and a different dataset (Change board, a CSV load) still resets every note.
// The canned live data raises only board-disclosure, so a partial pull supplies the bell-first
// note: live-partial.
const fx = (name: string) => path.resolve(__dirname, '..', 'fixtures', name);

const PARTIAL = { ...CANNED, partial: true, errors: ['TEAM-9', 'TEAM-10'] };

// One jira_fetch response per call, the last repeating once the sequence runs out.
function stubTauri(page: Page, fetchSequence: unknown[]) {
  return page.addInitScript(([boards, config, seq]) => {
    let fetchCall = 0;
    (window as any).__TAURI__ = {
      core: {
        invoke: async (cmd: string) => {
          if (cmd === 'jira_connect') return { displayName: 'Test User' };
          if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
          if (cmd === 'jira_boards') return boards;
          if (cmd === 'jira_board_config') return config;
          if (cmd === 'jira_fetch') return (seq as unknown[])[Math.min(fetchCall++, (seq as unknown[]).length - 1)];
          return null;
        },
      },
    };
  }, [oneBoard(), SIMPLE_CONFIG, fetchSequence] as unknown[]);
}

async function loadLiveBoard(page: Page, fetchSequence: unknown[]) {
  await stubTauri(page, fetchSequence);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await connectAndLoadBoard(page);
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

async function showFromBell(page: Page, id: string) {
  await page.locator('#notifBell').click();
  await page.locator(`.notif-restore[data-notif-id="${id}"]`).click();
}

async function refreshBoard(page: Page) {
  await page.click('#liveBoardBtn');
  await page.click('#liveRefreshBtn');
  await expect(page.locator('#liveRefreshDock')).toBeHidden();
}

const collapsed = (page: Page, ids: AdvisoryId[]) =>
  page.evaluate((list) => Object.fromEntries(list.map(id => [id, isNotifCollapsed(id)])), ids);

const boardStrip = (p: Page) => p.locator('#pageBoardDisclosure .page-banner');
const partialBanner = (p: Page) => p.locator('#pageLivePartialBanner #livePartialBanner');
const bellRow = (p: Page, id: string) => p.locator(`#notifList .notif-restore[data-notif-id="${id}"]`);

test.describe('Live Refresh keeps the reader\'s note choices', () => {
  test('Refresh keeps a note shown from the bell on the page and a closed board-setup card in the bell', async ({ page }) => {
    await loadLiveBoard(page, [PARTIAL, PARTIAL]);
    // Fresh-load defaults: board-disclosure inline, live-partial in the bell.
    await expect(boardStrip(page)).toBeVisible();
    await expect(partialBanner(page)).toHaveCount(0);
    await expect(page.locator('#notifCount')).toHaveText('1');

    await showFromBell(page, 'live-partial');
    await page.locator('#boardDisclosureDismiss').click();
    await expect(partialBanner(page)).toBeVisible();
    await expect(boardStrip(page)).toHaveCount(0);

    await refreshBoard(page);

    await expect(partialBanner(page)).toBeVisible();
    await expect(boardStrip(page)).toHaveCount(0);
    await expect(page.locator('#notifCount')).toHaveText('1');
    await page.locator('#notifBell').click();
    await expect(bellRow(page, 'board-disclosure')).toBeVisible();
    await expect(bellRow(page, 'live-partial')).toHaveCount(0);
    expect(await collapsed(page, ['live-partial', 'board-disclosure']))
      .toEqual({ 'live-partial': false, 'board-disclosure': true });
  });

  test('A note that first becomes active on Refresh starts at its fresh-load default', async ({ page }) => {
    await loadLiveBoard(page, [CANNED, PARTIAL]);
    await expect(partialBanner(page)).toHaveCount(0);
    await page.locator('#boardDisclosureDismiss').click();
    await expect(boardStrip(page)).toHaveCount(0);

    await refreshBoard(page);

    // live-partial is new on this pull, so it starts in the bell; the earlier close still holds.
    await expect(partialBanner(page)).toHaveCount(0);
    await expect(boardStrip(page)).toHaveCount(0);
    await expect(page.locator('#notifCount')).toHaveText('2');
    await page.locator('#notifBell').click();
    await expect(bellRow(page, 'live-partial')).toBeVisible();
    await expect(bellRow(page, 'board-disclosure')).toBeVisible();
    expect(await collapsed(page, ['live-partial', 'board-disclosure']))
      .toEqual({ 'live-partial': true, 'board-disclosure': true });
  });

  test('Change board after note choices resets every note to its fresh-load default', async ({ page }) => {
    await loadLiveBoard(page, [PARTIAL]);
    await showFromBell(page, 'live-partial');
    await page.locator('#boardDisclosureDismiss').click();
    await expect(partialBanner(page)).toBeVisible();

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.click('#liveBoardLoad');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    await expect(boardStrip(page)).toBeVisible();
    await expect(partialBanner(page)).toHaveCount(0);
    await expect(page.locator('#notifCount')).toHaveText('1');
    await page.locator('#notifBell').click();
    await expect(bellRow(page, 'live-partial')).toBeVisible();
    expect(await page.evaluate(() => ({ d: state.dismissedNotifs.size, e: state.expandedNotifs.size })))
      .toEqual({ d: 0, e: 0 });
  });

  test('Loading a CSV after note choices on a live board resets every note to its fresh-load default', async ({ page }) => {
    await loadLiveBoard(page, [PARTIAL]);
    await showFromBell(page, 'live-partial');
    await page.locator('#boardDisclosureDismiss').click();
    await expect(partialBanner(page)).toBeVisible();

    // jira_sparse_resolved raises board-disclosure, missing-data and export-recency.
    await page.locator('#fileInput').setInputFiles(fx('jira_sparse_resolved.csv'));
    await expect(page.locator('#pageQualityBanner')).toBeAttached();
    await expect.poll(() => page.evaluate(() => state.liveActive)).toBe(false);

    expect(await page.evaluate(() => ({ d: state.dismissedNotifs.size, e: state.expandedNotifs.size })))
      .toEqual({ d: 0, e: 0 });
    await expect(boardStrip(page)).toBeVisible();
    await expect(page.locator('#pageQualityBanner')).toBeEmpty();
    await expect(page.locator('#pageExportRecencyBanner')).toBeEmpty();
    await expect(page.locator('#notifCount')).toHaveText('2');
    expect(await collapsed(page, ['board-disclosure', 'missing-data', 'export-recency']))
      .toEqual({ 'board-disclosure': false, 'missing-data': true, 'export-recency': true });
  });
});
