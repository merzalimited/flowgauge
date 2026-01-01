import { test, expect } from '@playwright/test';
import { SIMPLE_CONFIG, oneBoard, connectAndLoadBoard as connectAndStartLoad } from './_live-helpers';
import { INDEX_HTML } from './_helpers';

// Per-issue streamed progress + Cancel for the desktop live pull. The Rust transport
// (jira/pull.rs) streams FetchProgress ticks over a Tauri ipc::Channel and honours a cancel
// flag; that half is manual-smoke-only. These specs prove the JS half entirely in
// Chromium by stubbing window.__TAURI__.core — including a FAKE core.Channel whose
// send() drives the production onmessage handler, and a holdable/cancellable jira_fetch.
// They assert the OBSERVABLE invariants: the bar reflects streamed ticks, Cancel calls
// jira_cancel AND discards the partial pull (a half-fetched board = wrong metrics), and
// a normal pull still renders (the Channel addition didn't break the happy path).

// A real failure whose message merely mentions "cancel": only the kind 'cancelled' is a user cancel.
const CANCEL_WORDED_FAILURE = { kind: 'throttled', endpoint: '/rest/api/3/search/jql', message: 'Rate limit cancelled by throttle' };
const D = (m: number, d: number) => new Date(Date.UTC(2025, m - 1, d)).toISOString();

