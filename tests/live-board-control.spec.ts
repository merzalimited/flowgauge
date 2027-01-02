import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { axeFindings, buildAllCharts, expandAdvisory, expectDrawnIcon, labelInNameFindings, INDEX_HTML } from './_helpers';
import { CANNED, SIMPLE_CONFIG, boardConfig, oneBoard } from './_live-helpers';

// The DESKTOP "Change board / Disconnect" header control (live-Jira). Once a board is
// loaded, the connect surface is hidden under body.has-data and there was no way back to
// the picker or to disconnect without relaunching. This control adds a persistent chip in
// #viewmodeStrip (survives renderDashboard) opening a popover with Change board / Disconnect.
// Exercised in Chromium by stubbing window.__TAURI__.core.invoke (the live-connect.spec
// pattern); the native Rust jira_disconnect is covered by the manual real-tenant smoke.

const twoBoards = {
  values: [
    { id: 7, name: 'Board A', type: 'kanban', location: { projectKey: 'TEAM', projectName: 'Team Project' } },
    { id: 8, name: 'Board B', type: 'kanban', location: { projectKey: 'TEAM', projectName: 'Team Project' } },
  ],
};

interface StubOpts { boards?: unknown; boardConfig?: unknown; fetch?: unknown; projects?: unknown; }
function stubTauri(page: import('@playwright/test').Page, opts: StubOpts = {}) {
  return page.addInitScript((o) => {
    (window as any).__TAURI_CALLS__ = [];
    class FakeChannel { onmessage: ((m: unknown) => void) | null = null; send(m: unknown) { this.onmessage?.(m); } }
    (window as any).__TAURI__ = {
      core: {
        Channel: FakeChannel,
        invoke: async (cmd: string, args: unknown) => {
          if (['jira_session_status', 'jira_connect', 'jira_disconnect'].includes(cmd)
            && !((args as any)?.onStatus instanceof FakeChannel)) throw new Error(`missing onStatus for ${cmd}`);
          (window as any).__TAURI_CALLS__.push({ cmd, args: { ...(args as object || {}), onStatus: (args as any)?.onStatus instanceof FakeChannel ? 'channel' : undefined } });
          // __HANG_CONNECT__ lets a test hold jira_connect pending indefinitely, to drive
          // a concurrent refresh while a connect is in flight (never toggled true elsewhere).
          if (cmd === 'jira_connect') return (window as any).__HANG_CONNECT__ ? new Promise(() => {}) : { displayName: 'Test User' };
          // __HOLD_PROJECTS__ holds jira_projects pending until the test calls __RELEASE_PROJECTS__(),
          // to observe the connect screen mid-load (never toggled true elsewhere).
          if (cmd === 'jira_projects') {
            const projects = (o as any).projects || { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
            if (!(window as any).__HOLD_PROJECTS__) return projects;
            return new Promise((resolve) => { (window as any).__RELEASE_PROJECTS__ = () => resolve(projects); });
          }
          if (cmd === 'jira_boards') return (o as any).boards || { values: [] };
          if (cmd === 'jira_board_config') return (o as any).boardConfig || null;
          // __HOLD_FETCH__ holds jira_fetch pending until the test calls __RELEASE_FETCH__(),
          // to observe the board mid-refresh (never toggled true elsewhere).
          if (cmd === 'jira_fetch') {
            const fetched = (o as any).fetch || { issues: [] };
            if (!(window as any).__HOLD_FETCH__) return fetched;
            return new Promise((resolve) => { (window as any).__RELEASE_FETCH__ = () => resolve(fetched); });
          }
          if (cmd === 'jira_disconnect') return null;
          return null;
        },
      },
    };
  }, opts as unknown as Record<string, unknown>);
}

async function connect(page: import('@playwright/test').Page) {
  await page.fill('#liveConnectSite', 'team.atlassian.net');
  await page.fill('#liveConnectEmail', 'me@team.com');
  await page.fill('#liveConnectToken', 'secret-token');
  await page.click('#liveConnectSubmit');
}
async function connectAndLoadBoard(page: import('@playwright/test').Page) {
  await connect(page);
  await page.waitForSelector('#liveBoardSelect option', { timeout: 10_000 });
  await page.click('#liveBoardLoad');
}
const cmdCounts = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as any).__TAURI_CALLS__.map((c: any) => c.cmd));

