import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { GITHUB_PROJECT_READING, githubProjectScript, INDEX_HTML, injectUsageReferenceEngine, installScriptStub, restart, showUsageTab, pickUsageRepo, pickUsageSubview, CONSTANT_CSV, type Script, type Step } from './_helpers';
import { CANNED, installHoldBoardCopy, patchSavedCopy, savedCopies, seedSavedCopy } from './_live-helpers';

// The copy of the last Jira pull kept on the device: what a successful pull saves,
// what a connection failure must not save, every route that deletes it, and when it is shown in
// place of a pull that cannot reach Jira. Exercised in Chromium by stubbing
// window.__TAURI__.core.invoke (the live-rehydrate.spec pattern).
//
// One init script answers every command. Its answers change between page loads only through the
// sessionStorage flag `flowgauge.test.offline` (a Mode below), which the stub reads at each
// command, so a test sets it with page.evaluate and a reload keeps it. A second addInitScript is
// never registered: Playwright leaves the order of several undefined.
const SITE = 'team.atlassian.net';
const IDENTITY = `${SITE}|board:11`;
const ADA = { id: 'acc-ada', name: 'Ada Lovelace' };
const GRACE = { id: 'acc-grace', name: 'Grace Hopper' };
const CREDENTIALS = { remembered: true, issue: null, savePending: false, cleanupPending: false, restorePending: false };
const OFFLINE_FLAG = 'flowgauge.test.offline';

const AUTH_FAILED = 'Sign-in failed — check your email and API token.';
const RENEWAL_REJECTED = 'Jira rejected the sign-in. Connect again with Connect with Jira. Any displayed Jira data will not refresh.';
const UNREACHABLE = 'Couldn’t reach Jira. Check your site address and connection, then try again.';
const BOARD_DELETE_FAILED = 'Could not delete the board copy saved on this device (UnknownError). Connect again and press Disconnect to retry.';
const OTHER_ACCOUNT_DELETE_FAILED = 'Could not delete the copy another account saved on this device (UnknownError). It stays hidden while you are signed in; Disconnect deletes it.';

// One issue's history met a connection failure: the pull is partial, one issue survives, and the
// one failure is a connection kind.
const PARTIAL_PULL = {
  partial: true,
  errors: ['TEAM-2'],
  errorKinds: [{ kind: 'network-error on changelog', count: 1 }],
  issues: [CANNED.issues[0]],
};

// Every issue's history failed, so the listing survives with no issue: the whole-board refusal.
// The kind is a connection failure in one answer and a refusal of the histories in the other.
const ALL_FAILED_PULL = (kind: string) => ({
  partial: true,
  errors: ['TEAM-1', 'TEAM-2'],
  errorKinds: [{ kind, count: 2 }],
  issues: [],
});

// The board as Jira holds it a little later: one more issue, so a replaced copy is told apart.
const GROWN_PULL = {
  ...CANNED,
  issues: [...CANNED.issues, {
    key: 'TEAM-3',
    fields: { summary: 'Next', issuetype: 'Story', status: 'To Do', statusCategory: 'To Do', created: '2025-01-04T00:00:00.000Z', flagged: false },
    changelog: { histories: [] },
  }],
};

// What the stub answers while the flag holds each mode; no flag answers the canned board.
// 'offline': no connection at all; 'partial': one issue history met a connection failure;
// 'grown': GROWN_PULL; 'auth-failed' and 'oauth-renewal-auth-failed': Jira refuses the sign-in;
// 'all-connection-failed' and 'all-refused': every issue history failed, by a connection failure or
// because Jira refused to give the histories.
type Mode = 'offline' | 'partial' | 'grown' | 'auth-failed' | 'oauth-renewal-auth-failed'
  | 'all-connection-failed' | 'all-refused' | 'signed-out';

async function installStub(page: Page) {
  await page.addInitScript(({ canned, partial, grown, allFailed, site, ada, credentials, flag }) => {
    class FakeChannel { onmessage: ((m: unknown) => void) | null = null; send(m: unknown) { this.onmessage?.(m); } }
    const w = window as any;
    w.__TAURI_CALLS__ = [];
    let statusChannel: FakeChannel | null = null;
    w.__emitJiraStatus = (status: unknown) => statusChannel?.onmessage?.(status);
    const mode = () => sessionStorage.getItem(flag);
    const disconnected = { connected: false, site: null, credentials: { ...credentials, remembered: false } };
    w.__TAURI__ = { core: {
      Channel: FakeChannel,
      invoke: async (cmd: string, args: any) => {
        w.__TAURI_CALLS__.push(cmd);
        if (cmd === 'jira_session_status') {
          statusChannel = args?.onStatus ?? null;
          return mode() === 'signed-out' ? disconnected : { connected: true, site, method: 'basic', account: ada, credentials };
        }
        if (cmd === 'jira_disconnect') return disconnected;
        if (cmd === 'jira_fields') return [];
        if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
        if (cmd === 'jira_boards') return { values: [{ id: 11, name: 'Team board', location: { projectKey: 'TEAM' } }] };
        if (cmd === 'jira_board_config') {
          if (mode() === 'offline') throw { kind: 'network-error' };
          return null;
        }
        if (cmd === 'jira_fetch') {
          const refused = ({ offline: 'network-error', 'auth-failed': 'auth-failed', 'oauth-renewal-auth-failed': 'oauth-renewal-auth-failed' } as Record<string, string>)[mode() ?? ''];
          if (refused) throw { kind: refused, endpoint: 'search' };
          return mode() === 'partial' ? partial : mode() === 'grown' ? grown : (allFailed as Record<string, unknown>)[mode() ?? ''] ?? canned;
        }
        return null;
      },
    } };
  }, { canned: CANNED, partial: PARTIAL_PULL, grown: GROWN_PULL,
    allFailed: { 'all-connection-failed': ALL_FAILED_PULL('network-error on changelog'), 'all-refused': ALL_FAILED_PULL('forbidden on changelog') },
    site: SITE, ada: ADA, credentials: CREDENTIALS, flag: OFFLINE_FLAG });
}

const setMode = (page: Page, mode: Mode) =>
  page.evaluate(([flag, value]) => sessionStorage.setItem(flag, value), [OFFLINE_FLAG, mode]);

