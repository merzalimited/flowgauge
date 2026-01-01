import { test, expect } from '@playwright/test';
import { CANNED as BASE_CANNED, SIMPLE_CONFIG, oneBoard, connectAndLoadBoard } from './_live-helpers';
import { INDEX_HTML } from './_helpers';

// withLiveLoadGuard is the ONE re-entrancy guard shared by every live-connect async
// entry point (connect, board load, project fallback, refresh, rehydrate). live-board-control.spec.ts already
// proves the CROSS-function case (an in-flight connect blocks a concurrent refresh). This spec
// proves the SAME-function case the shared wrapper must also reject: firing the SAME guarded
// entry point a second time before the first has resolved must be a true no-op — no second
// jira_board_config/jira_fetch call, no torn session state — not queued behind the first.
//
// No artificial "hang" is needed: an async function's body runs SYNCHRONOUSLY up to its first
// `await`, so calling liveRefreshBoard() twice back-to-back with no await in between means the
// first call has already set state.liveLoading = true (via withLiveLoadGuard, before it even reaches
// its first await inside liveFetchBoardShape) by the time the second call's guard check runs.
// Mutation: if withLiveLoadGuard's check-then-set is removed/reordered/bypassed, the second call
// proceeds too and this fires a second jira_fetch → the count assertion goes red.

// Only the first (TEAM-1) issue is needed here — a strict subset of the shared fixture.
const CANNED = { ...BASE_CANNED, issues: [BASE_CANNED.issues[0]] };

interface StubOpts { boards?: unknown; boardConfig?: unknown; fetch?: unknown; }
function stubTauri(page: import('@playwright/test').Page, opts: StubOpts = {}) {
  return page.addInitScript((o) => {
    (window as any).__TAURI_CALLS__ = [];
    (window as any).__TAURI__ = {
      core: {
        invoke: async (cmd: string, args: unknown) => {
          (window as any).__TAURI_CALLS__.push({ cmd, args });
          if (cmd === 'jira_connect') return { displayName: 'Test User' };
          if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
          if (cmd === 'jira_boards') return (o as any).boards || { values: [] };
          if (cmd === 'jira_board_config') return (o as any).boardConfig || null;
          if (cmd === 'jira_fetch') return (o as any).fetch || { issues: [] };
          if (cmd === 'jira_disconnect') return null;
          return null;
        },
      },
    };
  }, opts as unknown as Record<string, unknown>);
}

const cmdCounts = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as any).__TAURI_CALLS__.map((c: any) => c.cmd));

test.describe('withLiveLoadGuard — re-entrancy guard', () => {
  test('an old Jira load cannot release the guard owned by a newer connection', async ({ page }) => {
    await page.addInitScript(() => {
      class FakeChannel { onmessage: ((m: unknown) => void) | null = null; send(m: unknown) { this.onmessage?.(m); } }
      const calls: Array<{ cmd: string }> = [];
      (window as any).__TAURI_CALLS__ = calls;
      (window as any).__TAURI__ = { core: {
        Channel: FakeChannel,
        invoke: async (cmd: string, args: any) => {
          calls.push({ cmd });
          if (cmd === 'jira_session_status') return { connected: false, credentials: { remembered: false, issue: null, savePending: false, cleanupPending: false } };
          if (cmd === 'jira_connect') return { displayName: 'Synthetic User', credentials: { remembered: false, issue: null, savePending: true, cleanupPending: false } };
          if (cmd === 'jira_disconnect') return { connected: false, credentials: { remembered: false, issue: null, savePending: false, cleanupPending: false } };
          if (cmd === 'jira_fields' && args.site === 'first.atlassian.net') return new Promise(resolve => {
            (window as any).__releaseA__ = () => resolve([]);
          });
          if (cmd === 'jira_fields') return [];
          if (cmd === 'jira_projects' && args.site === 'second.atlassian.net') return new Promise(resolve => {
            (window as any).__releaseB__ = () => resolve({ values: [{ key: 'BETA', name: 'Beta' }, { key: 'GAMMA', name: 'Gamma' }] });
          });
          return null;
        },
      } };
    });
    await page.goto(INDEX_HTML);
    await page.fill('#liveConnectSite', 'first.atlassian.net');
    await page.fill('#liveConnectEmail', 'first@example.test');
    await page.fill('#liveConnectToken', 'synthetic-first');
    await page.evaluate(() => {
      // retain the first load's promise so its finally has settled before probing the newer guard
      (window as any).__oldConnectDone__ = liveConnectDoConnect();
    });
    await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseA__)).toBe('function');
    await page.locator('#liveCredentialNotice').getByRole('button', { name: 'Disconnect' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__TAURI_CALLS__.some((c: any) => c.cmd === 'jira_disconnect'))).toBe(true);
    await page.fill('#liveConnectSite', 'second.atlassian.net');
    await page.fill('#liveConnectEmail', 'second@example.test');
    await page.fill('#liveConnectToken', 'synthetic-second');
    await page.click('#liveConnectSubmit');
    await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseB__)).toBe('function');
    await page.evaluate(() => (window as any).__releaseA__());
    await page.evaluate(() => (window as any).__oldConnectDone__);
    await page.evaluate(() => {
      // The connected view hides sign-in fields; set this only as setup for the direct guard probe.
      (document.querySelector('#liveConnectToken') as HTMLInputElement).value = 'synthetic-third';
      // bypass the disabled button to test the shared guard itself
      liveConnectDoConnect();
    });
    expect((await cmdCounts(page)).filter((c: string) => c === 'jira_connect')).toHaveLength(2);
    await page.evaluate(() => (window as any).__releaseB__());
    await expect(page.locator('#liveProjectChooser')).toBeVisible();
  });

  test('firing the same guarded entry point twice back-to-back rejects the second call outright', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    const before = await cmdCounts(page);

    // Fire liveRefreshBoard() twice with NO await between the two calls (the same-function race).
    // Both promises are awaited together so the assertion below only runs once everything settles.
    await page.evaluate(async () => {
      const p1 = liveRefreshBoard();
      const p2 = liveRefreshBoard();
      await Promise.all([p1, p2]);
    });

    const after = await cmdCounts(page);
    const newCalls = after.slice(before.length);
    // Exactly ONE new jira_board_config + ONE new jira_fetch: the second liveRefreshBoard() was
    // rejected by withLiveLoadGuard before it ever reached the network, not queued behind the first
    // (a bypassed guard would let BOTH refreshes through, doubling these to 2 each).
    expect(newCalls.filter((c: string) => c === 'jira_board_config')).toHaveLength(1);
    expect(newCalls.filter((c: string) => c === 'jira_fetch')).toHaveLength(1);
    await expect(page.locator('#dashboardContent')).toBeVisible();   // the board is intact, not torn
  });
});
