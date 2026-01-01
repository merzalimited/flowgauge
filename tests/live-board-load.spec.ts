import { test, expect, type Page } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Three orderings of the Jira live load that no other live spec observes. Exercised in Chromium by
// stubbing window.__TAURI__.core.invoke (the live-rehydrate.spec pattern).
const D = (m: number, d: number) => new Date(Date.UTC(2025, m - 1, d)).toISOString();

// Two issues so a real dashboard renders (one resolved, one WIP) — mirrors live-rehydrate.spec.
const CANNED = {
  partial: false,
  errors: [],
  issues: [
    {
      key: 'TEAM-1',
      fields: { summary: 'Build it', issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: D(1, 1), resolutiondate: D(1, 20), flagged: false },
      changelog: { histories: [
        { created: D(1, 5), items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: D(1, 20), items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] },
    },
    {
      key: 'TEAM-2',
      fields: { summary: 'Stuck', issuetype: 'Story', status: 'In Progress', statusCategory: 'In Progress', created: D(1, 2), flagged: false },
      changelog: { histories: [
        { created: D(1, 3), items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
      ] },
    },
  ],
};

// Every site lists the one project TEAM, so each sign-in lands on the board chooser. With holdFetch,
// each jira_fetch stays pending until the test calls window.__releaseFetch__[site]().
async function installConnectStub(page: Page, holdFetch: boolean) {
  await page.addInitScript(({ holdFetch }) => {
    class FakeChannel { onmessage: ((m: unknown) => void) | null = null; send(m: unknown) { this.onmessage?.(m); } }
    (window as any).__TAURI_CALLS__ = [];
    (window as any).__releaseFetch__ = {};
    (window as any).__TAURI__ = { core: {
      Channel: FakeChannel,
      invoke: async (cmd: string, args: any) => {
        (window as any).__TAURI_CALLS__.push({ cmd, site: args?.site });
        if (cmd === 'jira_session_status') return { connected: false, site: null, credentials: { remembered: false, issue: null, savePending: false, cleanupPending: false } };
        if (cmd === 'jira_connect') return { displayName: 'Synthetic User', credentials: { remembered: false, issue: null, savePending: true, cleanupPending: false } };
        if (cmd === 'jira_disconnect') return { connected: false, site: null, credentials: { remembered: false, issue: null, savePending: false, cleanupPending: false } };
        if (cmd === 'jira_cancel') return null;
        if (cmd === 'jira_fields') return [];
        if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
        if (cmd === 'jira_boards') return { values: [{ id: 11, name: 'Team board', location: { projectKey: 'TEAM' } }] };
        if (cmd === 'jira_board_config') return null;
        if (cmd === 'jira_fetch') {
          if (!holdFetch) return (window as any).__CANNED__;
          return new Promise(resolve => {
            (window as any).__releaseFetch__[args.site] = () => resolve((window as any).__CANNED__);
          });
        }
        return null;
      },
    } };
  }, { holdFetch });
}

test.describe('Jira live board load', () => {
  test('a restore record that is not valid JSON falls back to the project picker with no failed-restore error', async ({ page }) => {
    await page.addInitScript(() => {
      (window as any).__TAURI_CALLS__ = [];
      class FakeChannel { onmessage: ((m: unknown) => void) | null = null; send(m: unknown) { this.onmessage?.(m); } }
      (window as any).__TAURI__ = {
        core: {
          Channel: FakeChannel,
          invoke: async (cmd: string, args: unknown) => {
            (window as any).__TAURI_CALLS__.push({ cmd, args });
            if (cmd === 'jira_session_status') {
              if (!((args as any)?.onStatus instanceof FakeChannel)) throw new Error('missing startup status channel');
              return { connected: true, site: 'team.atlassian.net', method: 'oauth' };
            }
            if (cmd === 'jira_fields') return [];
            if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }, { id: '2', key: 'BETA', name: 'Beta Project' }] };
            if (cmd === 'jira_boards') return { values: [] };
            return null;
          },
        },
      };
      localStorage.setItem('flowgauge.liveRestore.jira', '{"site":"team.atlassian.net","lastPull":');   // truncated mid-write
      localStorage.setItem('flowgauge.liveRestore.last', 'jira');
    });
    await page.goto(INDEX_HTML);

    await expect(page.locator('#liveProjectSelect option')).toHaveCount(2, { timeout: 10_000 });
    await expect(page.locator('#liveProjectChooser')).toBeVisible();
    await expect(page.locator('#liveConnectStatus')).not.toHaveClass(/live-connect-error/);
    const calls = await page.evaluate(() => (window as any).__TAURI_CALLS__.map((c: { cmd: string }) => c.cmd));
    expect(calls).toContain('jira_projects');
    expect(calls).not.toContain('jira_fetch');
  });

  test('an old Jira answer arriving after disconnect and reconnect leaves the progress bar and Cancel of the newer pull in place', async ({ page }) => {
    await installConnectStub(page, true);
    await page.goto(INDEX_HTML);
    await page.evaluate(canned => { (window as any).__CANNED__ = canned; }, CANNED);
    await page.fill('#liveConnectSite', 'first.atlassian.net');
    await page.fill('#liveConnectEmail', 'first@example.test');
    await page.fill('#liveConnectToken', 'synthetic-first');
    await page.click('#liveConnectSubmit');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.click('#liveBoardLoad');
    await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseFetch__['first.atlassian.net'])).toBe('function');
    await page.locator('#liveCredentialNotice').getByRole('button', { name: 'Disconnect' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__TAURI_CALLS__.some((c: any) => c.cmd === 'jira_disconnect'))).toBe(true);
    await expect(page.locator('#liveBoardChooser')).toBeHidden();
    await expect(page.locator('#liveConnectProgress')).toBeHidden();
    await page.fill('#liveConnectSite', 'second.atlassian.net');
    await page.fill('#liveConnectEmail', 'second@example.test');
    await page.fill('#liveConnectToken', 'synthetic-second');
    await page.click('#liveConnectSubmit');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.click('#liveBoardLoad');
    await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseFetch__['second.atlassian.net'])).toBe('function');
    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await page.evaluate(() => (window as any).__releaseFetch__['first.atlassian.net']());
    await page.evaluate(() => new Promise(requestAnimationFrame));

    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await expect(page.locator('#liveProgressCancel')).toBeVisible();
    await expect(page.locator('#liveProgressCancel')).toBeEnabled();
    await expect(page.locator('#liveConnectStatus')).not.toContainText('Pull discarded');
    await expect(page.locator('#dashboardContent')).toBeHidden();
    await page.evaluate(() => (window as any).__releaseFetch__['second.atlassian.net']());
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#liveConnectProgress')).toBeHidden();
  });

  test('while the cause-tag store read is pending the Jira progress bar and Cancel are already hidden and the pull commits when the read settles', async ({ page }) => {
    await installConnectStub(page, false);
    await page.goto(INDEX_HTML);
    await page.evaluate(canned => { (window as any).__CANNED__ = canned; }, CANNED);
    await page.evaluate(() => {
      snapshotsDB.causeTags.get = () => new Promise((resolve, reject) => {
        (window as any).__releaseHeld__ = (fail: boolean) => fail ? reject(new Error('synthetic store failure')) : resolve(null);
      });
    });
    await page.fill('#liveConnectSite', 'first.atlassian.net');
    await page.fill('#liveConnectEmail', 'first@example.test');
    await page.fill('#liveConnectToken', 'synthetic-first');
    await page.click('#liveConnectSubmit');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.click('#liveBoardLoad');
    // The store read starts only after the fetch has settled, so from here the read alone is pending.
    await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseHeld__)).toBe('function');

    await expect(page.locator('#liveConnectProgress')).toBeHidden();
    await expect(page.locator('#liveProgressCancel')).toBeHidden();
    await expect(page.locator('#dashboardContent')).toBeHidden();
    await page.evaluate(() => (window as any).__releaseHeld__(false));
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  });
});