// Sign in as the stub's restored connection, pick the one project and its one board, load the board.
async function pullBoard(page: Page) {
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await expect(page.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
  await page.click('#liveProjectChooserLoad');
  await expect(page.locator('#liveBoardChooser')).toBeVisible();
  await page.click('#liveBoardLoad');
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

// The next delete the page makes on the saved copies' summaries is refused by the device; the one after works.
const refuseNextDelete = (page: Page) => page.evaluate(() => {
  const table = (snapshotsDB as any).boardCopies;
  const original = table.bulkDelete;
  table.bulkDelete = () => {
    table.bulkDelete = original;
    return Promise.reject(new DOMException('blocked', 'UnknownError'));
  };
});

const signInAs = (page: Page, account: { id: string; name: string }) => page.evaluate(
  (status) => (window as any).__emitJiraStatus(status),
  { connected: true, site: SITE, method: 'basic', account, credentials: CREDENTIALS });

test.describe('The last Jira pull saved on the device', () => {
  test('a successful Jira pull is saved on the device under its board and account', async ({ page }) => {
    await installStub(page);
    const before = Date.now();
    await pullBoard(page);

    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const [record] = (await savedCopies(page));
    expect(Object.keys(record).sort()).toEqual(
      ['account', 'accountKey', 'datasetName', 'format', 'id', 'identity', 'live', 'name', 'partial', 'pulledAt', 'repositories', 'restore', 'source']);
    expect(record).toMatchObject({
      id: `jira|${IDENTITY}`,
      source: 'jira',
      format: 2,
      identity: IDENTITY,
      account: `Ada Lovelace on ${SITE}`,
      accountKey: `${SITE}|acc-ada`,
      partial: null,
      restore: { site: SITE, lastPull: { project: 'TEAM', boardId: 11 } },
      repositories: [],
    });
    expect(new Date(record.pulledAt).toISOString()).toBe(record.pulledAt);
    expect(Date.parse(record.pulledAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(record.pulledAt)).toBeLessThanOrEqual(Date.now());
    expect(new Set(record.live.rawRows.map((row: { 'Issue key': string }) => row['Issue key']))).toEqual(new Set(['TEAM-1', 'TEAM-2']));
  });

  test('a Jira pull that met a connection failure is not saved', async ({ page }) => {
    await installStub(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await setMode(page, 'partial');
    await expect(page.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
    await page.click('#liveProjectChooserLoad');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.click('#liveBoardLoad');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => state.livePartial?.failed)).toBe(1);
    expect(await page.evaluate(() => state.liveLoading)).toBe(false);
    expect(await savedCopies(page)).toEqual([]);

    // A pull Jira cannot be reached for at all commits nothing either.
    await setMode(page, 'offline');
    await page.reload();
    await expect.poll(() => page.evaluate(() => (window as any).__TAURI_CALLS__.filter((cmd: string) => cmd === 'jira_fetch').length)).toBe(1);
    await expect.poll(() => page.evaluate(() => state.liveLoading)).toBe(false);
    expect(await savedCopies(page)).toEqual([]);
  });

  test('Disconnect deletes the saved Jira pull, and says how to retry when the device refuses', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);

    await refuseNextDelete(page);
    await page.click('#liveBoardBtn');
    await page.click('#liveDisconnectBtn');
    const status = page.locator('#liveConnectStatus');
    await expect(status).toHaveText(BOARD_DELETE_FAILED);
    await expect(status).toHaveClass(/live-connect-error/);
    expect(await savedCopies(page)).toHaveLength(1);

    await page.evaluate(flag => sessionStorage.setItem(flag, 'signed-out'), OFFLINE_FLAG);
    await page.reload();
    await expect(page.locator('#liveConnectSignIn')).toBeVisible();
    await expect(page.locator('#dashboardContent')).toBeHidden();
    expect(await savedCopies(page)).toHaveLength(1);

    // A later connected launch still offers Disconnect to retry deletion.
    await page.evaluate(flag => sessionStorage.removeItem(flag), OFFLINE_FLAG);
    await page.reload();
    await expect(page.locator('#liveProjectDisconnect')).toBeVisible({ timeout: 10_000 });
    await page.click('#liveProjectDisconnect');
    await expect.poll(() => savedCopies(page)).toEqual([]);
  });

  test('Desktop reopens a board loaded again after Disconnect could not delete its copy', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const saved = await savedCopies(page);

    await refuseNextDelete(page);
    await page.click('#liveBoardBtn');
    await page.click('#liveDisconnectBtn');
    await expect(page.locator('#liveConnectStatus')).toHaveText(BOARD_DELETE_FAILED);

    await setMode(page, 'signed-out');
    await page.reload();
    await page.evaluate(() => jiraRehydrated);
    await expect(page.locator('#liveConnectSignIn')).toBeVisible();
    await expect(page.locator('#dashboardContent')).toBeHidden();
    expect(await savedCopies(page)).toEqual(saved);

    await page.evaluate(flag => sessionStorage.removeItem(flag), OFFLINE_FLAG);
    await pullBoard(page);
    await expect(page.locator('#fileStatus')).toContainText('Team board');

    await page.reload();
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#fileStatus')).toContainText('Team board');
  });

  test('a Jira sign-in to another account deletes the saved Jira pull', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);

    // The same account signing in again keeps the copy.
    await signInAs(page, ADA);
    const kept = await savedCopies(page);
    expect(kept).toHaveLength(1);
    expect(kept![0].accountKey).toBe(`${SITE}|acc-ada`);

    // Another account whose delete the device refuses: the copy stays, and the page says so.
    await refuseNextDelete(page);
    await signInAs(page, GRACE);
    await expect(page.locator('#liveConnectStatus')).toHaveText(OTHER_ACCOUNT_DELETE_FAILED);
    const refused = await savedCopies(page);
    expect(refused).toHaveLength(1);
    expect(refused![0].accountKey).toBe(`${SITE}|acc-ada`);

    // The copy that stayed is never opened while the other account is signed in, even with no reload details.
    await patchSavedCopy(page, `jira|${IDENTITY}`, { restore: null });
    await page.evaluate((id) => (window as any).liveOpenSavedPull(id), `jira|${IDENTITY}`);
    await expect(page.locator('#liveConnectStatus')).toHaveText(`The copy of ${refused![0].name} was saved under Ada Lovelace on ${SITE}, so it is not shown while another account is signed in. Disconnect deletes it.`);
    await expect(stats(page)).not.toContainText('Offline:');

    // The device accepts the next delete.
    await signInAs(page, GRACE);
    await expect.poll(() => savedCopies(page)).toEqual([]);
  });

  test('an open of another account\'s copy that a CSV upload supersedes paints nothing', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    await refuseNextDelete(page);
    await signInAs(page, GRACE);
    await expect(page.locator('#liveConnectStatus')).toHaveText(OTHER_ACCOUNT_DELETE_FAILED);

    // The read of the copy is held at the device while a CSV is uploaded; the open then finishes.
    await installHoldBoardCopy(page);
    await page.evaluate((id) => {
      const w = window as any;
      w.__hold = w.holdBoardCopy('get');
      w.__opening = w.liveOpenSavedPull(id);
    }, `jira|${IDENTITY}`);
    await page.evaluate(() => (window as any).__hold.reached);
    await page.locator('#fileInput').setInputFiles(CONSTANT_CSV);
    await expect(page.locator('#fileStatus')).toContainText(path.basename(CONSTANT_CSV), { timeout: 10_000 });
    await page.evaluate(async () => {
      (window as any).__hold.release();
      await (window as any).__opening;
    });

    await expect(page.locator('#liveConnectStatus')).not.toContainText('was saved under');
    await expect(page.locator('#fileStatus')).toContainText(path.basename(CONSTANT_CSV));
  });

  test('Boards lists no copy saved under another account, before and after its deletion is refused', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const panel = page.locator('#boardSwitcherPanel');
    const adas = panel.locator('ul.board-switcher-list li.board-switcher-row').filter({ hasText: /Team board|Ada Lovelace/ });
    await page.locator('#boardSwitcherBtn').click();
    await expect(panel).toHaveClass(/\bopen\b/);
    await expect(adas).toHaveCount(1);

    // The account changes while the cleanup of another account's copies is held at the device, and its delete is refused.
    await refuseNextDelete(page);
    await installHoldBoardCopy(page);
    await page.evaluate(() => { (window as any).__hold = (window as any).holdBoardCopy('cleanup'); });
    await signInAs(page, GRACE);
    await page.evaluate(() => (window as any).__hold.reached);
    await expect(adas).toHaveCount(0);

    await page.evaluate(() => (window as any).__hold.release());
    await expect(page.locator('#liveConnectStatus')).toHaveText(OTHER_ACCOUNT_DELETE_FAILED);
    expect(await savedCopies(page)).toHaveLength(1);
    await expect(adas).toHaveCount(0);
    await expect(panel.locator('p.board-switcher-status[role="status"]'))
      .toHaveText('1 board saved under another account is not listed while you are signed in. Disconnect deletes it.');
  });
});

