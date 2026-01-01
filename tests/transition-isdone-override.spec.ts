import { test, expect } from '@playwright/test';
import path from 'path';
import { INDEX_HTML } from './_helpers';

// Guards that the transition flow engine's done-detection (isDone, in normalizeRows)
// is OVERRIDE-AWARE. It must not OR in a raw `(r.statusCategory||'').toLowerCase()
// === 'done'` clause that reads Jira's raw Status Category column directly, bypassing
// the override map. When a user re-categorises a board-misconfigured "Done" status
// (e.g. a review state Jira files under Done) Done→Wait, isWIP / CFD / the banner all
// honour the override (they go through effectiveStatusCategory) and the flow engine
// must too — otherwise it still marks the item flow.resolved=true and computes a Cycle
// Time, a direct contradiction with isWIP=true.
//
// Fixture OVR-1: current status "Ready For Test", raw Status Category="Done", blank
// Resolution + blank Resolved (board-done only by category). Pre-override it infers
// 'done' (categorizeStatusForFallback maps the raw "Done" column) → resolved. After
// overriding "Ready For Test"→wait through the REAL panel handler, the engine must
// agree with isWIP: flow.resolved=false, isWIP=true.
//
// Mutation-proof: re-add the raw `|| (r.statusCategory||'').toLowerCase()==='done'`
// clause → after the override flow.resolved stays true (the raw column still says
// Done) and the assertion fails.
const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_done_override.csv');