const CANNED = {
  partial: false,
  errors: [],
  issues: [
    {
      key: 'TEAM-1',
      fields: { summary: 'Build it', issuetype: 'Story', status: 'Done', statusCategory: 'Done', priority: 'High', assignee: 'Ann', reporter: 'Bob', project: 'TEAM', labels: ['backend'], created: D(1, 1), resolutiondate: D(1, 20), flagged: false },
      changelog: { histories: [
        { created: D(1, 5), author: { displayName: 'Ann' }, items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: D(1, 20), author: { displayName: 'Bob' }, items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] },
    },
    {
      key: 'TEAM-2',
      fields: { summary: 'Stuck', issuetype: 'Story', status: 'In Progress', statusCategory: 'In Progress', created: D(1, 2), flagged: true },
      changelog: { histories: [
        { created: D(1, 3), author: { displayName: 'Ann' }, items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
      ] },
    },
  ],
};

interface StubOpts {
  boards?: unknown;
  boardConfig?: unknown;
  fetch?: unknown;
  hold?: boolean;       // jira_fetch holds in-flight until release/cancel (deterministic, no timing race)
  total?: number;       // the streamed changelog total
  holdAt?: number;      // the streamed `done` count at the changelog hold point
  holdPhase?: string;   // 'listing' → hold BEFORE any changelog tick (test the indeterminate state via the channel)
  listingFound?: number; // the streamed listing `done` (found-so-far) count
  reresolveAt?: number;  // after the changelog hold tick, stream a parity-mismatch re-resolve: a restart at
                         // zero under 'changelog-reresolve', then held at this `done` (models jira/pull.rs)
  fetchError?: unknown;  // jira_fetch rejects with this { kind, ... } failure, thrown as is (a real, non-cancel failure)
  fetch2?: unknown;     // the result for the 2nd+ (refresh) jira_fetch — first uses `fetch`
  fetchError2?: unknown; // the 2nd+ (refresh) jira_fetch rejects with this (first pull succeeds)
  cancelDoesNotReject?: boolean; // hold loop IGNORES the cancel flag, resolving on release only —
                                 // models a fetch that already completed server-side (the cancel
                                 // lost the race to a resolved promise).
}

// Stub window.__TAURI__.core with a FAKE Channel + a holdable/cancellable jira_fetch.
// The fake Channel.send() invokes the production-assigned onmessage synchronously,
// exactly like the real Rust→JS push. With hold:true the fetch streams a couple of
// ticks then parks on a poll loop until the test sets window.__RELEASE_FETCH__ (resolve)
// or jira_cancel flips the cancel flag (reject {kind: 'cancelled'}, like the Rust loop).
function stubTauri(page: import('@playwright/test').Page, opts: StubOpts = {}) {
  return page.addInitScript((o) => {
    (window as any).__TAURI_CALLS__ = [];
    (window as any).__RELEASE_FETCH__ = false;
    let cancelRequested = false;
    class FakeChannel {
      onmessage: ((m: unknown) => void) | null = null;
      send(m: unknown) { if (this.onmessage) this.onmessage(m); }
    }
    (window as any).__TAURI__ = {
      core: {
        Channel: FakeChannel,
        invoke: async (cmd: string, args: any) => {
          (window as any).__TAURI_CALLS__.push({ cmd, args });
          if (cmd === 'jira_connect') return { displayName: 'Test User' };
          if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
          if (cmd === 'jira_boards') return (o as any).boards || { values: [] };
          if (cmd === 'jira_board_config') return (o as any).boardConfig || null;
          if (cmd === 'jira_cancel') { cancelRequested = true; return null; }
          if (cmd === 'jira_disconnect') return null;
          if (cmd === 'jira_fetch') {
            // Differentiate the refresh (2nd+) pull so a spec can make ONLY the re-pull fail or
            // return empty (fetchError2 / fetch2), leaving the first pull to render a board.
            const nFetch = (window as any).__TAURI_CALLS__.filter((c: any) => c.cmd === 'jira_fetch').length;
            const isRefresh = nFetch >= 2;
            const em = isRefresh && (o as any).fetchError2 != null ? (o as any).fetchError2 : (o as any).fetchError;
            if (em) throw em;
            const ch = args && args.onProgress;
            const total = (o as any).total || 10;
            const holdAt = (o as any).holdAt == null ? 3 : (o as any).holdAt;
            if (ch && ch.send) {
              ch.send({ phase: 'listing', done: (o as any).listingFound || 2, total: 0 });
              if ((o as any).holdPhase !== 'listing') {   // hold:listing parks while still indeterminate
                ch.send({ phase: 'changelog', done: 0, total });
                ch.send({ phase: 'changelog', done: holdAt, total });
                if ((o as any).reresolveAt != null) {
                  ch.send({ phase: 'changelog-reresolve', done: 0, total });
                  ch.send({ phase: 'changelog-reresolve', done: (o as any).reresolveAt, total });
                }
              }
            }
            if ((o as any).hold) {
              await new Promise<void>((resolve, reject) => {
                const iv = setInterval(() => {
                  // cancelDoesNotReject: model an already-completed fetch — the Rust loop's
                  // flag check is a no-op once the data is in hand, so it RESOLVES with data
                  // even though Cancel was clicked (the cancel lost the race).
                  if (cancelRequested && !(o as any).cancelDoesNotReject) { clearInterval(iv); reject({ kind: 'cancelled' }); }
                  else if ((window as any).__RELEASE_FETCH__) { clearInterval(iv); resolve(); }
                }, 10);
              });
            }
            return (isRefresh && (o as any).fetch2 != null ? (o as any).fetch2 : (o as any).fetch) || { issues: [] };
          }
          return null;
        },
      },
    };
  }, opts as unknown as Record<string, unknown>);
}

test.describe('Live pull — streamed progress + cancel (stubbed invoke + Channel)', () => {
  test('streams per-issue progress into the determinate bar during a pull', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10, holdAt: 3 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);

    // The held changelog tick (3 of 10) is reflected: visible bar, count, aria-valuenow, fill width.
    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await expect(page.locator('#liveProgressCount')).toHaveText('Loading issue history… 3 of 10');
    await expect(page.locator('#liveProgressBar')).toHaveAttribute('aria-valuenow', '30');
    await expect(page.locator('#liveProgressBar')).toHaveAttribute('aria-valuetext', 'Loading issue history… 3 of 10');
    expect(await page.locator('#liveProgressFill').evaluate((el) => (el as HTMLElement).style.width)).toBe('30%');
    // The per-issue count must NOT flood the polite live region — #liveConnectStatus keeps
    // the coarse message; the count lives in the non-live #liveProgressCount.
    await expect(page.locator('#liveConnectStatus')).toHaveText('Fetching TEAM…');

    // Release → the pull completes, the bar disappears, and the dashboard renders.
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('body')).toHaveClass(/has-data/);
    await expect(page.locator('#liveConnectProgress')).toBeHidden();
  });

  test('listing phase streams the indeterminate state through the real channel', async ({ page }) => {
    // Holds BEFORE any changelog tick, so the only progress the channel carried is the
    // listing tick from the (stubbed) Rust loop — if liveRenderProgress or the channel
    // wiring dropped the listing phase, the indeterminate state would never appear.
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, holdPhase: 'listing', listingFound: 7 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);

    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await expect(page.locator('#liveConnectProgress')).toHaveClass(/live-progress-indeterminate/);
    await expect(page.locator('#liveProgressCount')).toHaveText('Listing issues… (7 found)');
    await expect(page.locator('#liveProgressBar')).toHaveAttribute('aria-valuetext', 'Listing issues… (7 found)');
    // Indeterminate ⇒ no aria-valuenow (ARIA's indeterminate signal).
    expect(await page.locator('#liveProgressBar').getAttribute('aria-valuenow')).toBeNull();

    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('body')).toHaveClass(/has-data/);
  });

  test('a parity-mismatch re-resolve restarts the determinate bar and names why in the live region', async ({ page }) => {
    // The bar had reached 8 of 10 when jira/pull.rs judged a parity mismatch and restarted the whole
    // listing per issue under the 'changelog-reresolve' phase. The restart must stay on the SAME
    // determinate bar (never the indeterminate "Listing issues…" state, which would be the wrong
    // copy) and the polite live region must name the cause — as information, not an error.
    // (Mutation: drop the re-resolve phase from liveRenderProgress's determinate branch and the
    // announcement from the onmessage handler → the count reads "Listing issues…" and the status
    // stays "Fetching TEAM…" → red.)
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10, holdAt: 8, reresolveAt: 1 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);

    await expect(page.locator('#liveConnectStatus')).toHaveText('History check found a mismatch, so every issue is being re-fetched directly. This pull will take longer.');
    await expect(page.locator('#liveConnectStatus')).not.toHaveClass(/live-connect-error/);
    // …and it is actually on screen: the connect card scrolls internally (capped to the viewport)
    // and the status region is its last child, so at this viewport it sits below the fold of the
    // card until revealed. (Mutation: drop the scrollIntoView in liveSetStatus → clipped → red.)
    await expect(page.locator('#liveConnectStatus')).toBeInViewport({ ratio: 1 });   // fully, not a peeking sliver
    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await expect(page.locator('#liveConnectProgress')).not.toHaveClass(/live-progress-indeterminate/);
    await expect(page.locator('#liveProgressCount')).toHaveText('Loading issue history… 1 of 10');
    await expect(page.locator('#liveProgressBar')).toHaveAttribute('aria-valuenow', '10');
    await expect(page.locator('#liveProgressBar')).toHaveAttribute('aria-valuetext', 'Loading issue history… 1 of 10');
    expect(await page.locator('#liveProgressFill').evaluate((el) => (el as HTMLElement).style.width)).toBe('10%');

    // The re-resolve is the same pull, just slower: releasing it renders the board as normal.
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('body')).toHaveClass(/has-data/);
    await expect(page.locator('#liveConnectProgress')).toBeHidden();
  });

  test('Cancel stops the pull, calls jira_cancel, and discards the partial board', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);

    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await page.click('#liveProgressCancel');

    // jira_cancel reached the native layer.
    const calledCancel = await page.evaluate(() => (window as any).__TAURI_CALLS__.some((c: any) => c.cmd === 'jira_cancel'));
    expect(calledCancel).toBe(true);

    // Neutral outcome, NOT an error: progress gone, no dashboard, no rows, chooser still
    // usable. A half-fetched board must never render (it would silently corrupt metrics).
    await expect(page.locator('#liveConnectStatus')).toHaveText('Pull cancelled.');
    await expect(page.locator('#liveConnectStatus')).not.toHaveClass(/live-connect-error/);
    await expect(page.locator('#liveConnectProgress')).toBeHidden();
    await expect(page.locator('body')).not.toHaveClass(/has-data/);
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    await expect(page.locator('#liveBoardLoad')).toBeEnabled();
    // Keyboard focus is moved off the now-disabled Cancel button to the board picker.
    await expect(page.locator('#liveBoardSelect')).toBeFocused();
    expect(await page.evaluate(() => state.rows.length)).toBe(0);
  });

  test('a Cancel that LOSES the race to a resolved fetch still discards the board', async ({ page }) => {
    // The fetch resolves WITH data despite Cancel (cancelDoesNotReject) — the cancel lost the
    // race, so jira_fetch resolves instead of rejecting {kind: 'cancelled'}. The success path must
    // re-check the local cancel flag and discard the result, exactly like the catch branch.
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10, cancelDoesNotReject: true });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);

    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await page.click('#liveProgressCancel');                                   // sets state.liveCancelRequested
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });  // fetch resolves WITH data, racing the cancel

    // The cancel wins: neutral "Pull cancelled." outcome, no board renders, no rows.
    // Mutation: drop the resolved-path cancel re-check → the board renders → body gets
    // has-data and state.rows.length > 0 → these go red.
    await expect(page.locator('#liveConnectStatus')).toHaveText('Pull cancelled.');
    await expect(page.locator('body')).not.toHaveClass(/has-data/);
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    expect(await page.evaluate(() => state.rows.length)).toBe(0);
  });

  test('a CSV loaded mid-pull wins the race — the finishing live pull is discarded', async ({ page }) => {
    // The held live pull is still in flight when the user loads a CSV over it via the real
    // upload path. Releasing the fetch afterwards must NOT clobber the CSV now showing — the
    // state.loadGeneration guard discards the stale pull. (Mutation: revert the guard → the live
    // board commits over the CSV → fileStatus/live chip flip back to the board → red.)
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);
    await expect(page.locator('#liveConnectProgress')).toBeVisible();   // pull is held, in flight

    // Load a CSV over it via the real upload path WHILE the pull is still held.
    const csv = [
      'Issue key,Summary,Status,Status Category,Created,Resolved',
      'DEMO-1,First,Done,Done,1/2/2025 9:00:00,1/15/2025 9:00:00',
    ].join('\n');
    await page.locator('#fileInput').setInputFiles({ name: 'race.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#fileStatus')).toHaveText(/race\.csv/);

    // Release the held live fetch — it resolves AFTER the CSV won, so it must be discarded.
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('#liveConnectStatus')).toHaveText('Pull discarded: a different dataset was loaded.');

    // The CSV dataset is still what's showing: fileStatus names it, the live chip is absent,
    // and state carries the CSV's single row, not the live board's two.
    await expect(page.locator('#fileStatus')).toHaveText(/race\.csv/);
    await expect(page.locator('#liveBoardBtn')).toBeHidden();
    expect(await page.evaluate(() => state.rows.length)).toBe(1);
    expect(await page.evaluate(() => state.liveActive)).toBe(false);
  });

  test('a real error whose message contains "cancel" surfaces as an error, not a swallowed cancel', async ({ page }) => {
    // Regression guard for the exact-match cancel detection: the user did NOT click Cancel,
    // so a real failure whose text merely contains "cancel" must show as an error and not be
    // silently discarded as "Pull cancelled." (a loose /cancel/ test on the message would mis-swallow it).
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetchError: CANCEL_WORDED_FAILURE });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);

    await expect(page.locator('#liveConnectStatus')).toHaveClass(/live-connect-error/);
    await expect(page.locator('#liveConnectStatus')).not.toHaveText('Pull cancelled.');
    await expect(page.locator('#liveConnectProgress')).toBeHidden();
    await expect(page.locator('body')).not.toHaveClass(/has-data/);
  });

  test('web build (no Tauri) has no progress/cancel surface', async ({ page }) => {
    await page.goto(INDEX_HTML);   // no stub → IS_DESKTOP false → the whole live surface is absent
    await expect(page.locator('#liveConnectProgress')).toHaveCount(0);
    await expect(page.locator('#liveProgressCancel')).toHaveCount(0);
  });
});