const stats = (page: Page) => page.locator('#fileStatus .file-status__stats');
const fetchCalls = (page: Page) => page.evaluate(() =>
  (window as any).__TAURI_CALLS__.filter((cmd: string) => cmd === 'jira_fetch').length);
// The note's own words, whatever the time; the board's issue count follows it.
const offlineStats = (issues: number) =>
  new RegExp(`^Offline: showing data from .+ · Ada Lovelace on team\\.atlassian\\.net · ${issues} issues$`);

// What the reader sees of the board: the Cycle Time and Lead Time figures and the charts drawn.
const boardView = (page: Page) => page.evaluate(() => ({
  cycle: document.querySelector('.kpi[data-tile-id="cycle"] .kpi-value')?.textContent ?? null,
  lead: document.querySelector('.kpi[data-tile-id="lead"] .kpi-value')?.textContent ?? null,
  charts: [...document.querySelectorAll<HTMLCanvasElement>('#dashboardContent canvas')]
    .filter(canvas => canvas.id && canvas.checkVisibility()).map(canvas => canvas.id).sort(),
}));

async function refresh(page: Page) {
  await page.click('#liveBoardBtn');
  await page.click('#liveRefreshBtn');
}

// The Refresh dock's failed state: the read reached Jira's answer and was refused.
async function expectRefreshRefused(page: Page, sentence: string) {
  await expect(page.locator('#liveRefreshStatus')).toHaveText(sentence);
  await expect(page.locator('#liveRefreshDismiss')).toBeVisible();
}

const setSavedAccountKey = (page: Page, accountKey: string) => patchSavedCopy(page, `jira|${IDENTITY}`, { accountKey });

test.describe('The saved Jira pull shown when Jira cannot be reached', () => {
  test('a reload that cannot reach Jira shows the saved board with the offline note and the same Cycle Time and Lead Time', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    await expect(stats(page)).toHaveText('2 issues');
    const online = await boardView(page);
    expect(online.cycle).toBeTruthy();
    expect(online.lead).toBeTruthy();
    expect(online.charts.length).toBeGreaterThan(0);

    await setMode(page, 'offline');
    await page.reload();
    await expect.poll(() => fetchCalls(page)).toBe(1);
    await expect(stats(page)).toHaveText(offlineStats(2), { timeout: 10_000 });
    await expect(page.locator('#dashboardContent')).toBeVisible();
    await expect.poll(() => boardView(page)).toEqual(online);
  });

  test('a Refresh that cannot reach Jira shows the saved board, and the next successful Refresh removes the note', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-03-10T14:32:00Z'));
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const [first] = (await savedCopies(page));
    expect(first.pulledAt).toBe('2026-03-10T14:32:00.000Z');

    await setMode(page, 'offline');
    await refresh(page);
    await expect(stats(page)).toHaveText(offlineStats(2));
    await expect(page.locator('#liveRefreshDock')).toBeHidden();

    await page.clock.setFixedTime(new Date('2026-03-10T15:00:00Z'));
    await setMode(page, 'grown');
    await refresh(page);
    await expect(stats(page)).toHaveText('3 issues');
    await expect(page.locator('#fileStatus')).not.toContainText('Offline:');
    await expect.poll(async () => (await savedCopies(page)).map(record => record.pulledAt)).toEqual(['2026-03-10T15:00:00.000Z']);
    const [replaced] = (await savedCopies(page));
    expect(new Set(replaced.live.rawRows.map((row: { 'Issue key': string }) => row['Issue key']))).toEqual(new Set(['TEAM-1', 'TEAM-2', 'TEAM-3']));
  });

  test('a Jira pull whose issue histories met connection failures shows the saved board', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const saved = await savedCopies(page);

    // The answer holds one surviving issue; the saved board's two are shown instead.
    await setMode(page, 'partial');
    await refresh(page);
    await expect(stats(page)).toHaveText(offlineStats(2));
    expect(await fetchCalls(page)).toBe(2);
    expect(await savedCopies(page)).toEqual(saved);
  });

  test('a refused Jira sign-in never falls back to the saved board', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const saved = await savedCopies(page);

    for (const [mode, sentence] of [['auth-failed', AUTH_FAILED], ['oauth-renewal-auth-failed', RENEWAL_REJECTED]] as const) {
      await setMode(page, mode);
      await refresh(page);
      await expectRefreshRefused(page, sentence);
      await expect(stats(page)).toHaveText('2 issues');
      await expect(page.locator('#fileStatus')).not.toContainText('Offline:');
      await page.click('#liveRefreshDismiss');
    }
    expect(await fetchCalls(page)).toBe(3);
    expect(await savedCopies(page)).toEqual(saved);

    // The same copy is shown when Jira cannot be reached, so only the refusal kept it off screen.
    await setMode(page, 'offline');
    await refresh(page);
    await expect(stats(page)).toHaveText(offlineStats(2));
  });

  test('a corrupt saved Jira pull is never shown', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const [saved] = (await savedCopies(page));
    await patchSavedCopy(page, `jira|${IDENTITY}`, { pulledAt: 'not a date' });

    await setMode(page, 'offline');
    await page.reload();
    await expect(page.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
    expect(await fetchCalls(page)).toBe(1);
    await expect(page.locator('#dashboardContent')).toBeHidden();
    await expect(page.locator('#fileStatus')).not.toContainText('Offline:');
    expect((await savedCopies(page)).map(record => record.pulledAt)).toEqual(['not a date']);

    // The same copy with its time intact is shown, so only the corruption kept it off screen.
    await patchSavedCopy(page, `jira|${IDENTITY}`, { pulledAt: saved.pulledAt });
    await page.reload();
    await expect.poll(() => fetchCalls(page)).toBe(1);
    await expect(stats(page)).toHaveText(offlineStats(2), { timeout: 10_000 });
  });

  test('a Refresh that cannot reach Jira never shows a copy saved under another account', async ({ page }) => {
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    await setSavedAccountKey(page, `${SITE}|acc-grace`);

    await setMode(page, 'offline');
    await refresh(page);
    await expectRefreshRefused(page, UNREACHABLE);
    await expect(stats(page)).toHaveText('2 issues');
    await expect(page.locator('#fileStatus')).not.toContainText('Offline:');
    expect((await savedCopies(page)).map(record => record.accountKey)).toEqual([`${SITE}|acc-grace`]);

    // The same copy under the signed-in account is shown, so only the account kept it off screen.
    await setSavedAccountKey(page, `${SITE}|acc-ada`);
    await page.click('#liveRefreshDismiss');
    await refresh(page);
    await expect(stats(page)).toHaveText(offlineStats(2));
  });

  test('the offline note names the pull time as today, yesterday or its date, and the account', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-03-10T14:32:00Z'));
    await installStub(page);
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    await setMode(page, 'offline');

    for (const [now, when] of [
      ['2026-03-10T18:00:00Z', '2:32 PM today'],
      ['2026-03-11T14:32:00Z', '2:32 PM yesterday'],
      ['2026-03-13T14:32:00Z', '2:32 PM on Mar 10'],
    ] as const) {
      await page.clock.setFixedTime(new Date(now));
      await page.reload();
      await expect(stats(page)).toHaveText(`Offline: showing data from ${when} · Ada Lovelace on team.atlassian.net · 2 issues`, { timeout: 10_000 });
    }
  });
});

