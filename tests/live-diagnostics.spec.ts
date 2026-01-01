import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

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
