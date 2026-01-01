import { test, expect, Page } from '@playwright/test';
import path from 'path';
import { boardConfig, oneBoard, connectAndLoadBoard } from './_live-helpers';
import { figure, INDEX_HTML } from './_helpers';

// The "Here's how we read your board" disclosure strip: ONE
// consolidated, dismissible FIRST-LOAD summary of how Flowgauge mapped the board. It is
// active until the user confirms their workflow (opens + saves the stage editor), and
// while active it FOLDS the per-path first-load signals so they don't triple-shout:
//   • LIVE: the off-board-statuses advisory is folded into its body AND bell label;
//   • both: the unconfirmed "N statuses inferred" pill is suppressed.
// The missing-data banner is NOT folded (a distinct "this data is thin" message).
// Copy is honest per path: LIVE names the board's real COLUMNS (categories are Jira
// ground truth, never "inferred"); CSV names DETECTED STATUSES + inferred categories.
const TRANSITIONS = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

// Fresh load with workflow-confirmation state wiped, so the disclosure is active.
async function loadFresh(page: Page, fixture: string) {
  await page.goto(INDEX_HTML);
  await page.evaluate(() => {
    try {
      Object.keys(localStorage)
        .filter(k => k.startsWith('flowDash.statusCategoryOverrides') || k.startsWith('flowDash.workflowDefinition'))
        .forEach(k => localStorage.removeItem(k));
    } catch (_) { /* ignore */ }
  });
  await page.locator('#fileInput').setInputFiles(fixture);
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

const strip = (p: Page) => p.locator('#pageBoardDisclosure');

test.describe('Board-setup disclosure — CSV path', () => {
  test('first load names the detected statuses + the derived commitment and done stages', async ({ page }) => {
    await loadFresh(page, TRANSITIONS);
    // Read the values the renderer must surface, straight from the workflow definition, so a
    // broken derivation (or a hardcoded label) fails — not a static text match.
    const exp = await page.evaluate(() => {
      const def = state.workflowDefinition;
      return {
        commit: def.stages[def.commitmentStageIndex as number]?.name,
        done: def.stages[def.doneStageIndex as number]?.name,
        n: state.detectedStatusIds.filter((s: any) => !(s.fromBoardColumn && (s.count || 0) === 0)).length,
      };
    });
    // Fixture lock: the synthetic transitions board commits at In Progress, delivers at Done.
    expect(exp.commit).toBe('In Progress');
    expect(exp.done).toBe('Done');

    await expect(strip(page).locator('.page-banner')).toBeVisible();
    await expect(strip(page).locator('.pb-headline')).toHaveText('Set up from your CSV export');
    // Names the ACTUAL derived stages + the detected-status count, and frames CSV categories
    // as inferred (never the LIVE "from your board" wording).
    await expect(strip(page)).toContainText(`${exp.n} status`);
    await expect(strip(page)).toContainText('inferred from your issue history');
    // Ordered phrases (not bare stage names) so a swapped commit/done clause is caught.
    await expect(strip(page)).toContainText(`Work starts at ${exp.commit}`);
    await expect(strip(page)).toContainText(`delivered at ${exp.done}`);
  });

  test('the unconfirmed inferred pill is suppressed while the disclosure shows', async ({ page }) => {
    await loadFresh(page, TRANSITIONS);
    await expect(strip(page).locator('.page-banner')).toBeVisible();
    // The strip carries the "review your categories" message, so the redundant pill is hidden.
    await expect(page.locator('#inferredBadge')).toHaveCount(0);
  });

  test('"Review setup" opens the stage editor', async ({ page }) => {
    await loadFresh(page, TRANSITIONS);
    await page.locator('#boardDisclosureReview').click();
    await expect(page.locator('#stageEditorModal')).toHaveClass(/\bopen\b/);
  });

  test('confirming (an editor save) clears the disclosure and returns the confirmed pill', async ({ page }) => {
    await loadFresh(page, TRANSITIONS);
    await expect(strip(page).locator('.page-banner')).toBeVisible();
    // Open the editor and commit a category change — the real confirm path.
    await page.evaluate(() => (window as any).openStageEditorModal());
    await page.evaluate(() => {
      const sel = document.querySelector('#overrideGrid .stage-cat') as HTMLSelectElement;
      const next = ['todo', 'active', 'wait', 'done', 'abandoned'].find(c => c !== sel.value)!;
      sel.value = next;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Confirmed → the disclosure has served its purpose and steps aside; the green pill returns.
    await expect(strip(page).locator('.page-banner')).toHaveCount(0);
    await expect(page.locator('#inferredBadge')).toHaveClass(/confirmed/);
    expect(await page.evaluate(() => (window as any).boardDisclosureActive())).toBe(false);
  });

  test('dismiss tucks it into the bell (CSV label carries no off-board suffix)', async ({ page }) => {
    await loadFresh(page, TRANSITIONS);
    await page.locator('#boardDisclosureDismiss').click();
    await expect(strip(page).locator('.page-banner')).toHaveCount(0);   // gone inline
    await expect(page.locator('#notifBell')).toBeVisible();
    // The bell also holds the bell-first advisories this fixture raises, so target the
    // board-disclosure entry rather than the total.
    const tucked = await page.evaluate(() => getTuckedAdvisories().map(a => a.id));
    expect(tucked).toContain('board-disclosure');
    await expect(page.locator('#notifCount')).toHaveText(String(tucked.length));
    await page.locator('#notifBell').click();
    await expect(page.locator('.notif-restore[data-notif-id="board-disclosure"]')).toBeVisible();
    // No live board → no off-board fold → plain label.
    const label = await page.evaluate(() => getActiveAdvisories().find(a => a.id === 'board-disclosure')!.label);
    expect(label).toBe('How Flowgauge read your board');
  });

  test('a non-string dataset name does not break the setup banner', async ({ page }) => {
    await loadFresh(page, TRANSITIONS);
    // A restored snapshot is untrusted JSON: a non-string currentCsvName must not throw.
    await page.evaluate(() => {
      // @ts-expect-error — a non-string name, as a restored snapshot's untrusted JSON can carry
      state.currentCsvName = 42;
      renderBoardDisclosure();
    });
    await expect(strip(page).locator('.pb-headline')).toHaveText('Set up from your CSV export');
  });

  test('degrades honestly when there is no Done stage (no "undefined", no "delivered at")', async ({ page }) => {
    await loadFresh(page, TRANSITIONS);
    const html = await page.evaluate(() => {
      // Force the "no Done stage" sentinel (index === stages.length) and re-render the strip.
      state.workflowDefinition.doneStageIndex = state.workflowDefinition.stages.length;
      renderBoardDisclosure();
      return document.getElementById('pageBoardDisclosure')!.innerHTML;
    });
    expect(html).not.toContain('undefined');
    expect(html.toLowerCase()).not.toContain('delivered at');
    // The commitment clause still renders WITH its stage name (not an empty fragment).
    expect(html).toContain('Work starts at <strong>In Progress</strong>');
  });
});

// ── LIVE board path (stubbed Tauri invoke) ──────────────────────────────────
// 3-column board where an issue sits in 'On Hold' (NOT a column) → an off-board
// status with work (mirrors off-board-statuses-advisory.spec).
const D = (m: number, d: number) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
const CONFIG = boardConfig([
  ['To Do', [['To Do', 'new']]],
  ['In Progress', [['In Progress', 'indeterminate']]],
  ['Done', [['Done', 'done']]],
]);
const ISSUES = {
  partial: false, errors: [],
  issues: [
    { key: 'OB-1', fields: { summary: 'Shipped', issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: D(1, 1), resolutiondate: D(1, 9), flagged: false },
      changelog: { histories: [
        { created: D(1, 3), items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: D(1, 9), items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] } },
    { key: 'OB-2', fields: { summary: 'Parked', issuetype: 'Story', status: 'On Hold', statusCategory: 'In Progress', created: D(1, 4), flagged: false },
      changelog: { histories: [
        { created: D(1, 5), items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: D(1, 7), items: [{ field: 'status', fromString: 'In Progress', toString: 'On Hold' }] },
      ] } },
  ],
};
function stubTauri(page: Page, opts: Record<string, unknown> = {}) {
  return page.addInitScript((o) => {
    (window as any).__TAURI__ = {
      core: {
        invoke: async (cmd: string) => {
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
test.describe('Board-setup disclosure — live board path', () => {
  let pageErrors: string[];
  test.beforeEach(async ({ page }) => {
    pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await stubTauri(page, { boards: oneBoard(), boardConfig: CONFIG, fetch: ISSUES });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await connectAndLoadBoard(page);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('names the real columns + commitment/done, and FOLDS the off-board status', async ({ page }) => {
    await expect(strip(page).locator('.page-banner')).toBeVisible();
    // LIVE wording: the board name, its column COUNT, and the real commitment/done columns.
    await expect(strip(page).locator('.pb-headline')).toHaveText('Set up from your TEAM board');
    await expect(strip(page)).toContainText(figure('3 columns'));
    // Ordered phrases so a swapped commit/done clause can't pass.
    await expect(strip(page)).toContainText('work starts at In Progress');
    await expect(strip(page)).toContainText('delivered at Done');
    // Off-board 'On Hold' is FOLDED into the disclosure body (auto-placed), never "inferred".
    await expect(strip(page)).toContainText('On Hold');
    await expect(strip(page)).toContainText('auto-placed');
    await expect(strip(page)).not.toContainText('inferred');
    // The standalone off-board banner is suppressed (no double-shout), and the registry lists
    // board-disclosure NOT off-board-statuses → the bell can't double-count.
    await expect(page.locator('#offBoardBanner')).toHaveCount(0);
    const ids = await page.evaluate(() => getActiveAdvisories().map(a => a.id));
    expect(ids).toContain('board-disclosure');
    expect(ids).not.toContain('off-board-statuses');
  });

  test('dismissing the live disclosure keeps the off-board caveat in the bell label (no silent loss)', async ({ page }) => {
    await page.locator('#boardDisclosureDismiss').click();
    await expect(strip(page).locator('.page-banner')).toHaveCount(0);
    await expect(page.locator('#notifBell')).toBeVisible();
    await expect(page.locator('#notifCount')).toHaveText('1');   // ONE row, not disclosure + off-board
    // The single tucked row is the disclosure, and its label still carries the off-board count —
    // so the caveat survives dismissal even though the off-board banner never rendered.
    const tucked = await page.evaluate(() => getTuckedAdvisories().map(a => a.id));
    expect(tucked).toEqual(['board-disclosure']);
    await page.locator('#notifBell').click();
    await expect(page.locator('#notifList')).toContainText('not on your board');
  });
});

// A project with no boards: the lone project auto-selects and the pull falls back to the
// project scope, so there is no board configuration. It is still Jira data, never a CSV.
test.describe('Board-setup disclosure — boardless live Jira pull', () => {
  test.beforeEach(async ({ page }) => {
    await stubTauri(page, { boards: { values: [] }, fetch: ISSUES });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.fill('#liveConnectSite', 'team.atlassian.net');
    await page.fill('#liveConnectEmail', 'me@team.com');
    await page.fill('#liveConnectToken', 'secret-token');
    await page.click('#liveConnectSubmit');
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => state.liveBoardConfig)).toBeNull();
  });

  test('a live Jira pull with no board names the project, not a CSV export', async ({ page }) => {
    await expect(strip(page).locator('.pb-headline')).toHaveText('Set up from your TEAM');
    await expect(strip(page).locator('.pb-headline')).not.toContainText('CSV export');
  });

  test('a restored snapshot of a boardless Jira pull still names the project, not a CSV export', async ({ page }) => {
    const snapId = await page.evaluate(async () => { await saveSnapshot('boardless'); return state.currentSnapshotId as string; });
    expect(snapId).toBeTruthy();
    await page.evaluate(async (id) => { await loadSnapshot(id); }, snapId);
    expect(await page.evaluate(() => state.liveActive)).toBe(false);
    await expect(strip(page).locator('.pb-headline')).toHaveText('Set up from your TEAM');
    await expect(strip(page).locator('.pb-headline')).not.toContainText('CSV export');
  });
});