test.describe('A pull whose every issue history failed', () => {
  // The first pull ever: no copy is saved, so nothing can stand in for the refused board.
  async function pullWithEveryHistoryFailed(page: Page, mode: Mode) {
    await installStub(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await setMode(page, mode);
    await expect(page.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
    await page.click('#liveProjectChooserLoad');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.click('#liveBoardLoad');
  }

  test('with no saved board, a pull whose every issue history met a connection failure says Jira could not be reached', async ({ page }) => {
    await pullWithEveryHistoryFailed(page, 'all-connection-failed');
    await expect(page.locator('#liveConnectStatus')).toHaveText(
      'Couldn’t reach Jira to read the history of any of the 2 issues in TEAM. Check your connection, then try again.');
  });

  test('a pull whose every issue history was refused still names permission', async ({ page }) => {
    await pullWithEveryHistoryFailed(page, 'all-refused');
    await expect(page.locator('#liveConnectStatus')).toHaveText(
      'Couldn’t load any of the 2 issues in TEAM — you may not have permission to read issue history.');
  });
});

// ── RESTART ───────────────────────────────────────────────────────────────────────────────
// A restart (`restart` in _helpers.ts) is a new page in the same browser context, answering every command from a
// script through `installScriptStub`. The oracle is the page before the restart and the stubs' accounts.
const credentials = (over: Record<string, unknown> = {}) =>
  ({ remembered: true, issue: null, savePending: false, cleanupPending: false, restorePending: false, ...over });
const jiraConnected = (account: { id: string; name: string }) =>
  ({ connected: true, site: SITE, method: 'basic', account, credentials: credentials() });
// The saved Jira sign-in at startup: still being checked; not checked for want of a connection; refused; none saved.
const JIRA_PENDING = { connected: false, site: null, credentials: credentials({ restorePending: true }) };
const JIRA_UNREACHABLE = { connected: false, site: null, method: 'basic', credentials: credentials({ issue: 'network' }) };
const JIRA_REFUSED = { connected: false, site: null, method: 'basic', credentials: credentials({ issue: 'auth-failed' }) };
const JIRA_NONE = { connected: false, site: null, credentials: credentials({ remembered: false }) };
const githubSignedIn = (login: string) => ({ connected: true, login, saved: 'remembered' });
const githubSignedOut = (saved: string) => ({ connected: false, login: null, saved });

const jiraPullScript = (account: { id: string; name: string }): Script => ({
  jira_session_status: { ok: jiraConnected(account) },
  jira_fields: { ok: [] },
  jira_projects: { ok: { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] } },
  jira_boards: { ok: { values: [{ id: 11, name: 'Team board', location: { projectKey: 'TEAM' } }] } },
  jira_board_config: { ok: null },
  jira_fetch: { ok: CANNED },
});

const PROJECT_READ = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'github-projects-current.json'), 'utf8')).expected;
const PROJECT_URL = 'https://github.com/orgs/flowgauge-labs/projects/7';
const PROJECT_SCRIPT: Script = githubProjectScript(PROJECT_READ);
const UNREACHABLE_GITHUB = 'Couldn’t reach GitHub. Check your connection and try again.';
const SAVED_DATA_KEPT = 'Could not clear CI results and pull requests another GitHub account may have saved on this device. Any left stay hidden while you are signed in; Disconnect tries to delete them.';
const DEVICE_BEGIN = { userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device', expiresIn: 899, interval: 5, browserOpened: true };
// A usage file whose Turns all sit in one repository, so the Usage view offers its sign-in controls.
const USAGE_LEDGER = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'compare.jsonl'), 'utf8');
const USAGE_REPOSITORY = 'github.com/flowgauge-labs/flow-metrics-dashboard';

