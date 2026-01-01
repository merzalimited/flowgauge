import { test, expect } from '@playwright/test';
import path from 'path';
import { loadDashboard } from './_helpers';

// The item-detail "Time in status" list is ordered by workflow STAGE (To Do → … → Done)
// via state.stageIndexOf, instead of by descending dwell (which reads random). The transition
// fixture's TEAM-8 passes To Do (1d) → In Progress (2d) → In Review (5d) → Done, so dwell
// order and stage order DISAGREE: by dwell the list leads with In Review (5d) and To Do (1d)
// lands last; by stage order it leads with To Do. We assert the rendered list leads with the
// To-Do status even though it has the LEAST dwell.
//
// Mutation that reddens it: revert the sort in openItemDetail to `(a,b)=>b.days-a.days` →
// the list leads with In Review (most dwell) and To Do drops to the end → fails.
const TRANSITIONS = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

test.describe('Item-detail Time-in-status is ordered by workflow stage, not dwell', () => {
  test('TEAM-8 lists To Do first (stage order) despite it having the least dwell', async ({ page }) => {
    await loadDashboard(page, TRANSITIONS);

    // Open TEAM-8's detail panel through the real opener.
    const pre = await page.evaluate(() => {
      const row = state.rows.find((r: any) => r.key === 'TEAM-8');
      if (!row) return { found: false } as any;
      openItemDetail(row, null, { context: 'leadtime', leadTimeDays: row.leadTime });
      const tis = row.timeInStatus || {};
      const days = (k: string) => (tis[k] || 0) / 86400000;
      return {
        found: true,
        todo: days('To Do'),
        inProgress: days('In Progress'),
        inReview: days('In Review'),
      };
    });

    expect(pre.found, 'TEAM-8 present in the loaded rows').toBe(true);
    // Precondition that makes the test honest: dwell order ≠ stage order. To Do has the
    // LEAST dwell, In Review the MOST — so a dwell sort would put To Do LAST, a stage sort FIRST.
    expect(pre.inReview).toBeGreaterThan(pre.inProgress);
    expect(pre.inProgress).toBeGreaterThan(pre.todo);

    const panel = page.locator('#detailPanel.open');
    await expect(panel).toBeVisible();

    // Read the rendered Time-in-status rows in DOM order: each row's category sits in
    // .detail-tis-cat, and the status name is its previousElementSibling.
    const seq = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#detailPanel .detail-tis-row')];
      return rows.map((r) => {
        const catEl = r.querySelector('.detail-tis-cat');
        return {
          name: (catEl?.previousElementSibling?.textContent || '').trim(),
          cat: (catEl?.textContent || '').trim(),
        };
      });
    });

    const names = seq.map((s) => s.name);
    expect(names.length, 'TEAM-8 should have ≥3 time-in-status rows').toBeGreaterThanOrEqual(3);

    // Stage order leads with the To-Do status (lowest dwell); the first category is 'todo'.
    expect(seq[0].name).toBe('To Do');
    expect(seq[0].cat).toBe('todo');
    // And it precedes BOTH active statuses despite their larger dwell.
    expect(names.indexOf('To Do')).toBeLessThan(names.indexOf('In Progress'));
    expect(names.indexOf('To Do')).toBeLessThan(names.indexOf('In Review'));
    // The decisive ordering check: In Progress precedes In Review — the order the CHANGELOG
    // gives (items pass through In Progress first), NOT what the coarse "In Progress" bucket
    // or a dwell sort would yield (In Review has MORE dwell, so dwell order reverses them).
    expect(names.indexOf('In Progress')).toBeLessThan(names.indexOf('In Review'));
  });
});