// "Refresh board" — the header chip's menu re-pulls the CURRENT live board with the same
// params. It is NON-DESTRUCTIVE: progress lives in the top-level #liveRefreshDock floating OVER
// the live board (NOT the in-#emptyState bar), so the dashboard stays up the whole time and a
// cancelled / empty / errored re-pull leaves the current board byte-intact (the dock shows why).
// liveIngestAndRender only swaps the data in on success. These specs drive it click-by-click and
// assert the observable invariants: the board stays visible (body keeps has-data) during AND
// after an unhappy-path refresh, state.rows is preserved by IDENTITY, the prior board's charts
// don't leak across a successful re-render, and the surface is desktop-only.
const fetchCount = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as any).__TAURI_CALLS__.filter((c: any) => c.cmd === 'jira_fetch').length);
const lastFetchProject = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const f = (window as any).__TAURI_CALLS__.filter((c: any) => c.cmd === 'jira_fetch');
    return f[f.length - 1].args.project;
  });

test.describe('Live pull — Refresh the current board (stubbed invoke + Channel)', () => {
  test('Refresh re-pulls the current board while keeping it visible the whole time', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);                             // first pull HOLDS
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('body')).toHaveClass(/has-data/);  // …released → dashboard renders
    await expect(page.locator('#liveBoardBtn')).toBeVisible();   // the chip appears once live data renders
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = false; });   // re-arm the hold for the refresh

    await page.click('#liveBoardBtn');                            // open the live-board menu
    await expect(page.locator('#liveBoardMenu')).toHaveClass(/open/);
    await page.click('#liveRefreshBtn');

    // DURING the held re-pull: progress floats in the dock OVER the board, and the dashboard is
    // STILL up (no teardown). (Mutation: re-add the liveReturnToEmpty() teardown at the top of
    // liveRefreshBoard → body loses has-data mid-refresh → red.)
    await expect(page.locator('#liveRefreshDock')).toBeVisible();
    await expect(page.locator('body')).toHaveClass(/has-data/);
    await expect.poll(() => fetchCount(page)).toBe(2);           // a SECOND fetch for the same project
    expect(await lastFetchProject(page)).toBe('TEAM');

    // Release → the board re-renders in place and the dock hides.
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('#liveRefreshDock')).toBeHidden();
    await expect(page.locator('body')).toHaveClass(/has-data/);
    expect(await page.evaluate(() => state.rows.length)).toBeGreaterThan(0);
  });

  test('a re-resolve during Refresh is named in the dock, not the hidden connect surface', async ({ page }) => {
    // The refresh path paints into the dock over the live board, whose status region is its own
    // #liveRefreshStatus; the connect surface's region is display:none under body.has-data. The
    // announcement must follow the pull's target. (Mutation: route it through liveConnectSetStatus
    // → the text lands in the unreachable connect region and the dock stays silent → red.)
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10, holdAt: 8, reresolveAt: 2 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);                             // first pull HOLDS
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('body')).toHaveClass(/has-data/);  // …released → dashboard renders
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = false; });   // re-arm the hold for the refresh

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');

    await expect(page.locator('#liveRefreshDock')).toBeVisible();
    await expect(page.locator('#liveRefreshStatus')).toHaveText('History check found a mismatch, so every issue is being re-fetched directly. This pull will take longer.');
    await expect(page.locator('#liveRefreshStatus')).not.toHaveClass(/live-connect-error/);
    await expect(page.locator('#liveRefreshCount')).toHaveText('Loading issue history… 2 of 10');
    await expect(page.locator('#liveRefreshProgress')).not.toHaveClass(/live-progress-indeterminate/);
    await expect(page.locator('body')).toHaveClass(/has-data/);  // the board stays up throughout

    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('#liveRefreshDock')).toBeHidden();
    await expect(page.locator('body')).toHaveClass(/has-data/);
  });

  test('Refresh shows the dock over the live board and Cancel keeps the board byte-intact', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);                             // first pull HOLDS
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = true; });
    await expect(page.locator('body')).toHaveClass(/has-data/);  // …released → dashboard renders
    await page.evaluate(() => { (window as any).__RELEASE_FETCH__ = false; });   // re-arm the hold for the refresh

    // Snapshot the showing board's identity so we can prove it's untouched by a cancelled refresh.
    const before = await page.evaluate(() => ({
      len: state.rows.length,
      firstKey: state.rows[0].key,
      cfg: JSON.stringify(state.liveBoardConfig),
    }));

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');

    // The re-pull paints into the DOCK (over the live board), NOT the in-#emptyState connect bar,
    // and the dashboard stays up. (Mutation: re-add liveReturnToEmpty() at the top of
    // liveRefreshBoard → body loses has-data + #liveConnectProgress shows → red.)
    await expect(page.locator('#liveRefreshDock')).toBeVisible();
    await expect(page.locator('#liveRefreshProgress')).toBeVisible();
    await expect(page.locator('#liveConnectProgress')).toBeHidden();
    await expect(page.locator('body')).toHaveClass(/has-data/);

    await page.click('#liveRefreshCancel');

    // Cancel reached native; the board is KEPT (still has-data), state.rows is the SAME board by
    // identity (length AND first key — a same-length swap would slip past a length-only check),
    // and liveBoardConfig is unchanged. The dock shows the neutral outcome with a Dismiss.
    expect(await page.evaluate(() => (window as any).__TAURI_CALLS__.some((c: any) => c.cmd === 'jira_cancel'))).toBe(true);
    await expect(page.locator('#liveRefreshStatus')).toHaveText('Pull cancelled.');
    await expect(page.locator('#liveRefreshStatus')).not.toHaveClass(/live-connect-error/);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    const after = await page.evaluate(() => ({
      len: state.rows.length,
      firstKey: state.rows[0].key,
      cfg: JSON.stringify(state.liveBoardConfig),
    }));
    expect(after).toEqual(before);
    // The dock offers a Dismiss (board kept) and focus lands there, not on the disabled Cancel.
    await expect(page.locator('#liveRefreshDismiss')).toBeVisible();
    await expect(page.locator('#liveRefreshDismiss')).toBeFocused();
    // Dismiss closes the dock and returns focus to the live-board chip.
    await page.click('#liveRefreshDismiss');
    await expect(page.locator('#liveRefreshDock')).toBeHidden();
    await expect(page.locator('#liveBoardBtn')).toBeFocused();
  });

  test('Refresh replays an inference pull (project with no board config)', async ({ page }) => {
    // A project with no listable boards → auto-inference pull (boardShape null, project-first):
    // the single project auto-selects, has no boards, so we infer by it. Refresh must replay it
    // WITHOUT a board-config fetch.
    await stubTauri(page, { boards: { values: [] }, fetch: CANNED, total: 2 });
    await page.goto(INDEX_HTML);
    await page.fill('#liveConnectSite', 'team.atlassian.net');
    await page.fill('#liveConnectEmail', 'me@team.com');
    await page.fill('#liveConnectToken', 'secret-token');
    await page.click('#liveConnectSubmit');
    await expect(page.locator('body')).toHaveClass(/has-data/, { timeout: 10_000 });

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');

    await expect.poll(() => fetchCount(page)).toBe(2);
    expect(await lastFetchProject(page)).toBe('TEAM');   // the auto-selected project
    // Fallback origin → no board config was ever read, and Refresh doesn't introduce one.
    expect(await page.evaluate(() => (window as any).__TAURI_CALLS__.some((c: any) => c.cmd === 'jira_board_config'))).toBe(false);
    // …and the replay actually carried boardShape:null (inference path), not a stale board config.
    expect(await page.evaluate(() => state.liveBoardConfig)).toBeNull();
    await expect(page.locator('body')).toHaveClass(/has-data/);
  });

  test('Refresh that finds zero issues keeps the current board', async ({ page }) => {
    // fetch #1 renders CANNED; fetch #2 (the refresh) returns zero issues. The board must stay.
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, fetch2: { issues: [] }, total: 2 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    const before = await page.evaluate(() => ({ len: state.rows.length, firstKey: state.rows[0].key, cfg: JSON.stringify(state.liveBoardConfig) }));

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');
    await expect.poll(() => fetchCount(page)).toBe(2);

    // The empty re-pull is announced in the dock; the board is untouched (still has-data, same
    // rows, same liveBoardConfig). (Mutation: drop the zero-issues guard's non-destructiveness /
    // restore the empty board → rows change or has-data drops → red.)
    await expect(page.locator('#liveRefreshStatus')).toHaveText(/No issues found/);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    expect(await page.evaluate(() => ({ len: state.rows.length, firstKey: state.rows[0].key, cfg: JSON.stringify(state.liveBoardConfig) }))).toEqual(before);
  });

  test('Refresh whose re-pull parses to zero usable rows keeps the current board', async ({ page }) => {
    // fetch #2 returns an issue with NO key → jiraIssueToCsvRow emits an empty-Key row that
    // buildTransitionRows drops → state.rows becomes [] AFTER the destructive commit + normalize.
    // This is the post-commit corruption path: the deferred-commit restore must rebuild the board.
    const noKeyIssue = { fields: { summary: 'x', status: 'To Do', statusCategory: 'To Do', created: D(2, 1) }, changelog: { histories: [] } };
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, fetch2: { issues: [noKeyIssue] }, total: 2 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    const before = await page.evaluate(() => ({
      len: state.rows.length,
      firstKey: state.rows[0].key,
      cats: JSON.stringify(state.statusCategoriesById),
      def: JSON.stringify(state.workflowDefinition),
    }));

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');
    await expect.poll(() => fetchCount(page)).toBe(2);

    // The unusable re-pull is announced; the prior board is fully restored — rows AND the
    // normalize-derived state (categories + workflow definition), proving the re-run-normalizeRows
    // restore covers normalizeRows' whole footprint. (Mutation: remove commitDataset's
    // restoreDatasetStash(prior) call → rows become [] → red.)
    await expect(page.locator('#liveRefreshStatus')).toHaveText(/No usable issues/);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    expect(await page.evaluate(() => ({
      len: state.rows.length,
      firstKey: state.rows[0].key,
      cats: JSON.stringify(state.statusCategoriesById),
      def: JSON.stringify(state.workflowDefinition),
    }))).toEqual(before);
  });

  test('Refresh that errors keeps the current board and announces it', async ({ page }) => {
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, fetchError2: { kind: 'http-status', status: 500, endpoint: '/rest/api/3/search/jql' }, total: 2 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    const before = await page.evaluate(() => ({ len: state.rows.length, firstKey: state.rows[0].key }));

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');
    await expect.poll(() => fetchCount(page)).toBe(2);

    // The error is shown in the dock WITH the error class; the board is untouched.
    await expect(page.locator('#liveRefreshStatus')).toHaveClass(/live-connect-error/);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    expect(await page.evaluate(() => ({ len: state.rows.length, firstKey: state.rows[0].key }))).toEqual(before);
  });

  test('a real error containing "cancel" still errors on refresh (exact-match guard)', async ({ page }) => {
    // The user did NOT click Cancel, so a real failure whose text merely contains "cancel" must
    // surface as an error, not be swallowed as "Pull cancelled.". (Mutation: loosen the
    // kind === 'cancelled' check to a /cancel/ test on the message → swallowed as a cancel, no error class → red.)
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, fetchError2: CANCEL_WORDED_FAILURE, total: 2 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);
    await expect(page.locator('body')).toHaveClass(/has-data/);

    await page.click('#liveBoardBtn');
    await page.click('#liveRefreshBtn');
    await expect.poll(() => fetchCount(page)).toBe(2);

    await expect(page.locator('#liveRefreshStatus')).toHaveClass(/live-connect-error/);
    await expect(page.locator('#liveRefreshStatus')).not.toHaveText('Pull cancelled.');
    await expect(page.locator('body')).toHaveClass(/has-data/);
  });

  test('Change board to a board that parses to zero rows keeps the prior board whole in state and off screen', async ({ page }) => {
    // Change board keeps the prior board in memory behind the chooser, and commitDataset puts it
    // back whole when the newly picked board is refused, as it does for every source: rows,
    // inputs, board config AND the date window, which a fresh load resets only inside the commit.
    // Nothing is redrawn or claimed: the chooser stays up with the parse error. (Mutation: reset
    // state.dateRange in the board-chooser caller again, before the pull → the window is gone
    // after the refused load → red.)
    const noKeyIssue = { fields: { summary: 'x', status: 'To Do', statusCategory: 'To Do', created: D(2, 1) }, changelog: { histories: [] } };
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, fetch2: { issues: [noKeyIssue] }, total: 2 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);
    await expect(page.locator('body')).toHaveClass(/has-data/);
    expect(await page.evaluate(() => state.rows.length)).toBeGreaterThan(0);

    await page.click('#liveBoardBtn');
    await page.click('#liveChangeBoardBtn');                      // tears down to the chooser (no visible board)
    await expect(page.locator('#liveBoardChooser')).toBeVisible();
    const capture = () => page.evaluate(() => ({
      rows: state.rows.length,
      rawRows: state.rawRows.length,
      firstKey: state.rows[0]?.key ?? null,
      board: JSON.stringify(state.liveBoardConfig),
      from: String(state.dateRange.from),
      to: String(state.dateRange.to),
    }));
    await page.evaluate(() => { state.dateRange = { from: new Date('2025-01-01'), to: new Date('2025-12-31') }; });
    const before = await capture();
    await page.waitForSelector('#liveBoardSelect option');
    await page.click('#liveBoardLoad');                           // load a board that parses to zero usable rows
    await expect.poll(() => fetchCount(page)).toBe(2);

    // The connect surface shows the parse error — NOT the refresh dock's "kept the current one" —
    // the storefront stays (no board drawn), and the prior board is whole in state. The status is
    // awaited first: it is written after the refused commit, so the capture cannot run early.
    await expect(page.locator('#liveConnectStatus')).toHaveText(/No usable issues/);
    await expect(page.locator('body')).not.toHaveClass(/has-data/);
    expect(await capture()).toEqual(before);
  });

  test('first-connect progress is unaffected by the refresh dock (no cross-surface mis-routing)', async ({ page }) => {
    // The painters route by an explicit target, NOT a mutable flag — so first connect always
    // paints into #liveConnectProgress (in #emptyState), never the dock. (Mutation: route the
    // painters off a _liveRefreshing module flag left set → first-connect bar dead → red.)
    await stubTauri(page, { boards: oneBoard(), boardConfig: SIMPLE_CONFIG, fetch: CANNED, hold: true, total: 10, holdAt: 3 });
    await page.goto(INDEX_HTML);
    await connectAndStartLoad(page);

    await expect(page.locator('#liveConnectProgress')).toBeVisible();
    await expect(page.locator('#liveProgressCount')).toHaveText('Loading issue history… 3 of 10');
    await expect(page.locator('#liveRefreshDock')).toBeHidden();   // the dock never shows on first connect
  });

  test('web build (no Tauri) has no Refresh control or dock', async ({ page }) => {
    await page.goto(INDEX_HTML);   // no stub → IS_DESKTOP false → no live-board chip/menu injected
    await expect(page.locator('#liveRefreshBtn')).toHaveCount(0);
    await expect(page.locator('#liveBoardBtn')).toHaveCount(0);
    await expect(page.locator('#liveRefreshDock')).toHaveCount(0);
  });
});
