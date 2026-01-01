import { test, expect } from '@playwright/test';
import path from 'path';
import { figure, INDEX_HTML } from './_helpers';

// The Cycle Time card's excluded-items footnote (renderCycleTimeCard,
// 19-cycle-time-card.js) hardcoded the SNAPSHOT-only mechanism ("no work-start signal
// in their TiS data") regardless of state.inputFormat. On a status-transition import,
// Cycle Time is derived from the transition timeline (row.flow), never [CHART] Time in
// Status — an item is excluded there because it never left the To Do category, not
// because a field is missing. The sibling subtitle (line ~70) and the unavailable-state
// explainer (renderCycleUnavailableHtml) already branch on inputFormat for exactly this
// reason; this closes the same gap in the rendered-state footnote.
//
// Mutation-proof both ways: reverting the ternary to the snapshot literal makes test A's
// `not.toContain('TiS data')` fail; a broken/inverted ternary that ALWAYS emits the
// transition copy makes test B's `not.toContain('no recorded move')` fail. Together the
// two pin both branches so neither direction of mutation survives.
const SNAPSHOT_PARTIAL_CYCLE = path.resolve(__dirname, '..', 'fixtures', 'jira_partial_cycle.csv');

const H = 'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,Status Transition.authorEmail,Status Transition.date,Status Transition.from,Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';

// Month-first dates; every transition/resolved day is > 12 so date-format detection
// locks M/d unambiguously (same precaution as reopened-rate.spec.ts).
const dt = (day: number) => `1/${day}/2025 9:00:00`;
const CREATED = dt(1);

type Tr = [from: string, to: string, day: number];

function issueRows(key: string, trs: Tr[], opts: { status: string; resolution: string; resolved: string }): string[] {
  const ids = trs.map((_, i) => `${key}-t${i + 1}`);
  const idList = `"${ids.join(',')}"`;
  return trs.map(([from, to, day], i) =>
    [key, opts.status, opts.resolution, idList, 'Alex', '', dt(day), from, ids[i], to, '', opts.status, opts.resolved, CREATED].join(','),
  );
}

const DONE = { status: 'Done', resolution: 'Done', resolved: '' };

// 3 normal items that DO leave To Do (computable) + 1 item whose recorded transition
// history stays entirely within To Do-category statuses (Backlog -> To Do) even though
// its current Status/Resolved say Done — the "resolved via bulk edit without a logged
// work-start transition" data-completeness gap the copy fix describes. 3 computable of
// 4 completed = 75% availability (clears the 30% gate AND the 60% low-coverage caveat,
// so the rendered footnote carries ONLY the excluded-items line, nothing else to confuse
// the assertion).
const rows = [
  ...issueRows('NORM-1', [['To Do', 'In Progress', 15], ['In Progress', 'Done', 20]], { ...DONE, resolved: dt(20) }),
  ...issueRows('NORM-2', [['To Do', 'In Progress', 16], ['In Progress', 'Done', 22]], { ...DONE, resolved: dt(22) }),
  ...issueRows('NORM-3', [['To Do', 'In Progress', 17], ['In Progress', 'Done', 24]], { ...DONE, resolved: dt(24) }),
  ...issueRows('BROKEN-1', [['Backlog', 'To Do', 18]], { ...DONE, resolved: dt(26) }),
];
const TRANSITIONS_CSV = [H, ...rows].join('\n');

test.describe('Cycle Time excluded-items footnote branches on input format', () => {
  test('A. transitions import: footnote cites "no recorded move out of the To Do category", never TiS data', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    await page.locator('#fileInput').setInputFiles({ name: 'broken-commitment.csv', mimeType: 'text/csv', buffer: Buffer.from(TRANSITIONS_CSV) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => state.inputFormat)).toBe('transitions');
    // Card must be in the RENDERED (not "unavailable") state, else the footnote
    // assertion would be vacuous.
    await expect(page.locator('#cycleScatter')).toBeAttached({ timeout: 10_000 });

    const footnote = page.locator('#cycleFootnote');
    // Precondition: the exclusion genuinely fired (excludedCount > 0), so what
    // follows exercises the real branch, not an empty/absent footnote.
    await expect(footnote).toContainText('items excluded');
    await expect(footnote).toContainText(figure('1 of 4 items excluded'));
    await expect(footnote).toContainText('no recorded move out of the To Do category');
    await expect(footnote).not.toContainText('TiS data');
  });

  test('B. snapshot import (control): footnote keeps the original TiS-field copy', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    await page.locator('#fileInput').setInputFiles(SNAPSHOT_PARTIAL_CYCLE);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => state.inputFormat)).toBe('snapshot');
    await expect(page.locator('#cycleScatter')).toBeAttached({ timeout: 10_000 });

    const footnote = page.locator('#cycleFootnote');
    await expect(footnote).toContainText('items excluded');
    await expect(footnote).toContainText('no work-start signal in their TiS data');
    await expect(footnote).not.toContainText('no recorded move out of the To Do category');
  });
});