// The usage commands answer as Rust does over `store`: usage_extent its extent and usage_summary the summary of the
// query it is sent as the page receives it, both worked out by the reference engine after the script stub has recorded the call.
async function installUsageStore(page: Page, store: string) {
  await injectUsageReferenceEngine(page);
  await page.addInitScript((store: string) => {
    const w = window as any;
    const invoke = w.__TAURI__.core.invoke;
    const engine = () => (w.__usageEngine ??= w.usageReferenceEngine());
    w.__TAURI__.core.invoke = (cmd: string, args: any) => {
      if (cmd === 'usage_extent') return invoke(cmd, args).then(() => ({ ...engine().extent(store), revision: 0 }));
      if (cmd === 'usage_summary') return invoke(cmd, args).then(() => engine().wire(engine().summary(args.query, store), args.query, store));
      return invoke(cmd, args);
    };
  }, store);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The offline note naming `account`, whatever the time, with the dataset's own stats after it.
const offlineNote = (account: string, issues: string) =>
  new RegExp(`^Offline: showing data from .+ · ${escapeRegExp(account)} · ${escapeRegExp(issues)}$`);
const emitJiraStatus = (page: Page, status: unknown) =>
  page.evaluate((status) => (window as any).__emitJiraStatus(status), status);
const errorBanner = (page: Page) => page.getByRole('alert').locator('.error-banner-message');
const savedOf = async (page: Page, source: string) => (await savedCopies(page)).filter(record => record.source === source);
const jiraNotice = (page: Page) => page.locator('#liveCredentialNotice');
const githubNotice = (page: Page) => page.locator('#githubCredentialNotice');
const showSavedBoard = (page: Page) => jiraNotice(page).getByRole('button', { name: 'Show saved board', exact: true });
const showSavedProject = (page: Page) => githubNotice(page).getByRole('button', { name: 'Show saved Project', exact: true });
const pickTab = (page: Page, name: 'Jira' | 'GitHub') => page.getByRole('tab', { name, exact: true }).click();

// The board as drawn once it has finished painting: two reads in a row agree.
async function settledView(page: Page) {
  let previous = '';
  await expect.poll(async () => {
    const now = JSON.stringify(await boardView(page));
    const stable = now === previous;
    previous = now;
    return stable;
  }, { intervals: [250, 250, 500, 1000] }).toBe(true);
  const view = await boardView(page);
  expect(view.cycle).toBeTruthy();
  expect(view.lead).toBeTruthy();
  expect(view.charts.length).toBeGreaterThan(0);
  return view;
}

// From the start screen, load the Project and wait until its read is saved on the device.
async function loadProject(page: Page) {
  await pickTab(page, 'GitHub');
  await page.locator('#githubProjectUrl').fill(PROJECT_URL);
  await page.locator('#githubProjectLoad').click();
  await expect.poll(async () => (await savedOf(page, 'github-project')).length, { timeout: 10_000 }).toBe(1);
}

// A Project read to completion under `login` on a fresh page, over the usage store `usageStore` when one is given: what
// it saved, its figures and charts, and its stats.
async function pullProject(page: Page, login: string, script: Script = {}, usageStore?: string) {
  await installScriptStub(page, { github_session_status: { ok: githubSignedIn(login) }, ...PROJECT_SCRIPT, ...script });
  if (usageStore !== undefined) await installUsageStore(page, usageStore);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await loadProject(page);
  await expect(stats(page)).toHaveText(/^\d+ issues$/);
  const view = await settledView(page);
  return { saved: await savedCopies(page), view, issues: await stats(page).innerText() };
}

test.describe('The saved copies after a restart', () => {
  test('a restart with no connection shows the saved Jira board with the offline note, after a pending check, and a sign-in to another account withdraws it', async ({ page }) => {
    await installScriptStub(page, jiraPullScript({ id: 'acc-ada', name: 'Ada <b>Lovelace</b>' }));
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    await expect(stats(page)).toHaveText('2 issues');
    const online = await settledView(page);

    const next = await restart(page, { jira_session_status: { ok: JIRA_PENDING } });
    await expect(jiraNotice(next)).toContainText('Checking your saved Jira sign-in…');
    await expect(next.locator('#emptyState')).toBeVisible();
    await expect(next.locator('#fileStatus')).not.toContainText('Offline:');

    // The check settles: the saved sign-in could not be checked for want of a connection.
    await emitJiraStatus(next, JIRA_UNREACHABLE);
    await expect(stats(next)).toHaveText(offlineNote(`Ada <b>Lovelace</b> on ${SITE}`, '2 issues'), { timeout: 10_000 });
    await expect(next.locator('#fileStatus b')).toHaveCount(0);
    await expect(next.locator('#dashboardContent')).toBeVisible();
    await expect.poll(() => boardView(next)).toEqual(online);

    // Another account signs in: the copy leaves the screen and the device.
    await emitJiraStatus(next, jiraConnected(GRACE));
    await expect(next.locator('#emptyState')).toBeVisible();
    await expect(next.locator('#fileStatus')).not.toContainText('Offline:');
    await expect.poll(() => savedCopies(next)).toEqual([]);
  });

  test('a restart whose saved Jira sign-in was refused shows and offers no saved board and keeps the copy', async ({ page }) => {
    await installScriptStub(page, jiraPullScript(ADA));
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const saved = await savedCopies(page);

    const next = await restart(page, { jira_session_status: { ok: JIRA_REFUSED } });
    await expect(jiraNotice(next)).toContainText('Jira rejected the saved sign-in.');
    expect(await savedCopies(next)).toEqual(saved);
    await expect(showSavedBoard(next)).toHaveCount(0);
    await expect(next.locator('#emptyState')).toBeVisible();
    await expect(next.locator('#dashboardContent')).toBeHidden();
    await expect(next.locator('#fileStatus')).not.toContainText('Offline:');
  });

  test('Desktop reopens a saved Jira board without saved sign-in', async ({ page }) => {
    await installScriptStub(page, jiraPullScript(ADA));
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    await expect(stats(page)).toHaveText('2 issues');
    const online = await settledView(page);
    const saved = await savedCopies(page);

    const next = await restart(page, { jira_session_status: { ok: JIRA_NONE } });
    await expect(next.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(stats(next)).toHaveText(offlineNote(`Ada Lovelace on ${SITE}`, '2 issues'));
    await expect.poll(() => boardView(next)).toEqual(online);
    expect(await savedCopies(next)).toEqual(saved);
    expect(await fetchCalls(next)).toBe(0);
  });

  test('a restart with no connection shows the saved GitHub Project with the offline note and its login', async ({ page }) => {
    const online = await pullProject(page, 'octocat');

    const next = await restart(page, { jira_session_status: { ok: JIRA_NONE }, github_session_status: { ok: githubSignedOut('unchecked') } });
    await expect(stats(next)).toHaveText(offlineNote('@octocat', online.issues), { timeout: 10_000 });
    await expect(next.locator('#dashboardContent')).toBeVisible();
    await expect.poll(() => boardView(next)).toEqual(online.view);
    expect(await savedCopies(next)).toEqual(online.saved);
  });

  test('a restart whose saved GitHub sign-in ended shows and offers no saved Project and keeps it, and with no saved sign-in opens it', async ({ page }) => {
    const online = await pullProject(page, 'octocat');

    const ended = await restart(page, { jira_session_status: { ok: JIRA_NONE }, github_session_status: { ok: githubSignedOut('ended') } });
    await pickTab(ended, 'GitHub');
    await expect(githubNotice(ended)).toContainText('Your saved GitHub sign-in has ended. Connect again.');
    expect(await savedCopies(ended)).toEqual(online.saved);
    await expect(showSavedProject(ended)).toHaveCount(0);
    await expect(ended.locator('#emptyState')).toBeVisible();
    await expect(ended.locator('#fileStatus')).not.toContainText('Offline:');

    const none = await restart(ended, { jira_session_status: { ok: JIRA_NONE }, github_session_status: { ok: githubSignedOut('none') } });
    await expect(none.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(stats(none)).toHaveText(offlineNote('@octocat', online.issues));
    await expect.poll(() => boardView(none)).toEqual(online.view);
    expect(await savedCopies(none)).toEqual(online.saved);
  });

  test('after an offline restart the newer copy shows first and the other opens from the start screen', async ({ page }) => {
    await installScriptStub(page, { ...jiraPullScript(ADA), github_session_status: { ok: githubSignedIn('octocat') }, ...PROJECT_SCRIPT });
    await pullBoard(page);
    await expect.poll(async () => (await savedOf(page, 'jira')).length).toBe(1);
    await expect(stats(page)).toHaveText('2 issues');
    const board = await settledView(page);
    const [jira] = await savedOf(page, 'jira');

    // The Project is read after the board, so its copy is the newer.
    await expect.poll(() => page.evaluate(() => Date.now())).toBeGreaterThan(Date.parse(jira.pulledAt));
    await page.locator('.file-chip__eject').click();
    await loadProject(page);
    await expect(stats(page)).toHaveText(/^\d+ issues$/);
    const project = await settledView(page);
    const issues = await stats(page).innerText();
    const saved = await savedCopies(page);
    expect(saved).toHaveLength(2);

    const next = await restart(page, { jira_session_status: { ok: JIRA_UNREACHABLE }, github_session_status: { ok: githubSignedOut('unchecked') } });
    await expect(stats(next)).toHaveText(offlineNote('@octocat', issues), { timeout: 10_000 });
    await expect.poll(() => boardView(next)).toEqual(project);

    await next.locator('.file-chip__eject').click();
    await expect(next.locator('#emptyState')).toBeVisible();
    await pickTab(next, 'Jira');
    await showSavedBoard(next).click();
    await expect(stats(next)).toHaveText(offlineNote(`Ada Lovelace on ${SITE}`, '2 issues'));
    await expect.poll(() => boardView(next)).toEqual(board);

    await next.locator('.file-chip__eject').click();
    await expect(next.locator('#emptyState')).toBeVisible();
    await pickTab(next, 'GitHub');
    await showSavedProject(next).click();
    await expect(stats(next)).toHaveText(offlineNote('@octocat', issues));
    await expect.poll(() => boardView(next)).toEqual(project);
    expect(await savedCopies(next)).toEqual(saved);
  });

  test('a saved Jira board does not take over after a GitHub load failed while the Jira check was pending', async ({ page }) => {
    await installScriptStub(page, jiraPullScript(ADA));
    await pullBoard(page);
    await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
    const saved = await savedCopies(page);

    const next = await restart(page, {
      jira_session_status: { ok: JIRA_PENDING },
      github_session_status: { ok: githubSignedIn('octocat') },
      github_project_fetch: { err: { kind: 'network-error' }, hold: true },
    });
    await expect(jiraNotice(next)).toContainText('Checking your saved Jira sign-in…');
    await pickTab(next, 'GitHub');
    await next.locator('#githubProjectUrl').fill(PROJECT_URL);
    await next.locator('#githubProjectLoad').click();
    await expect(next.locator('#githubConnectStatus')).toHaveText(GITHUB_PROJECT_READING);
    await next.evaluate(() => (window as any).__release('github_project_fetch'));
    await expect(next.locator('#githubConnectStatus')).toHaveText(UNREACHABLE_GITHUB);

    // The Jira check settles only now, unable to reach Jira: the board is offered, never shown.
    await emitJiraStatus(next, JIRA_UNREACHABLE);
    await pickTab(next, 'Jira');
    await expect(showSavedBoard(next)).toBeVisible({ timeout: 10_000 });
    await expect(next.locator('#emptyState')).toBeVisible();
    await expect(next.locator('#dashboardContent')).toBeHidden();
    await expect(next.locator('#fileStatus')).not.toContainText('Offline:');
    expect(await savedCopies(next)).toEqual(saved);
  });

  // Mutation: call githubPaintConnected at the device caller.
  test('connecting another GitHub login withdraws the saved Project on screen even after Disconnect deleted it', async ({ page }) => {
    const online = await pullProject(page, 'ada-l', {
      github_project_fetch: [PROJECT_SCRIPT.github_project_fetch as Step, { err: { kind: 'network-error' } }],
      github_disconnect: { ok: { saved: 'forgotten', unremoved: [] } },
      github_device_begin: { ok: DEVICE_BEGIN },
      github_device_wait: { ok: { login: 'hubot', saved: 'remembered', savedDataKept: true } },
    }, USAGE_LEDGER);

    // Load the same address with no connection: the saved Project shows under its login.
    await page.locator('.file-chip__eject').click();
    await expect(page.locator('#githubProjectUrl')).toBeVisible();
    await page.locator('#githubProjectUrl').fill(PROJECT_URL);
    await page.locator('#githubProjectLoad').click();
    await expect(stats(page)).toHaveText(offlineNote('@ada-l', online.issues));

    // Disconnect from the Usage view, where the sign-in controls sit on the Delivery & PRs view while a dataset shows.
    await showUsageTab(page);
    await pickUsageRepo(page, USAGE_REPOSITORY);
    await pickUsageSubview(page, 'Delivery & PRs');
    await page.locator('#usageGithubDetails summary').click();
    await page.locator('#usageGithubDetails #githubDisconnectBtn').click();
    await expect.poll(() => savedOf(page, 'github-project')).toEqual([]);
    await expect(stats(page)).toHaveText(/^Offline:/);

    // Another login connects: the copy on screen is withdrawn though its record is already gone.
    await page.locator('#usageGithubDetails #githubConnectBtn').click();
    await expect(page.locator('#githubConnectedLine')).toContainText('Connected to GitHub as hubot.');
    // Withdrawal leaves no board, so Usage closes to the start screen.
    await expect(page.locator('#usageView')).toBeHidden();
    await expect(page.locator('#emptyState')).toBeVisible();
    await expect(page.locator('#fileStatus')).not.toContainText('Offline:');
    // The sign-in could not clear the other login's rows, and the page says so.
    await expect(errorBanner(page)).toBeVisible();
    await expect(errorBanner(page)).toHaveText(SAVED_DATA_KEPT);
  });

  test('a restart that cannot read the saved copies says so for each source, and shows and offers neither', async ({ page }) => {
    const script: Script = { jira_session_status: { ok: JIRA_NONE }, github_session_status: { ok: githubSignedOut('none') } };
    const JIRA_UNREADABLE = 'The board copy saved on this device could not be read, so it cannot be shown. Once you are connected, loading a board replaces it and Disconnect deletes it.';
    const GITHUB_UNREADABLE = 'The Project copy saved on this device could not be read, so it cannot be shown. Once you are connected, loading a Project replaces it and Disconnect deletes it.';
    await installScriptStub(page, script);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await expect.poll(() => savedCopies(page)).toEqual([]);
    // A copy in an unknown format is one the store refuses as invalid, one per source.
    for (const [source, identity] of [['jira', IDENTITY], ['github-project', PROJECT_URL]]) {
      await seedSavedCopy(page, { id: `${source}|${identity}`, source, format: 0, identity, account: '', accountKey: '', pulledAt: '',
        name: '', datasetName: null, partial: null, restore: null, repositories: [] }, null);
    }

    const next = await restart(page, script);
    const jiraStatus = next.locator('#liveConnectStatus');
    await expect(jiraStatus).toHaveText(JIRA_UNREADABLE, { timeout: 10_000 });
    await expect(jiraStatus).toHaveClass(/live-connect-error/);
    await expect(showSavedBoard(next)).toHaveCount(0);

    await pickTab(next, 'GitHub');
    await expect(next.locator('#githubConnectStatus')).toHaveText(GITHUB_UNREADABLE);
    await expect(showSavedProject(next)).toHaveCount(0);
    await expect(next.locator('#emptyState')).toBeVisible();
    await expect(jiraStatus).toHaveText(JIRA_UNREADABLE);
    expect(await savedCopies(next)).toHaveLength(2);
  });
});

// ── DELETE SAVED COPY ─────────────────────────────────────────────────────────────────────
// The control that removes a source's saved copy from the device with no connection: beside the start-screen offer, and,
// while a saved copy shows, in the Filters drawer. Neither runs a native command, so the call log must not grow.
const DELETE_FAILED = 'Could not delete the copy saved on this device (UnknownError). Press Delete saved copy again, or Disconnect.';
const DRAWER_NOTE = 'Closes this Project and deletes the copy saved on this device for offline use. No connection is needed.';
const toolCalls = (page: Page) => page.evaluate(() => (window as any).__TAURI_CALLS__.length as number);
const deleteSavedCopy = (page: Page) => jiraNotice(page).getByRole('button', { name: 'Delete saved copy', exact: true });
// The drawer opens through the app's own function, as a reader's Filters button does.
const openDrawer = (page: Page) => page.evaluate(() => (window as any).openFiltersDrawer());
const closeDrawer = (page: Page) => page.evaluate(() => (window as any).closeFiltersDrawer());

test.describe('Delete saved copy', () => {
  test('Delete saved copy removes the offered Jira board from the device with no connection, and says so when the device refuses', async ({ page }) => {
    await installScriptStub(page, jiraPullScript(ADA));
    await pullBoard(page);
    await expect.poll(async () => (await savedOf(page, 'jira')).length).toBe(1);
    const saved = await savedCopies(page);

    // Eject keeps the chooser on the next launch, with the copy and its delete in the manual offer.
    await page.locator('.file-chip__eject').click();
    const next = await restart(page, { jira_session_status: { ok: JIRA_NONE } });
    await pickTab(next, 'Jira');
    await expect(showSavedBoard(next)).toBeVisible({ timeout: 10_000 });
    await expect(deleteSavedCopy(next)).toBeVisible();
    await expect(deleteSavedCopy(next)).toHaveClass(/btn-danger/);
    const calls = await toolCalls(next);

    // The device refuses the first delete: the page says so, keeps both buttons and the copy.
    await refuseNextDelete(next);
    await deleteSavedCopy(next).click();
    await expect(next.locator('#liveConnectStatus')).toHaveText(DELETE_FAILED);
    await expect(showSavedBoard(next)).toBeVisible();
    await expect(deleteSavedCopy(next)).toBeVisible();
    expect(await savedCopies(next)).toEqual(saved);

    // The next press deletes it: the record and both buttons go.
    await deleteSavedCopy(next).click();
    await expect.poll(() => savedCopies(next)).toEqual([]);
    await expect(showSavedBoard(next)).toHaveCount(0);
    await expect(deleteSavedCopy(next)).toHaveCount(0);
    expect(await toolCalls(next)).toBe(calls);
  });

  test('Delete saved copy pressed while the offered board is opening leaves nothing on screen', async ({ page }) => {
    await installScriptStub(page, jiraPullScript(ADA));
    await pullBoard(page);
    await expect.poll(async () => (await savedOf(page, 'jira')).length).toBe(1);

    await page.locator('.file-chip__eject').click();
    const next = await restart(page, { jira_session_status: { ok: JIRA_NONE } });
    await pickTab(next, 'Jira');
    await expect(showSavedBoard(next)).toBeVisible({ timeout: 10_000 });

    // The show's read and the delete are each held at the device, in the order the page makes them: the show reads
    // the copy, then Delete saved copy is pressed, then the read returns, and only then does the delete finish.
    await installHoldBoardCopy(next);
    await next.evaluate(async () => {
      const read = (window as any).holdBoardCopy('get');
      const remove = (window as any).holdBoardCopy('delete');
      const opening = (window as any).liveOpenSavedPull('jira|team.atlassian.net|board:11');
      await read.reached;
      const deleting = (window as any).liveDeleteSavedPull('jira|team.atlassian.net|board:11');
      await remove.reached;
      read.release();
      await opening;
      remove.release();
      await deleting;
    });

    await expect(next.locator('#emptyState')).toBeVisible();
    await expect(next.locator('#fileStatus')).not.toContainText('Offline:');
    await expect(showSavedBoard(next)).toHaveCount(0);
    await expect.poll(() => savedCopies(next)).toEqual([]);
  });

  test('a copy offered again while Delete saved copy is pending is withdrawn when the delete succeeds', async ({ page }) => {
    await installScriptStub(page, jiraPullScript(ADA));
    await pullBoard(page);
    await expect.poll(async () => (await savedOf(page, 'jira')).length).toBe(1);

    await page.locator('.file-chip__eject').click();
    const next = await restart(page, { jira_session_status: { ok: JIRA_NONE } });
    await pickTab(next, 'Jira');
    await expect(showSavedBoard(next)).toBeVisible({ timeout: 10_000 });

    // A startup read of the copy is held at the device, then Delete saved copy is pressed and its delete held too.
    // The read returns first and offers the copy again while the delete is pending; only then does the delete finish.
    await installHoldBoardCopy(next);
    await next.evaluate(async () => {
      const read = (window as any).holdBoardCopy('get');
      const remove = (window as any).holdBoardCopy('delete');
      const startup = liveBoardStartupContext();
      const starting = liveShowSavedPullAtStart([
        { source: JIRA_SOURCE, surface: LIVE_PROGRESS_TARGETS.connect, start: Promise.resolve('offer') },
      ], startup, Promise.resolve());
      await read.reached;
      (document.querySelector('#liveCredentialNotice [data-saved-pull] .btn-danger') as HTMLElement).click();
      await remove.reached;
      read.release();
      await starting;
      if (!document.querySelector('#liveCredentialNotice [data-saved-pull]')) throw new Error('the read did not offer the copy again');
      remove.release();
    });

    await expect(next.locator('#liveCredentialNotice [data-saved-pull]')).toHaveCount(0);
    await expect(showSavedBoard(next)).toHaveCount(0);
    await expect(deleteSavedCopy(next)).toHaveCount(0);
    await expect(next.locator('#emptyState')).toBeVisible();
    await expect(next.locator('#fileStatus')).not.toContainText('Offline:');
    await expect.poll(() => savedCopies(next)).toEqual([]);
  });

  // Mutation: call githubPaintConnected at the retry caller alone.
  test('Delete saved copy in the Filters drawer withdraws the shown saved Project and deletes it with no connection', async ({ page }) => {
    const online = await pullProject(page, 'ada-l');

    // A Project read live has no saved copy on screen, so its drawer offers no delete.
    await openDrawer(page);
    await expect(page.locator('#sourceChangeBtn')).toBeVisible();
    await expect(page.locator('#sourceDeleteSavedBtn')).toHaveCount(0);
    await closeDrawer(page);

    const next = await restart(page, { jira_session_status: { ok: JIRA_NONE }, github_session_status: { ok: githubSignedOut('unchecked') } });
    await expect(stats(next)).toHaveText(offlineNote('@ada-l', online.issues), { timeout: 10_000 });

    // Re-deriving the rows, as a stage edit does, keeps the copy on screen and its delete in the drawer.
    await next.evaluate(() => { (window as any).normalizeRows(); (window as any).refresh(); });
    await openDrawer(next);
    const button = next.locator('#sourceDeleteSavedBtn');
    await expect(button).toHaveText('Delete saved copy');
    await expect(button).toHaveClass(/btn-danger/);
    await expect(button).toHaveAccessibleDescription(DRAWER_NOTE);
    const calls = await toolCalls(next);

    await button.click();
    await expect(next.locator('#emptyState')).toBeVisible();
    await pickTab(next, 'GitHub');
    await expect(showSavedProject(next)).toHaveCount(0);
    await expect.poll(() => savedOf(next, 'github-project')).toEqual([]);
    expect(await toolCalls(next)).toBe(calls);

    // With no saved copy left, no board shows offline, so nothing retries the sign-in but the button.
    const again = await restart(next, {
      jira_session_status: { ok: JIRA_NONE },
      github_session_status: { ok: githubSignedOut('unchecked') },
      github_session_retry: { ok: { ...githubSignedIn('ada-l'), savedDataKept: true } },
    });
    const retries = () => again.evaluate(() => (window as any).__TAURI_CALLS__.filter((cmd: string) => cmd === 'github_session_retry').length as number);
    await pickTab(again, 'GitHub');
    const tryAgain = githubNotice(again).getByRole('button', { name: 'Try again', exact: true });
    await expect(tryAgain).toBeVisible();
    expect(await retries()).toBe(0);
    await tryAgain.click();
    await expect(again.locator('#githubConnectedLine')).toBeVisible();
    await expect(again.locator('#githubConnectedLine')).toContainText('Connected to GitHub as ada-l.');
    expect(await retries()).toBe(1);
    await expect(errorBanner(again)).toBeVisible();
    await expect(errorBanner(again)).toHaveText(SAVED_DATA_KEPT);
  });

  // Mutation: stack the source rail above the pane at every width.
  test('the saved Jira board offer stays readable and its actions reachable at 900 by 600 and 390 by 844', async ({ page }) => {
    // An unbroken board name, so the notice has no space to wrap it at.
    const boardName = 'PlatformReliabilityAndInfrastructureOperations';
    await installScriptStub(page, { ...jiraPullScript(ADA),
      jira_boards: { ok: { values: [{ id: 11, name: boardName, location: { projectKey: 'TEAM' } }] } } });
    await pullBoard(page);
    await expect.poll(async () => (await savedOf(page, 'jira')).length).toBe(1);

    await page.locator('.file-chip__eject').click();
    const next = await restart(page, { jira_session_status: { ok: JIRA_NONE } });
    await pickTab(next, 'Jira');
    await expect(showSavedBoard(next)).toBeVisible({ timeout: 10_000 });

    const offer = next.locator('#liveCredentialNotice [data-saved-pull="jira"] .pb-body > span');
    const jiraTab = next.getByRole('tab', { name: 'Jira', exact: true });
    for (const { width, height, rail } of [{ width: 900, height: 600, rail: 'beside' }, { width: 390, height: 844, rail: 'above' }]) {
      const at = `at ${width} by ${height}`;
      await next.setViewportSize({ width, height });

      // Every line of the offer lies inside the card, which clips what runs past it.
      await expect(offer).toContainText(boardName);
      const lines = await offer.evaluate(span => {
        const card = document.getElementById('connectSourceCard')!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(span);
        return [...range.getClientRects()].map(line => ({ pastLeft: card.left - line.left, pastRight: line.right - card.right }));
      });
      expect(lines.length, `offer text lines ${at}`).toBeGreaterThan(0);
      expect(lines.filter(line => line.pastLeft > 0 || line.pastRight > 0), `offer text past the card ${at}`).toEqual([]);

      for (const control of [jiraTab, next.getByRole('tab', { name: 'GitHub', exact: true }), showSavedBoard(next), deleteSavedCopy(next)]) {
        await control.scrollIntoViewIfNeeded();
        await expect(control, at).toBeInViewport({ ratio: 1 });
      }

      const railBox = (await next.locator('.connect-source-rail').boundingBox())!;
      const paneBox = (await next.locator('.connect-source-pane').boundingBox())!;
      const arrangement = railBox.x + railBox.width <= paneBox.x ? 'beside' : railBox.y + railBox.height <= paneBox.y ? 'above' : 'neither';
      expect(arrangement, `source rail against the pane ${at}`).toBe(rail);

      await jiraTab.focus();
      for (const button of [showSavedBoard(next), deleteSavedCopy(next)]) {
        await next.keyboard.press('Tab');
        await expect(button, at).toBeFocused();
        await expect(button, at).toBeInViewport({ ratio: 1 });
        await expect(button, at).toHaveCSS('outline-style', 'solid');
        await expect(button, at).toHaveCSS('outline-width', '2px');
      }
    }

    // Still at the phone width, the keyboard opens the saved board.
    await next.keyboard.press('Shift+Tab');
    await expect(showSavedBoard(next)).toBeFocused();
    await next.keyboard.press('Enter');
    await expect(next.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(stats(next)).toHaveText(offlineNote(`Ada Lovelace on ${SITE}`, '2 issues'));
  });
});

// ── GITHUB DISCONNECT ─────────────────────────────────────────────────────────────────────
// Disconnect states its own sentence, then every saved thing it could not delete, so a copy left on the device is never
// reported as gone.
test.describe('GitHub Disconnect', () => {
  // Mutation: drop one label's sentence.
  test('GitHub Disconnect says what it could not delete after its own sentence', async ({ page }) => {
    const D = 'Disconnected. To also revoke the token, use GitHub Settings → Applications → Authorized GitHub Apps.';
    const RETRY = 'Connect again and press Disconnect to retry.';
    await pullProject(page, 'octocat', {
      github_disconnect: [
        { ok: { saved: 'forgotten', unremoved: [] } },
        { ok: { saved: 'forgotten', unremoved: ['usage_list'] } },
        { ok: { saved: 'forgotten', unremoved: ['ci_cache', 'usage_list'] } },
        { ok: { saved: 'forgotten', unremoved: ['database_busy'] } },
        { ok: { saved: 'forgotten', unremoved: ['database_unreadable'] } },
        { ok: { saved: 'forget-pending', unremoved: null } },
      ],
    });
    const status = page.locator('#githubConnectStatus');
    const disconnectAgain = () => page.evaluate(() => (window as any).githubDisconnect());

    // The device refuses the board copy's delete: the sentence stays, the failure follows it, and the record is still there.
    // BOARD_DELETE_FAILED already ends with the retry sentence, which Disconnect says once.
    await refuseNextDelete(page);
    await page.click('#githubChipBtn');
    await page.locator('#githubChipMenu').getByRole('button', { name: 'Disconnect' }).click();
    await expect(status).toHaveText(`${D} ${BOARD_DELETE_FAILED}`);
    await expect(status).toHaveClass(/live-connect-error/);
    expect(await savedOf(page, 'github-project')).toHaveLength(1);

    // The board copy goes now; the native answer names the Usage list it could not remove.
    await disconnectAgain();
    await expect(status).toHaveText(`${D} Could not delete the pull request list file an earlier version left on this device. “Clearing your data” in Flowgauge’s privacy guide says how to remove saved data yourself. ${RETRY}`);
    await expect(status).toHaveClass(/live-connect-error/);
    await expect.poll(() => savedOf(page, 'github-project')).toEqual([]);

    // Both files, in the order the answer lists them.
    await disconnectAgain();
    await expect(status).toHaveText(`${D} Could not delete the CI results file an earlier version left on this device. “Clearing your data” in Flowgauge’s privacy guide says how to remove saved data yourself. Could not delete the pull request list file an earlier version left on this device. “Clearing your data” in Flowgauge’s privacy guide says how to remove saved data yourself. ${RETRY}`);
    await expect(status).toHaveClass(/live-connect-error/);

    // The saved rows themselves: the database another program holds, then one the app cannot open.
    await disconnectAgain();
    await expect(status).toHaveText(`${D} Could not clear the CI results and pull request list saved on this device, because another program is using them. Close any program that has desktop.sqlite3 open. ${RETRY}`);
    await expect(status).toHaveClass(/live-connect-error/);
    await disconnectAgain();
    await expect(status).toHaveText(`${D} Could not clear the CI results and pull request list saved on this device, because Flowgauge couldn’t open them. “Clearing your data” in Flowgauge’s privacy guide says how to remove saved data yourself. ${RETRY}`);
    await expect(status).toHaveClass(/live-connect-error/);

    // The worker had not said within the wait: the page says it could not confirm.
    await disconnectAgain();
    await expect(status).toHaveText(`${D} Could not confirm that the CI results and pull request list saved on this device were deleted. ${RETRY}`);
    await expect(status).toHaveClass(/live-connect-error/);
  });
});
