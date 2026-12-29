import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import { INDEX_HTML } from './_helpers';
import {
  CANNED, boardConfig, connectAndLoadBoard, CANNED as BASE_CANNED, SIMPLE_CONFIG, oneBoard,
} from './_live-helpers';

test.describe('Board layout refresh', () => {
  // "Refresh board" was replaying the FROZEN board config stashed from the ORIGINAL pull
  // instead of re-fetching it — a re-pull got fresh ISSUES but seeded normalizeRows' workflow
  // definition, status categories, and CFD bands from a stale board config. Proven here by
  // stubbing jira_board_config to return a DIFFERENT shape (V2) on the 2nd call than the 1st
  // (V1) and asserting state.liveBoardConfig picks up V2 after "Refresh board" — this goes red
  // if refresh replays the stashed V1 shape or skips the re-fetch entirely.

  // V1 and V2 differ in the "In Progress" column's status mapping — V1 maps ONLY "In
  // Progress" into that column; V2 also folds "Code Review" into it (the board was edited
  // between the two pulls). This is the distinguishing signal the test reads back.
  const V1_CONFIG = boardConfig([
    ['To Do', [['To Do', 'new']]],
    ['In Progress', [['In Progress', 'indeterminate']]],
    ['Done', [['Done', 'done']]],
  ]);
  const V2_CONFIG = boardConfig([
    ['To Do', [['To Do', 'new']]],
    ['In Progress', [['In Progress', 'indeterminate'], ['Code Review', 'indeterminate']]],
    ['Done', [['Done', 'done']]],
  ]);

  // Stub jira_board_config to return the configs QUEUE in order (1st call → V1, 2nd → V2),
  // so the initial load and the refresh each observe a DIFFERENT board shape.
  function stubTauri(page: import('@playwright/test').Page, configs: unknown[]) {
    return page.addInitScript((cfgs) => {
      (window as any).__TAURI_CALLS__ = [];
      const queue = (cfgs as unknown[]).slice();
      (window as any).__TAURI__ = {
        core: {
          invoke: async (cmd: string, args: unknown) => {
            (window as any).__TAURI_CALLS__.push({ cmd, args });
            if (cmd === 'jira_connect') return { displayName: 'Test User' };
            if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
            if (cmd === 'jira_boards') return { values: [{ id: 7, name: 'TEAM board', type: 'kanban', location: { projectKey: 'TEAM', projectName: 'Team Project' } }] };
            if (cmd === 'jira_board_config') return queue.length > 1 ? queue.shift() : queue[0];
            if (cmd === 'jira_fetch') return (window as any).__CANNED_FETCH__;
            if (cmd === 'jira_disconnect') return null;
            return null;
          },
        },
      };
    }, configs as unknown as unknown[]);
  }

  test.describe('Live board — Refresh re-reads the board config, not a frozen replay', () => {
    test('"Refresh board" re-fetches jira_board_config and adopts the NEW shape', async ({ page }) => {
      await page.addInitScript((canned) => { (window as any).__CANNED_FETCH__ = canned; }, CANNED);
      await stubTauri(page, [V1_CONFIG, V2_CONFIG]);
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      await connectAndLoadBoard(page);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

      // Initial load carries V1's mapping: "In Progress" column names ONLY "In Progress".
      const v1Names = await page.evaluate(() => {
        const col = (state.liveBoardConfig as LiveBoardShape).columns.find((c: any) => c.name === 'In Progress')!;
        return col.statusNames;
      });
      expect(v1Names).toEqual(['In Progress']);

      await page.click('#liveBoardBtn');
      await page.click('#liveRefreshBtn');
      // Wait for the re-pull to COMMIT (the dock hides only after liveIngestAndRender's success
      // path), not just for the click to dispatch.
      await expect(page.locator('#liveRefreshDock')).toBeHidden();

      const cfgCalls = await page.evaluate(() => (window as any).__TAURI_CALLS__.filter((c: any) => c.cmd === 'jira_board_config').length);
      expect(cfgCalls).toBe(2);   // initial load + refresh — refresh must re-invoke, not replay

      // Refresh adopted V2's mapping: "Code Review" folded into the SAME "In Progress" column.
      const v2Names = await page.evaluate(() => {
        const col = (state.liveBoardConfig as LiveBoardShape).columns.find((c: any) => c.name === 'In Progress')!;
        return col.statusNames;
      });
      expect(v2Names).toEqual(['In Progress', 'Code Review']);
    });
  });
});

test.describe('Loading a live board', () => {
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
});

