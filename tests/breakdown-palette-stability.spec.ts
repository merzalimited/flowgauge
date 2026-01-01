import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// collateBreakdownGroups must not colour each group by its LOCAL count-rank
// within whatever cohort the caller passed in. Callers pass DIFFERENT cohorts (strip legend
// = state.filtered; Lead scatter = completed-in-window; Cycle scatter = cycle-computable; MC
// picker = completed), so the SAME group (e.g. "Story") could draw a different colour on
// different charts, breaking the stable group-to-palette-slot invariant.
// Fixed by ranking the whole PAGE cohort (state.filtered) once (buildBreakdownColorMap) and
// giving every group key a fixed palette slot, so any subset cohort's local rank no longer
// decides its colour. This spec pins the invariant directly on getBreakdownGroups (avoids
// brittle DOM-swatch selectors), constructed so the page cohort and a subset cohort rank
// the SAME two groups in OPPOSITE order — the exact condition the bug needed to fire.

test.beforeEach(async ({ page }) => {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
});

test('a group key keeps the SAME colour on the page cohort and a differently-ranked subset cohort', async ({ page }) => {
  const r = await page.evaluate(() => {
    // 60 Story (40 WIP + 20 completed) and 50 Bug (20 WIP + 30 completed).
    //   Page cohort (all 110 rows):        Story 60 > Bug 50  -> Story ranks FIRST.
    //   Completed-only cohort (50 rows):   Bug 30 > Story 20  -> Bug ranks FIRST.
    const wip = (type: string, n: number) => Array.from({ length: n }, () => ({
      type, statusCategory: 'In Progress', status: 'In Progress', resolution: '', resolved: null,
    }) as Partial<NormalizedIssue> as NormalizedIssue);
    const done = (type: string, n: number) => Array.from({ length: n }, () => ({
      type, statusCategory: 'Done', status: 'Done', resolution: 'Done', resolved: new Date(2024, 0, 1),
    }) as Partial<NormalizedIssue> as NormalizedIssue);
    const rows = [
      ...wip('Story', 40), ...done('Story', 20),
      ...wip('Bug', 20), ...done('Bug', 30),
    ];

    state.breakdownBy = 'type';
    state.filtered = rows;

    const pageGroups = getBreakdownGroups(state.filtered);
    const pageStory = pageGroups.find((g: any) => g.key === 'Story');
    const pageBug = pageGroups.find((g: any) => g.key === 'Bug');

    const completed = state.filtered.filter(isCompleted);
    const completedGroups = getBreakdownGroups(completed);
    const compStory = completedGroups.find((g: any) => g.key === 'Story');
    const compBug = completedGroups.find((g: any) => g.key === 'Bug');

    return {
      pageStoryColor: pageStory!.color,
      compStoryColor: compStory!.color,
      // Non-vacuity guard: the two cohorts genuinely rank Story/Bug differently. Story
      // must be index 0 on the page cohort (60 > 50) and Bug must be index 0 on the
      // completed cohort (30 > 20) — otherwise this test proves nothing.
      pageOrder: pageGroups.map((g: any) => g.key),
      completedOrder: completedGroups.map((g: any) => g.key),
      completedCount: completed.length,
    };
  });

  // Ground truth for the cohort split, independent of getBreakdownGroups' own colour logic.
  expect(r.completedCount).toBe(50);        // 20 Story + 30 Bug
  expect(r.pageOrder[0]).toBe('Story');     // page cohort: Story (60) ranks above Bug (50)
  expect(r.completedOrder[0]).toBe('Bug');  // completed cohort: Bug (30) ranks above Story (20)

  // THE invariant: Story keeps the SAME colour whether it's read off the page-cohort
  // groups or the completed-only (differently-ranked) groups.
  expect(r.pageStoryColor).toBe(r.compStoryColor);
});