test.describe('Live board control — Change board / Disconnect (desktop)', () => {
  test('a hostile long board name stays literal inside the shared tooltip', async ({ page }) => {
    const name = `Team's <img src=x onerror=alert(1)> ${'verylong'.repeat(45)}`;
    await stubTauri(page, { boards: oneBoard(name), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    const chip = page.locator('#liveBoardBtn');
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAccessibleName(`Live board: ${name}. Refresh, change board, or disconnect.`);
    await chip.hover();
    const tip = page.locator('#iconTip');
    await expect(tip).toHaveText(`Live: ${name} — refresh, change board, or disconnect`);
    await expect(tip.locator('img')).toHaveCount(0);
    const box = await tip.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(8);
    expect(box!.x + box!.width).toBeLessThanOrEqual(1272);
    await expect(chip).not.toHaveAttribute('title');
  });

  test('the chip appears after a live load, labelled with the board name', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard('Acme Delivery'), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await expect(page.locator('#liveBoardBtn')).toBeHidden();   // nothing loaded yet
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#liveBoardBtn')).toBeVisible();
    await expect(page.locator('#liveBoardName')).toHaveText('Acme Delivery');   // " (live)" suffix stripped
    await expectDrawnIcon(page.locator('#liveBoardBtn'), 'chevron-down', { text: 'Acme Delivery' });
    await expect(page.locator('#liveBoardBtn')).not.toHaveAttribute('title');
    await page.locator('#liveBoardBtn').hover();
    await expect(page.locator('#iconTip')).toHaveText(/Acme Delivery/);
    await expect(page.locator('#iconTip')).toHaveClass(/is-open/);
    // It LEADS the strip — in the left/data cluster ahead of "Break down by", not the
    // right/tools cluster. compareDocumentPosition: #breakdownToggle must
    // FOLLOW the chip. Mutation-proof: the old right-cluster insert put the chip AFTER it.
    const chipLeadsStrip = await page.evaluate(() => {
      const chip = document.getElementById('liveBoardBtn')!;
      const bd = document.getElementById('breakdownToggle')!;
      return !!(chip.compareDocumentPosition(bd) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(chipLeadsStrip).toBe(true);
  });

  test('the chip visibility gate keys on state.liveActive, not on being connected', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connect(page);
    await expect(page.locator('#liveBoardChooser')).toBeVisible({ timeout: 10_000 });
    // Connected (liveConnect.site set) but no board loaded → liveActive is false. The connect flow
    // never calls refresh(), so we FORCE the gate to evaluate (otherwise this would only
    // assert the injection-time display:none default, not the runtime gate). The gate's own decision is
    // the chip's inline display (none = hidden, empty = shown): the start screen hides every non-tab strip
    // child, so the chip's computed display is none with no board whatever the gate decides.
    await page.evaluate(() => renderLiveBoardControl());
    await expect(page.locator('#liveBoardBtn')).toHaveJSProperty('style.display', 'none');
    // Bidirectional: flip liveActive true, re-run the gate → the chip must SHOW. This pair
    // goes red if the `&& state.liveActive` term is dropped from the predicate (the gate would
    // then key on liveConnect.site alone, which is truthy here, and the first assertion would fail).
    await page.evaluate(() => {
      state.liveActive = true;
      renderLiveBoardControl();
    });
    await expect(page.locator('#liveBoardBtn')).toHaveJSProperty('style.display', '');
  });

  test('Change board returns to the picker without re-authenticating or disconnecting', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');

    await expect(page.locator('#dashboardContent')).toBeHidden();
    await expect(page.locator('#viewmodeStrip')).toBeHidden();
    await expect(page.locator('#emptyState')).toBeVisible();
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    const cmds = await cmdCounts(page);
    expect(cmds.filter((c: string) => c === 'jira_connect')).toHaveLength(1);   // still the original connect
    expect(cmds.filter((c: string) => c === 'jira_disconnect')).toHaveLength(0);
  });

  test('the drawer Source section states what Refresh board and Change project / board do, and opening it calls nothing', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    const drawer = page.locator('#controlsCollapsible');

    const callsBefore = await cmdCounts(page);
    await page.click('#filtersToggle');
    await expect(drawer).toHaveClass(/\bopen\b/);
    await expect(page.locator('#drawerSourceTitle')).toHaveText('Source');
    expect(await cmdCounts(page)).toEqual(callsBefore);   // opening the drawer reads nothing

    const refresh = page.locator('#sourceRefreshBtn');
    const change = page.locator('#sourceChangeBtn');
    await expect(refresh).toHaveText('Refresh board');
    await expect(refresh).toHaveAccessibleDescription(
      "Reads this board's issues, history and columns from Jira again. The board stays on screen until the read succeeds; then the column filters and chart date ranges reset. The From and To dates stay.");
    await expect(change).toHaveText('Change project / board…');
    await expect(change).toHaveAccessibleDescription(
      'Closes this board and returns to the project and board picker. You stay signed in to Jira.');

    await refresh.click();
    await expect(drawer).not.toHaveClass(/\bopen\b/);
    await expect(page.locator('#liveRefreshDock')).toBeHidden();   // hidden only once the re-pull has committed
    expect((await cmdCounts(page)).filter((c: string) => c === 'jira_fetch')).toHaveLength(2);

    await page.click('#filtersToggle');
    await change.click();
    await expect(drawer).not.toHaveClass(/\bopen\b/);
    await expect(page.locator('#liveBoardSelect')).toBeVisible();
    expect((await cmdCounts(page)).filter((c: string) => c === 'jira_disconnect')).toHaveLength(0);   // the session is kept
  });

  test('Change project / board is refused with the drawer still open while a refresh read is in flight, then works once the read finishes', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    const drawer = page.locator('#controlsCollapsible');
    const change = page.locator('#sourceChangeBtn');

    // Start a refresh from the drawer and hold its read in flight, then reopen the drawer.
    await page.evaluate(() => { (window as any).__HOLD_FETCH__ = true; });
    await page.click('#filtersToggle');
    await page.click('#sourceRefreshBtn');
    await page.waitForFunction(() => state.liveLoading === true);
    await page.click('#filtersToggle');
    await expect(drawer).toHaveClass(/\bopen\b/);

    // Jira refuses to leave a board mid-read, so nothing changes: the drawer stays open on the
    // board with focus on the button that was pressed, not stranded on a closed, inert drawer.
    await change.click();
    await expect(drawer).toHaveClass(/\bopen\b/);
    await expect(change).toBeFocused();
    await expect(page.locator('#dashboardContent')).toBeVisible();
    await expect(page.locator('#liveBoardChooser')).toBeHidden();

    // Once the read finishes the same activation returns to the picker as before.
    await page.evaluate(() => (window as any).__RELEASE_FETCH__());
    await page.waitForFunction(() => state.liveLoading === false);
    await page.evaluate(() => openFiltersDrawer());   // idempotent: the committed refresh may have re-rendered or closed it
    await expect(drawer).toHaveClass(/\bopen\b/);
    await change.click();
    await expect(drawer).not.toHaveClass(/\bopen\b/);
    await expect(page.locator('#liveBoardSelect')).toBeVisible();
    await expect(page.locator('#dashboardContent')).toBeHidden();
  });

  test('Change project / board with multiple projects returns to the project picker', async ({ page }) => {
    // Project-first: with more than one project on the account, "Change" must
    // return to the PROJECT picker, not jump straight to the (single, stale) board chooser.
    await stubTauri(page, {
      projects: { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }, { id: '2', key: 'BETA', name: 'Beta Project' }] },
      boards: oneBoard(),
      boardConfig: SIMPLE_CONFIG,
      fetch: CANNED,
    });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connect(page);
    await page.waitForSelector('#liveProjectSelect option', { timeout: 10_000 });
    await expect(page.locator('#liveProjectSelect option')).toHaveCount(2);
    await page.selectOption('#liveProjectSelect', 'TEAM');
    await page.click('#liveProjectChooserLoad');
    await page.waitForSelector('#liveBoardSelect option', { timeout: 10_000 });
    await page.click('#liveBoardLoad');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');

    // Mutation-proof: revert liveChangeBoard's branch to `if (liveConnect.boards.length) liveShowBoardChooser()`
    // and this pair reddens — the board chooser would show instead of the project picker.
    await expect(page.locator('#liveProjectChooser')).toBeVisible();
    await expect(page.locator('#liveBoardChooser')).toBeHidden();
  });

  test('Change board clears the reload-restore state (a reload returns to the chooser, not the abandoned board)', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // The loaded board is remembered as the one loaded last (a reload would re-pull it).
    expect(await page.evaluate(() => localStorage.getItem('flowgauge.liveRestore.last'))).toBe('jira');

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();

    // Parked on the chooser, no board is showing — the board loaded last is forgotten and liveActive cleared, so a
    // reload rehydrates to the chooser instead of silently re-pulling the abandoned board. Dropping
    // liveForgetRestoreLast() or the liveActive reset in liveChangeBoard makes these red.
    const after = await page.evaluate(() => ({
      blob: localStorage.getItem('flowgauge.liveRestore.last'),
      liveActive: state.liveActive,
    }));
    expect(after.blob).toBeNull();
    expect(after.liveActive).toBe(false);
  });

  test('Change board then reload re-pulls the board (round trip works)', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.waitForSelector('#liveBoardSelect option');
    await page.click('#liveBoardLoad');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const out = await page.evaluate(() => {
      const cmds = (window as any).__TAURI_CALLS__.map((c: any) => c.cmd);
      return {
        rows: state.rows.length,
        cfg: cmds.filter((c: string) => c === 'jira_board_config').length,
        fetch: cmds.filter((c: string) => c === 'jira_fetch').length,
      };
    });
    expect(out.rows).toBeGreaterThan(0);   // the dataset came back
    expect(out.cfg).toBe(2);               // initial load + reload (retained liveConnect.boards/liveConnect.site)
    expect(out.fetch).toBe(2);
  });

  test('loading a DIFFERENT board clears a stale From/To window', async ({ page }) => {
    await stubTauri(page, { boards: twoBoards, boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connect(page);
    await page.waitForSelector('#liveBoardSelect option', { timeout: 10_000 });
    await page.selectOption('#liveBoardSelect', '7');
    await page.click('#liveBoardLoad');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Anchor a global From/To window to board A — Date objects, as production stores it
    // (11-rendering.js), and OLD enough (2001) to exclude board B's 2025-dated CANNED rows.
    // A stale window that survived onto board B would therefore BLANK it (filtered → 0).
    await page.evaluate(() => {
      state.dateRange = { from: new Date('2001-01-01'), to: new Date('2001-01-31') };
    });

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await page.waitForSelector('#liveBoardSelect option');
    await page.selectOption('#liveBoardSelect', '8');
    await page.click('#liveBoardLoad');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Board B is a DIFFERENT dataset — board A's window must not silently narrow/blank it.
    // Both assertions carry the mutation-proof: revert the clear → `from` stays a Date (not
    // null) AND the 2001 window filters out every 2025 row so `filtered` collapses to 0.
    const out = await page.evaluate(() => ({
      from: state.dateRange.from,
      filtered: state.filtered.length,
    }));
    expect(out.from).toBeNull();
    expect(out.filtered).toBeGreaterThan(0);
  });

  test('refreshing the SAME board keeps an existing From/To window', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Date objects, as production stores the window (11-rendering.js).
    await page.evaluate(() => {
      state.dateRange = { from: new Date('2001-01-01'), to: new Date('2001-01-31') };
    });

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');
    // Wait for the re-pull to COMMIT, not just dispatch: liveRefreshBoard shows the refresh dock
    // on click and hides it ONLY after liveIngestAndRender re-renders the board (its success path).
    // Keying on the dock-hide — a post-ingest signal — rather than the stub's dispatch-time fetch
    // count means a clear wrongly added ANYWHERE in the refresh ingest path is observed before we read.
    await expect(page.locator('#liveRefreshDock')).toBeHidden();
    // Sanity: a real second pull actually happened (not a no-op that trivially left the window intact).
    expect(await page.evaluate(() => (window as any).__TAURI_CALLS__.filter((c: any) => c.cmd === 'jira_fetch').length)).toBe(2);

    // A same-board refresh must PRESERVE the user's window — only a different board clears it.
    const out = await page.evaluate(() => ({
      from: state.dateRange.from ? new Date(state.dateRange.from).getTime() : null,
      to: state.dateRange.to ? new Date(state.dateRange.to).getTime() : null,
    }));
    expect(out.from).toBe(Date.UTC(2001, 0, 1));
    expect(out.to).toBe(Date.UTC(2001, 0, 31));
  });

  test('Change board from an inference origin (project with no boards) re-shows the project-key fallback', async ({ page }) => {
    // A project with no listable boards → auto-inference pull (project-first), which leaves liveConnect.boards
    // empty. The single project auto-selects, has no boards, so we infer by it and load straight in.
    await stubTauri(page, { boards: { values: [] }, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connect(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#liveBoardBtn')).toBeVisible();

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');
    await expect(page.locator('#liveProjectFallback')).toBeVisible();
    await expect(page.locator('#liveBoardChooser')).toBeHidden();
  });

  test('Disconnect clears a visible project picker (no stale chooser on the returned connect surface)', async ({ page }) => {
    // Multiple projects + the picked one has no boards → auto-infer loads WITHOUT hiding the project
    // picker (its hidden attr stays false, only masked by #emptyState). Disconnect must re-hide it and
    // clear its <select>, else the stale picker reappears below the connect form with clickable options.
    await stubTauri(page, {
      projects: { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }, { id: '2', key: 'BETA', name: 'Beta Project' }] },
      boards: { values: [] },
      fetch: CANNED,
    });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connect(page);
    await page.waitForSelector('#liveProjectSelect option', { timeout: 10_000 });
    await page.selectOption('#liveProjectSelect', 'TEAM');
    await page.click('#liveProjectChooserLoad');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });   // auto-infer (no boards)

    await page.click('#liveBoardBtn');
    await page.click('#liveDisconnectBtn');

    await expect(page.locator('#emptyState')).toBeVisible();
    await expect(page.locator('#liveProjectChooser')).toBeHidden();
    await expect(page.locator('#liveProjectSelect option')).toHaveCount(0);
  });

  test('Disconnect invokes jira_disconnect, wipes data, and returns to the connect form', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    await page.click('#liveBoardBtn');
    await page.click('#liveDisconnectBtn');

    // The Rust command receives only its non-secret status observer.
    const dc = await page.evaluate(() => (window as any).__TAURI_CALLS__.find((c: any) => c.cmd === 'jira_disconnect'));
    expect(dc).toBeTruthy();
    expect(dc.args).toEqual({ onStatus: 'channel' });

    await expect(page.locator('#emptyState')).toBeVisible();
    await expect(page.locator('#liveConnectForm')).toBeVisible();
    await expect(page.locator('#liveBoardChooser')).toBeHidden();
    await expect(page.locator('#liveProjectFallback')).toBeHidden();
    await expect(page.locator('#dashboardContent')).toBeHidden();
    await expect(page.locator('#liveBoardBtn')).toBeHidden();
    await expect(page.locator('#liveBoardSelect option')).toHaveCount(0);   // chooser select reset

    const st = await page.evaluate(() => ({
      rows: state.rows.length,
      active: state.liveActive,
      cfg: state.liveBoardConfig,
    }));
    expect(st.rows).toBe(0);          // data wiped so an incidental refresh() can't resurrect it
    expect(st.active).toBe(false);
    expect(st.cfg).toBeNull();
  });

  test('manual connect shows the signed-in site and Disconnect on the connect screen', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await expect(page.locator('#liveConnectedRow')).toBeHidden();   // not signed in yet
    await connect(page);
    await expect(page.locator('#liveBoardChooser')).toBeVisible({ timeout: 10_000 });   // signed in, no board loaded
    await expect(page.locator('#liveConnectedSite')).toHaveText('Connected to team.atlassian.net');
    await expect(page.locator('#liveProjectDisconnect')).toBeVisible();
  });

  test('connect-screen Disconnect during the project-list load signs out and the late list is discarded', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.evaluate(() => { (window as any).__HOLD_PROJECTS__ = true; });
    await connect(page);
    await page.waitForFunction(() => typeof (window as any).__RELEASE_PROJECTS__ === 'function', null, { timeout: 10_000 });

    // Mid-load: the row is shown and Disconnect works, retiring the held load.
    await expect(page.locator('#liveConnectedRow')).toBeVisible();
    await page.click('#liveProjectDisconnect');
    expect(await cmdCounts(page)).toContain('jira_disconnect');
    await expect(page.locator('#liveConnectedRow')).toBeHidden();
    await expect(page.locator('#liveConnectSignIn')).toBeVisible();
    await expect(page.locator('#liveConnectSite')).toBeVisible();
    await expect(page.locator('#liveConnectToken')).toHaveValue('');

    // The held project list arrives after Disconnect: it must not restore a picker or read boards.
    await page.evaluate(() => (window as any).__RELEASE_PROJECTS__());
    await page.evaluate(() => new Promise(r => setTimeout(r, 0)));
    await expect(page.locator('#liveProjectChooser')).toBeHidden();
    await expect(page.locator('#liveBoardChooser')).toBeHidden();
    await expect(page.locator('#liveConnectedRow')).toBeHidden();
    expect(await cmdCounts(page)).not.toContain('jira_boards');
  });

  test('the connected-site text renders a tenant site containing HTML as literal text', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.fill('#liveConnectSite', '<b>x</b>.atlassian.net');
    await page.fill('#liveConnectEmail', 'me@team.com');
    await page.fill('#liveConnectToken', 'secret-token');
    await page.click('#liveConnectSubmit');
    await expect(page.locator('#liveConnectedSite')).toHaveText('Connected to <b>x</b>.atlassian.net', { timeout: 10_000 });
    await expect(page.locator('#liveConnectedSite b')).toHaveCount(0);
  });

  test('Disconnect on the connect screen clears the session as the chip\'s Disconnect does', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connect(page);
    await expect(page.locator('#liveProjectDisconnect')).toBeVisible({ timeout: 10_000 });

    await page.click('#liveProjectDisconnect');

    // Same Rust command, same call as the chip's Disconnect: only its non-secret status observer.
    const dc = await page.evaluate(() => (window as any).__TAURI_CALLS__.find((c: any) => c.cmd === 'jira_disconnect'));
    expect(dc).toBeTruthy();
    expect(dc.args).toEqual({ onStatus: 'channel' });

    await expect(page.locator('#liveConnectedRow')).toBeHidden();
    await expect(page.locator('#liveProjectChooser')).toBeHidden();
    await expect(page.locator('#liveBoardChooser')).toBeHidden();
    await expect(page.locator('#liveBoardSelect option')).toHaveCount(0);
    await expect(page.locator('#liveConnectSignIn')).toBeVisible();
    await expect(page.locator('#liveConnectOAuth')).toBeVisible();
    await expect(page.locator('#liveConnectSite')).toBeVisible();
    await expect(page.locator('#liveConnectEmail')).toBeVisible();
    await expect(page.locator('#liveConnectToken')).toBeVisible();
    await expect(page.locator('#liveConnectToken')).toHaveValue('');
    await expect(page.locator('#liveConnectStatus')).toHaveText('Disconnected.');
    await expect(page.locator('#liveBoardBtn')).toBeHidden();
    const st = await page.evaluate(() => ({
      rows: state.rows.length,
      active: state.liveActive,
      cfg: state.liveBoardConfig,
    }));
    expect(st.rows).toBe(0);
    expect(st.active).toBe(false);
    expect(st.cfg).toBeNull();
  });

  test('after Disconnect, an incidental refresh() is safe and keeps the dashboard hidden', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await page.click('#liveBoardBtn');
    await page.click('#liveDisconnectBtn');
    await expect(page.locator('#emptyState')).toBeVisible();

    // The genuine incidental path (a theme/CVD toggle calls refresh() when state.rows.length).
    // With rows wiped this must neither throw nor un-hide the disconnected dashboard.
    const res = await page.evaluate(() => {
      try { refresh(); return 'ok'; } catch (e) { return String(e); }
    });
    expect(res).toBe('ok');
    await expect(page.locator('#dashboardContent')).toBeHidden();
    await expect(page.locator('#viewmodeStrip')).toBeHidden();
    await expect(page.locator('#liveBoardBtn')).toBeHidden();
  });

  test('a CSV import after a live pull hides the chip (state.liveActive clears at the seam)', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#liveBoardBtn')).toBeVisible();

    const csv = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv'), 'utf8');
    await page.evaluate((text) => {
      parseCSVFromText(text, 'jira_transitions.csv', false);
    }, csv);

    await expect(page.locator('#dashboardContent')).toBeVisible();   // the CSV rendered (strip visible)
    await expect(page.locator('#liveBoardBtn')).toBeHidden();        // but the chip is gone
    const active = await page.evaluate(() => state.liveActive);
    expect(active).toBe(false);
  });

  test('an empty/invalid CSV over a live board keeps the live board (chip stays)', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#liveBoardBtn')).toBeVisible();

    // A header-only / empty / non-Jira file dropped over a working live board takes
    // parseCSVFromText's zero-rows guard. That guard
    // does not clobber the prior dataset — a live board IS a loaded dataset, so it is
    // KEPT intact under an explanatory error rather than being silently wiped. liveActive
    // stays true and the chip stays visible, correctly labelled for the still-live board
    // (commitDataset puts liveActive back to its pre-load value on every
    // refusal, so the chip needs no re-sync). Mutation-proof: revert the restore →
    // liveActive goes false and the chip hides → both assertions redden.
    await page.evaluate(() => {
      parseCSVFromText('Issue key,Summary\n', 'empty.csv', false);
    });
    await expect(page.locator('.error-banner')).toContainText('kept the current dataset');
    await expect(page.locator('#viewmodeStrip')).toBeVisible();   // live dashboard still up
    await expect(page.locator('#liveBoardBtn')).not.toHaveCSS('display', 'none');
    const r = await page.evaluate(() => ({
      active: state.liveActive,
      rows: state.rows.length,
    }));
    expect(r.active).toBe(true);          // live board kept, not wiped
    expect(r.rows).toBeGreaterThan(0);    // and its data is still present, not blanked
  });

  test('the menu opens/closes with aria, Esc (refocus), and click-away — bell parity', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#liveBoardBtn')).toBeVisible();
    const btn = page.locator('#liveBoardBtn');
    const menu = page.locator('#liveBoardMenu');
    // Closed ⇒ inert, like every header popover: its actions are unreachable by keyboard.
    await expect(menu).toHaveJSProperty('inert', true);
    await expect(menu).toHaveAttribute('aria-hidden', 'true');

    await btn.click();
    await expect(menu).toHaveClass(/\bopen\b/);
    await expect(btn).toHaveAttribute('aria-expanded', 'true');
    await expect(menu).toHaveJSProperty('inert', false);
    // The width the stylesheet gives it is the width it is anchored with, so it sits inside the
    // viewport; the later .snapshot-panel rule must not widen it. Open-state guard above, then
    // retrying geometry matchers (docs/TESTING-STRATEGY.md).
    await expect(menu).toHaveCSS('width', '240px');
    await expect.poll(async () => { const b = (await menu.boundingBox())!; return b.x + b.width; }).toBeLessThanOrEqual(page.viewportSize()!.width);

    await page.keyboard.press('Escape');
    await expect(menu).not.toHaveClass(/\bopen\b/);
    await expect(btn).toHaveAttribute('aria-expanded', 'false');
    await expect(menu).toHaveJSProperty('inert', true);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('liveBoardBtn');   // Esc refocuses the chip

    await btn.click();
    await expect(menu).toHaveClass(/\bopen\b/);
    // Exclusion half: a click INSIDE the open menu (its 6px padding, not an action button)
    // must NOT close it — proves the closest('#liveBoardMenu') guard in the click-away handler
    // (a button click would close via its own handler and mask a dropped exclusion).
    await page.click('#liveBoardMenu', { position: { x: 3, y: 3 } });
    await expect(menu).toHaveClass(/\bopen\b/);
    // …and a click OUTSIDE the chip + menu closes it.
    await page.click('.viewmode-label');
    await expect(menu).not.toHaveClass(/\bopen\b/);
  });

  test('the open menu has no WCAG A/AA violation and names every control with its visible label', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await page.locator('#liveBoardBtn').click();
    await expect(page.locator('#liveBoardMenu')).toHaveClass(/\bopen\b/);
    expect.soft(await axeFindings(page, '#liveBoardMenu'), 'axe on the live board menu').toEqual([]);
    expect.soft(await labelInNameFindings(page, '#liveBoardMenu'), 'a form control leaves out its visible label (WCAG 2.5.3)').toEqual([]);
  });

  // The Tools popover contract, applied to the chip menu: opening moves focus to the first action,
  // Tab walks the menu and Tab out closes it into the page, Esc returns to the chip, and only a
  // keyboard opening shows the focus ring.
  test('the menu takes keyboard focus on open, returns it to the chip on Escape, closes when Tab leaves it, and shows no ring after a pointer opening', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#liveBoardBtn')).toBeVisible();
    const btn = page.locator('#liveBoardBtn');
    const menu = page.locator('#liveBoardMenu');
    const refresh = page.locator('#liveRefreshBtn');
    const ring = () => refresh.evaluate(el => el.matches(':focus-visible'));

    await btn.click();
    await expect(menu).toHaveClass(/\bopen\b/);
    await expect(refresh).toBeFocused();
    expect(await ring()).toBe(false);   // a pointer opening shows no ring
    await page.keyboard.press('Escape');
    await expect(menu).not.toHaveClass(/\bopen\b/);
    await expect(btn).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(refresh).toBeFocused();
    expect(await ring()).toBe(true);    // a keyboard opening does
    await page.keyboard.press('Escape');
    await expect(menu).not.toHaveClass(/\bopen\b/);
    await expect(btn).toBeFocused();

    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(page.locator('#liveChangeBoardBtn')).toBeFocused();
    await expect(menu).toHaveClass(/\bopen\b/);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(page.locator('#liveDisconnectBtn')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(menu).not.toHaveClass(/\bopen\b/);
    await expect(btn).toHaveAttribute('aria-expanded', 'false');
    await expect(menu).toHaveJSProperty('inert', true);
    // Focus continues into the page after the header: not on body (it left the document), not in
    // the menu, and not back on a header control that precedes the Tools panel.
    expect(await page.evaluate(() => {
      const el = document.activeElement;
      return !!el && el !== document.body && !el.closest('#liveBoardMenu')
        && !!(document.getElementById('toolsPanel')!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    })).toBe(true);
  });

  // The open-menu guard in showIconTip, not the aria-expanded observer: re-entering the
  // chip while its menu stays open changes no attribute, so only the guard keeps the tip
  // off the menu. The tip shows synchronously on mouseenter, so there is no delay to wait out.
  test('re-hovering the chip while its menu is open does not reopen the icon tip', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    const btn = page.locator('#liveBoardBtn');
    const menu = page.locator('#liveBoardMenu');
    const tip = page.locator('#iconTip');
    await expect(btn).toBeVisible();
    // Starting-state guard: a hover on the closed chip does open the tip in this setup.
    await btn.hover();
    await expect(tip).toHaveClass(/is-open/);

    await btn.click();
    await expect(btn).toHaveAttribute('aria-expanded', 'true');
    await expect(tip).not.toHaveClass(/is-open/);
    await menu.hover();
    await btn.hover();
    await expect(btn).toHaveAttribute('aria-expanded', 'true');
    await expect(tip).not.toHaveClass(/is-open/);
  });

  // The original coverage for the phone icon-only rule
  // (`.viewmode-strip .snapshot-btn .sb-label`, src/style/11-header.css) injected a
  // hand-built button whose span hard-coded class="live-board-name sb-label" into
  // tests/responsive-narrow.spec.ts -- so it proved the CSS rule works on a SHAPE
  // the test itself constructed, not on the real chip. Deleting `sb-label` from the
  // span built in src/script/01-live-connect.js left that test green. This test
  // drives the real #liveBoardBtn/#liveBoardName via the Tauri stub instead.
  //
  // Mutation-proof: removing `sb-label` from the span built in 01-live-connect.js
  // leaves #liveBoardName visible at 390px and reddens the phone assertion below; so
  // does reverting the `.viewmode-strip .snapshot-btn .sb-label` rule in
  // src/style/11-header.css. This test covers both halves of the fix.
  test('the live-board chip collapses to icon-only on a phone viewport', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard('Acme Delivery'), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#liveBoardBtn')).toBeVisible();

    // Starting-state guard: at desktop the name label is visible, so the phone
    // assertion below can't pass vacuously (i.e. because the label was hidden all along).
    //
    // Both use the RETRYING toHaveCSS, never evaluate(getComputedStyle(...)):
    // setViewportSize returns before the media query has necessarily been re-applied,
    // so a synchronous read races style recalculation. The same pattern was measured
    // flaky 2-of-6 in responsive-narrow.spec.ts before it was converted.
    await expect(page.locator('#liveBoardName')).not.toHaveCSS('display', 'none');

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#liveBoardName')).toHaveCSS('display', 'none');
  });

  test('an in-flight connect blocks a concurrent refresh from firing jira_fetch', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    expect((await cmdCounts(page)).filter((c: string) => c === 'jira_fetch')).toHaveLength(1);   // the initial load's own pull

    // Arm the hang, then fire a SECOND connect (production clears the token on success, so
    // refill it) without awaiting it — jira_connect never resolves, so liveConnectDoConnect
    // stays suspended mid-flight, exactly like a slow reconnect racing a refresh click.
    await page.evaluate(() => {
      (window as any).__HANG_CONNECT__ = true;
      (document.getElementById('liveConnectToken') as HTMLInputElement).value = 'secret-token-2';
      void liveConnectDoConnect();
    });
    expect((await cmdCounts(page)).filter((c: string) => c === 'jira_connect')).toHaveLength(2);   // the hung attempt did start

    // While that connect is still pending, drive the refresh path directly. Before this
    // fix, liveConnectDoConnect only CHECKED state.liveLoading — it never SET it — so this refresh
    // could still fire jira_fetch for the OLD tenant while the new jira_connect raced it over
    // the same shared Rust session. If the fix is reverted, state.liveLoading stays false during the
    // hang and this refresh proceeds, adding a second jira_fetch call below.
    // Await the full refresh: with the fix, state.liveLoading is set so liveRefreshBoard's guard
    // returns instantly; if reverted, this awaits the whole re-pull and the extra jira_fetch
    // lands BEFORE the count read below — so the mutation is caught deterministically, not by
    // relying on the microtask queue draining during the count round-trip.
    await page.evaluate(async () => {
      await liveRefreshBoard();
    });
    expect((await cmdCounts(page)).filter((c: string) => c === 'jira_fetch')).toHaveLength(1);   // no fetch fired while connect hung
  });

  // A live board is read, not exported: nothing on it is a file to re-take or a CSV.
  test('a live Jira board names a live read where a CSV load names the CSV', async ({ page }) => {
    // An earlier delivery stretches the history to the eight weekly periods the WIP trend needs.
    const EARLIER = {
      key: 'TEAM-0',
      fields: { summary: 'Earlier', issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: '2024-09-01T00:00:00.000Z', resolutiondate: '2024-09-10T00:00:00.000Z', flagged: false },
      changelog: { histories: [
        { created: '2024-09-02T00:00:00.000Z', items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: '2024-09-10T00:00:00.000Z', items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] },
    };
    // Jira's Done category with no resolution date and no recorded move into Done: delivered, undated.
    const UNDATED = {
      key: 'TEAM-9',
      fields: { summary: 'Undated', issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: '2024-10-01T00:00:00.000Z', flagged: false },
      changelog: { histories: [] },
    };
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: { ...CANNED, issues: [...CANNED.issues, EARLIER, UNDATED] } });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => state.liveActive)).toBe(true);

    const stillOpenGuard = () => page.evaluate(() => {
      // @ts-expect-error — script-scope
      renderMCGuard({ state: 'none', rows: 2 }, {}, null, '');
      return document.getElementById('mcSampleGuard')!.textContent;
    });
    const wipTip = page.locator('#kpiRow [data-tile-id="wip"] .info-btn');
    const reviewNote = page.locator('#detailPanel [data-signal="review-rounds"] .quality-signal-note');
    const returnedNote = page.locator('#qualitySignals [data-signal="returned"] .quality-signal-note');
    const intro = page.locator('.override-intro');

    await expect(wipTip).toHaveAttribute('data-tip', /The trend tracks .* or the board was read a few days ago\.$/);
    const liveGuard = await stillOpenGuard();
    expect(liveGuard).toContain('of this board read');
    expect(liveGuard).toContain('Refresh the board after the day closes');
    expect(liveGuard).not.toContain('export');
    await page.getByRole('button', { name: /Data coverage/ }).click();
    await expect(reviewNote).toContainText('unavailable on a Jira board');
    await page.keyboard.press('Escape');
    await expect(returnedNote).toHaveText('All available history · 1 delivered candidate without a completion date. Jira: fix Resolved or Status Category Changed on the issue, then refresh the board.');
    await page.evaluate(() => openStageEditorModal());
    await expect(intro).toContainText('Pre-filled from your Jira board');
    await page.keyboard.press('Escape');

    const csv = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv'), 'utf8');
    await page.evaluate((text) => {
      parseCSVFromText(text, 'jira_transitions.csv', false);
    }, csv);
    await page.getByRole('button', { name: /Data coverage/ }).click();
    await expect(reviewNote).toContainText('unavailable in this CSV');
    await page.keyboard.press('Escape');
    await expect(returnedNote).not.toContainText('refresh the board');
    expect(await stillOpenGuard()).toContain('Take a fresh export');
    await page.evaluate(() => openStageEditorModal());
    await expect(intro).toContainText('Pre-filled from your CSV');
  });

  // Both advisories prescribe a fix for a file (re-export wider, re-save as UTF-8); a live read has no file.
  test('a live Jira board raises no export-window or file-encoding advisory', async ({ page }) => {
    const FFFD = '�';
    // The only recorded change starts past To Do, and the summary carries three replacement characters.
    const UNDERWAY = {
      key: 'TEAM-1',
      fields: { summary: `Caf${FFFD} Jos${FFFD} Garc${FFFD}a`, issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: '2025-01-01T00:00:00.000Z', resolutiondate: '2025-01-20T00:00:00.000Z', flagged: false },
      changelog: { histories: [
        { created: '2025-01-20T00:00:00.000Z', items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] },
    };
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: { ...CANNED, issues: [UNDERWAY] } });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    const advisoryIds = () => page.evaluate(() => {
      return getActiveAdvisories().map((a: { id: string }) => a.id);
    });

    // Starting-state guard: the board is live and both ungated detectors fire on what it loaded.
    const loaded = await page.evaluate(() => ({
      liveActive: state.liveActive,
      leftCensored: detectLeftCensored(state.rows, (name: string) => state.statusCategoriesById[name]),
      charset: detectCharsetMojibake(state.rawRows),
    }));
    expect(loaded).toEqual({ liveActive: true, leftCensored: { frac: 1, censored: 1, total: 1 }, charset: { count: 3 } });
    const liveIds = await advisoryIds();
    expect(liveIds).not.toContain('left-censored');
    expect(liveIds).not.toContain('charset');

    const csv = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'jira_left_censored.csv'), 'utf8')
      .replaceAll('Alex Stone', `Al${FFFD}x Stone`);
    await page.evaluate((text) => {
      parseCSVFromText(text, 'jira_left_censored.csv', false);
    }, csv);
    const csvIds = await advisoryIds();
    expect(csvIds).toContain('left-censored');
    expect(csvIds).toContain('charset');
  });

  test('a live Jira board with one occupied stage explains the two-band view without naming an export', async ({ page }) => {
    // The sample issue dates from January 2025, and a chart reaching more than 730 days back adds an omission note.
    await page.clock.setFixedTime(new Date('2026-12-31T12:00:00Z'));
    const numericColumn = boardConfig([
      ['To Do', [['To Do', 'new']]],
      ['10001', [['In Progress', 'indeterminate']]],
      ['Done', [['Done', 'done']]],
    ]);
    await stubTauri(page, { boards: oneBoard(), boardConfig: numericColumn, fetch: { ...CANNED, issues: [{ ...CANNED.issues[1], changelog: { histories: [] } }] } });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await buildAllCharts(page);
    await page.locator('.tab-strip button[data-tab="risk"]').click();
    await buildAllCharts(page);
    expect(await page.evaluate(() => state._agingLayout!.hasNumericIdCols)).toBe(true);

    await expect(page.locator('#cfdFootnote')).toHaveText(/^Two bands only, created and resolved:/);
    const twoBandFootnote = 'Two bands only, created and resolved: per-stage bands could not be drawn from the status history of the items in view. Widen the filters or the date window. Cancelled items are withdrawn from the board and shown as neither Done nor in flight.';
    await expect(page.locator('#cfdFootnote')).toHaveText(twoBandFootnote);
    await expect(page.locator('#agingFootnote')).not.toContainText('[CHART] Time in Status');

    // Nine occupied stages are one too many to band singly, so they fold into phases. With one
    // of them Done the fold draws two bands; with all nine in flight it leaves one, and the
    // 2-band view returns although the items have plenty of status history.
    const foldedMode = await page.evaluate(() => {
      const stages = Array.from({ length: 9 }, (_, i) => ({ id: 'st' + i, name: 'S' + i, category: i === 8 ? 'done' : 'active', statuses: ['S' + i] }));
      const DAY = 86400000;
      const rows = getChartRows('cfd');
      const start = +rows[0].created!;
      // Only the intervals are read by the CFD band builder.
      rows[0].flow = { intervals: stages.map((s, i) => ({ status: s.name, start: start + i * DAY, end: start + (i + 1) * DAY })) } as unknown as TransitionFlow;
      Object.assign(state, { workflowDefinition: { stages }, stageIndexOf: buildStageIndexOf({ stages }) });
      // @ts-expect-error — script-scope
      const mode = cfdStageBands(rows, state.dateRange)?.mode;
      stages[8].category = 'active';
      renderCFDChart();
      return mode;
    });
    expect(foldedMode).toBe('category');
    await expect(page.locator('#cfdFootnote')).toHaveText(twoBandFootnote);
  });

  // 00:00 UTC is the previous calendar day in Los Angeles, so every timestamp shifts a day.
  test.describe('in a timezone behind UTC', () => {
    test.use({ timezoneId: 'America/Los_Angeles' });

    test('live Jira advisories describe the board, not an export', async ({ page }) => {
      const issues = ['ALPHA', 'BETA'].flatMap((project) => [1, 2, 3, 4, 5].map((n) => ({
        key: `${project}-${n}`,
        fields: { summary: `Item ${n}`, issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: '2025-01-01T00:00:00.000Z', resolutiondate: '2025-01-20T00:00:00.000Z', flagged: false },
        changelog: { histories: [
          { created: '2025-01-05T00:00:00.000Z', items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
          { created: '2025-01-20T00:00:00.000Z', items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
        ] },
      })));
      await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: { ...CANNED, issues } });
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      await connectAndLoadBoard(page);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

      const timezone = page.locator('#timezoneShiftBanner');
      const multiProject = page.locator('#multiProjectBanner');

      await expandAdvisory(page, 'timezone-shift');
      await expect(timezone).toContainText('timestamps on this board carry a timezone offset');
      await expect(timezone).toContainText('Jira records each timestamp');
      await expandAdvisory(page, 'multi-project');
      await expect(multiProject.locator('.pb-headline')).toContainText('This board blends 2 projects into one view');
      await expect(multiProject).toContainText('share a board');
      await expect(multiProject).toContainText('use Change board');
      const label = await page.evaluate(() => {
        // @ts-expect-error — script-scope
        return getActiveAdvisories().find((a: { id: string }) => a.id === 'multi-project').label;
      });
      expect(label).toBe('Board blends 2 projects into one view');

      const csv = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'jira_multi_project.csv'), 'utf8');
      await page.evaluate((text) => {
        parseCSVFromText(text, 'jira_multi_project.csv', false);
      }, csv);
      await expandAdvisory(page, 'multi-project');
      await expect(multiProject.locator('.pb-headline')).toContainText('This export blends 3 projects into one view');
      await expect(multiProject).toContainText('re-export a single board');
    });
  });
});