test.describe('Live connection diagnostics', () => {
  // "COPY DIAGNOSTICS" — the desktop diagnostic-log hand-off (diagnostics.rs `jira_diagnostics` + the page's liveCopyDiagnostics).
  //
  // The desktop diagnostic log is a rotating LOCAL file (zero telemetry, never uploaded) that a
  // tester can voluntarily copy to the clipboard. Two reach points, BOTH IS_DESKTOP-gated: the
  // connect-panel footer link (a FAILED connect, where logs matter most) and the live-board menu.
  // These drive the desktop branch in headless Chromium the desktop-seam.spec.ts way — stub
  // window.__TAURI__.core.invoke BEFORE the page parses (addInitScript) so IS_DESKTOP flips true —
  // and additionally stub navigator.clipboard so the copy is observable without a real clipboard.

  const DIAG_TEXT =
    'connect: ok\nfetch complete: issues=42 partial=false failed=0 elapsed_ms=5000\n';

  // A Tauri-v2 runtime stub: invoke records calls + answers the two commands the page issues on this
  // path (jira_session_status on rehydrate → not connected, so the connect form stays; jira_diagnostics
  // → the fake log, OR a rejection when __diagShouldFail is set). navigator.clipboard.writeText is
  // captured into __clipboard. Installed before the page script runs.
  function installDesktopStub(page: import('@playwright/test').Page, opts: { failDiag?: boolean } = {}) {
    return page.addInitScript((failDiag) => {
      const w = window as unknown as Record<string, unknown>;
      w.__diagCalls = [];
      w.__clipboard = [];
      w.__TAURI__ = {
        core: {
          invoke: (cmd: string, args: unknown) => {
            (w.__diagCalls as unknown[]).push({ cmd, args });
            if (cmd === 'jira_session_status') return Promise.resolve({ connected: false });
            if (cmd === 'jira_diagnostics') {
              return failDiag
                ? Promise.reject({ kind: 'no-log' })
                : Promise.resolve('connect: ok\nfetch complete: issues=42 partial=false failed=0 elapsed_ms=5000\n');
            }
            return Promise.resolve(null);
          },
        },
      };
      // Headless Chromium's real clipboard is permission-gated; shadow it with a capturing stub so the
      // copy is deterministically observable (the production path is writeToClipboard →
      // navigator.clipboard.writeText). Force isSecureContext so writeToClipboard takes the
      // navigator.clipboard branch (not the execCommand fallback) — matches the real Tauri webview,
      // which IS a secure context.
      try { Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true }); } catch (e) { /* already secure */ }
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: (t: string) => { (w.__clipboard as string[]).push(t); return Promise.resolve(); } },
      });
    }, opts.failDiag === true);
  }

  const readClipboard = (page: import('@playwright/test').Page) =>
    page.evaluate(() => (window as unknown as { __clipboard: string[] }).__clipboard);

  test.describe('Copy diagnostics (desktop diagnostic-log hand-off)', () => {
    test('web build: neither diagnostics control is in the DOM', async ({ page }) => {
      // Web-invariant (no __TAURI__): the buttons are IS_DESKTOP-injected, so the free web demo's DOM
      // genuinely lacks them — a true absence, not present-but-hidden. Goes red if either is moved
      // outside the IS_DESKTOP gate.
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      expect(await page.evaluate(() => '__TAURI__' in window)).toBe(false);
      await expect(page.locator('#liveConnectCopyDiagBtn, #liveMenuCopyDiagBtn')).toHaveCount(0);
    });

    test('desktop: connect-panel "Copy diagnostics" copies the log tail to the clipboard', async ({ page }) => {
      const pageErrors: string[] = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await installDesktopStub(page);
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      expect(pageErrors, `uncaught page error(s):\n${pageErrors.join('\n')}`).toEqual([]);

      // Both reach points exist on the desktop build.
      await expect(page.locator('#liveConnectCopyDiagBtn')).toHaveCount(1);
      await expect(page.locator('#liveMenuCopyDiagBtn')).toHaveCount(1);

      const btn = page.locator('#liveConnectCopyDiagBtn');
      await expect(btn).toHaveAccessibleName('Copy diagnostics');
      await btn.click();

      // Interaction-based: the click invoked jira_diagnostics and wrote ITS RESULT to the clipboard.
      await expect.poll(() => readClipboard(page)).toEqual([DIAG_TEXT]);
      expect(await page.evaluate(() => (window as unknown as { __diagCalls: { cmd: string }[] }).__diagCalls.some(c => c.cmd === 'jira_diagnostics'))).toBe(true);
      // …and the button confirms the copy.
      await expect(btn).toHaveText('Copied ✓');
    });

    test('desktop: connect-panel Copy diagnostics reads as the pane\'s fine print, with no fill', async ({ page }) => {
      await installDesktopStub(page);
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      const btn = page.locator('#liveConnectCopyDiagBtn');
      const fontSize = (locator: import('@playwright/test').Locator) => locator.evaluate((el) => getComputedStyle(el).fontSize);
      expect(await fontSize(btn)).toBe(await fontSize(page.locator('#liveConnectPanel .live-connect-sub').first()));
      await expect(btn).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    });

    test('desktop: the live-board MENU "Copy diagnostics" button is wired to the copy path', async ({ page }) => {
      // The connect-panel button is clicked end-to-end above; the live-board menu button shares the
      // same handler but via its OWN listener (which also stopPropagation()s before delegating). The
      // menu is display:none until a live board loads, so dispatch the click directly to verify the
      // wiring without standing up a full live session. Goes red if #liveMenuCopyDiagBtn is ever wired
      // to the wrong handler / id.
      await installDesktopStub(page);
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      await expect(page.locator('#liveMenuCopyDiagBtn')).toHaveCount(1);
      await page.locator('#liveMenuCopyDiagBtn').dispatchEvent('click');
      await expect.poll(() => readClipboard(page)).toEqual([DIAG_TEXT]);
      await expect(page.locator('#liveMenuCopyDiagBtn')).toHaveText('Copied ✓');
    });

    test('desktop: a failed diagnostics fetch flashes a message and does NOT touch the clipboard', async ({ page }) => {
      // No log file yet (jira_diagnostics rejects "no-log") must degrade visibly — never throw, never
      // write an empty/garbage clipboard. Mutation: drop the try/catch around invoke → uncaught + the
      // clipboard assertion below changes.
      await installDesktopStub(page, { failDiag: true });
      await page.goto(INDEX_HTML, { waitUntil: 'load' });

      const btn = page.locator('#liveConnectCopyDiagBtn');
      await btn.click();
      await expect(btn).toHaveText('No diagnostics yet');
      expect(await readClipboard(page)).toEqual([]);
    });
  });
});

test.describe('One load at a time', () => {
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
});

test.describe('Choices kept across a refresh note', () => {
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
});
