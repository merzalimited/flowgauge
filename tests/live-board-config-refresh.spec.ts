import { test, expect } from '@playwright/test';
import { CANNED, boardConfig, connectAndLoadBoard } from './_live-helpers';
import { INDEX_HTML } from './_helpers';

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