test.describe('Transition isDone is override-aware (no raw Status-Category fallback)', () => {
  test('overriding a board-"Done" review status to Wait un-resolves it in the flow engine', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // Clear any persisted overrides so detection starts from the raw column.
    await page.evaluate(() => {
      try {
        Object.keys(localStorage).filter(k => k.startsWith('flowDash.statusCategoryOverrides'))
          .forEach(k => localStorage.removeItem(k));
      } catch (_) { /* ignore */ }
    });
    await page.locator('#fileInput').setInputFiles(FIXTURE);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Pre-override: the board files "Ready For Test" under Done, so OVR-1 is treated
    // as resolved by the engine and NOT WIP — engine and isWIP agree (both "done").
    const before = await page.evaluate(() => {
      const r = state.rows.find((x: any) => x.key === 'OVR-1')!;
      return { cat: state.statusCategoriesById['Ready For Test'], resolved: r.flow!.resolved, wip: isWIP(r), inputFormat: state.inputFormat };
    });
    expect(before.inputFormat).toBe('transitions');
    expect(before.cat).toBe('done');         // inferred from the raw "Done" column
    expect(before.resolved).toBe(true);
    expect(before.wip).toBe(false);

    // Flip "Ready For Test" → wait through the real override handler (set .value +
    // dispatch 'change'), which re-normalises for transition imports.
    await page.evaluate(() => {
      (window as any).openStageEditorModal();
    });
    const sel = page.locator('#overrideGrid .stage-cat[data-stage="stage_Ready For Test"]');
    await expect(sel).toHaveCount(1);
    await page.evaluate(() => {
      const el = document.querySelector('#overrideGrid .stage-cat[data-stage="stage_Ready For Test"]') as HTMLSelectElement | null;
      if (!el) throw new Error('Ready For Test stage category select not found');
      el.value = 'wait';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Post-override: the engine must agree with isWIP — the item is in-flight WIP,
    // NOT resolved. (With the raw-column fallback still present, flow.resolved would
    // stay true because the raw column still reads "Done" — the bug this guards.)
    const after = await page.evaluate(() => {
      const r = state.rows.find((x: any) => x.key === 'OVR-1')!;
      return { cat: state.statusCategoriesById['Ready For Test'], resolved: r.flow!.resolved, wip: isWIP(r) };
    });
    expect(after.cat).toBe('wait');
    expect(after.resolved).toBe(false);   // engine does not read the raw column
    expect(after.wip).toBe(true);         // ...and agrees with isWIP
  });

  // The OTHER half of isDone's done-test: the resolution-FIRST short-circuit.
  // `isDone = !!(r.resolution && trim()) || catOf(r.status)==='done'`. A genuinely
  // resolved item (real Resolution=Done + a Resolved date) is done via the FIRST
  // term, independent of its current-status category. So re-categorising its current
  // status AWAY from Done must NOT un-resolve it in the flow engine — a resolution-
  // backed completion is permanent, the category override only governs items that
  // were "done" purely by category (the OVR-1 case above).
  //
  // Fixture OVR-CLEAN: Resolution=Done, Resolved=1/5/2025, current status "Done".
  // We set the delivery rule to "Resolution = Done" so the resolution (not the
  // category) drives completion — then override "Done"→wait and assert the engine
  // still reports flow.resolved=true (resolution-first term) AND isWIP stays false
  // (it's a real completion, not in-flight), even though the category is now 'wait'.
  //
  // Mutation-proof: drop the resolution-first term so isDone relies ONLY on the
  // category (`isDone = catOf(r.status)==='done'`). After the override catOf("Done")
  // is 'wait', so isDone→false, end→null, flow.resolved flips to false → fails.
  test('a resolution-backed completion stays flow.resolved after its status is overridden to Wait', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // Clear any persisted overrides so detection starts from the raw column.
    await page.evaluate(() => {
      try {
        Object.keys(localStorage).filter(k => k.startsWith('flowDash.statusCategoryOverrides'))
          .forEach(k => localStorage.removeItem(k));
      } catch (_) { /* ignore */ }
    });
    await page.locator('#fileInput').setInputFiles(FIXTURE);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Make the resolution the driver of "delivered" (not the category), through the
    // real #completionRule select, so isWIP=false is governed by the resolution and
    // survives a category override — isolating the engine's resolution-first term as
    // the only thing that could flip flow.resolved.
    await page.evaluate(() => {
      const el = document.getElementById('completionRule') as HTMLSelectElement | null;
      if (!el) throw new Error('completionRule select not found');
      el.value = 'resolutionDone';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Pre-override: OVR-CLEAN is a real resolution-Done completion, current status
    // "Done" (category 'done'). Engine: resolved; isWIP: false.
    const before = await page.evaluate(() => {
      const r = state.rows.find((x: any) => x.key === 'OVR-CLEAN')!;
      return {
        inputFormat: state.inputFormat,
        cat: state.statusCategoriesById['Done'],
        resolution: r.resolution,
        resolved: r.flow!.resolved,
        wip: isWIP(r),
      };
    });
    expect(before.inputFormat).toBe('transitions');
    expect(before.cat).toBe('done');                 // current status maps to Done
    expect(String(before.resolution).toLowerCase()).toBe('done');  // a real resolution
    expect(before.resolved).toBe(true);
    expect(before.wip).toBe(false);

    // Flip "Done" (OVR-CLEAN's current status) → wait through the real override
    // handler — the same path the OVR-1 test drives — which re-normalises the import.
    await page.evaluate(() => {
      (window as any).openStageEditorModal();
    });
    const sel = page.locator('#overrideGrid .stage-cat[data-stage="stage_Done"]');
    await expect(sel).toHaveCount(1);
    await page.evaluate(() => {
      const el = document.querySelector('#overrideGrid .stage-cat[data-stage="stage_Done"]') as HTMLSelectElement | null;
      if (!el) throw new Error('Done stage category select not found');
      el.value = 'wait';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Post-override: the category is now 'wait', but the resolution-first term in
    // isDone keeps the engine's verdict resolved=true — a real completion can't be
    // un-resolved by a category override. isWIP stays false because the resolution
    // (Resolution = Done) still satisfies the delivery rule independently. With the
    // mutation (category-only isDone) flow.resolved would flip to false here.
    const after = await page.evaluate(() => {
      const r = state.rows.find((x: any) => x.key === 'OVR-CLEAN')!;
      return {
        cat: state.statusCategoriesById['Done'],
        resolved: r.flow!.resolved,
        wip: isWIP(r),
      };
    });
    expect(after.cat).toBe('wait');         // the override DID take effect
    expect(after.resolved).toBe(true);      // ...yet the resolution-backed completion is permanent
    expect(after.wip).toBe(false);          // ...and it's not in-flight WIP
  });
});
