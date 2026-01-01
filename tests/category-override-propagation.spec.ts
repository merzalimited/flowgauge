import { test, expect } from '@playwright/test';
import path from 'path';
import { INDEX_HTML } from './_helpers';

// Guards that a Workflow-Status-Categories OVERRIDE propagates to the category-string
// consumers (isWIP, the CFD departure pool, the completion gate, the banner) — not
// just the flow engine. Before this, those read the raw Jira "Status Category" CSV
// column, so re-categorising a board-misconfigured status (e.g. "ready 4 testing"
// filed under Done) Done→Wait fixed Cycle/Active/Flow-Efficiency but left it counted
// as completed: still excluded from WIP and still a CFD departure. The seam is
// effectiveStatusCategory(row): for transition imports it reads the inferred-or-
// overridden category (keyed by status NAME), which EQUALS the raw-column mapping
// until the user overrides — so no behaviour change pre-override; snapshot imports
// fall back to the raw column (no current-status→id linkage).
// Transition fixture for the isCompleted-under-default-rule guard below. OVR-1's
// CURRENT status is "Ready For Test" with raw Status Category=Done and a BLANK
// Resolved (board-done only by category); OVR-CLEAN is a genuinely-Done control.
const DONE_OVERRIDE_FIXTURE = path.resolve(
  __dirname, '..', 'fixtures', 'jira_transitions_done_override.csv');


// In-test day constant — never derive offsets from wall-clock.
const DAY = 86400000;

test.describe('Status-category override propagation (fix A)', () => {
  test('isWIP honours a transition override; snapshot still maps the raw column', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.completionRule = 'resolutionDone'; // isCompleted keys on resolution, not category
      const row = { status: 'ready 4 testing', statusCategory: 'Done', resolution: '', resolved: null } as Partial<NormalizedIssue> as NormalizedIssue;

      // Transition import: the board files it under Done...
      state.inputFormat = 'transitions';
      state.statusCategoriesById = { 'ready 4 testing': 'done' };
      const asDone = { eff: effectiveStatusCategory(row), wip: isWIP(row) };
      // ...the user overrides it to Wait → it must now count as in-flight WIP.
      state.statusCategoriesById = { 'ready 4 testing': 'wait' };
      const asWait = { eff: effectiveStatusCategory(row), wip: isWIP(row) };

      // Snapshot import: no current-status→id linkage, so the raw column rules
      // even when a NON-EMPTY override map (keyed by status NAME) would flip it.
      // The map below conflicts head-on with the raw column — Done→active,
      // In Progress→todo — so if the inputFormat guard leaked into snapshot mode
      // (apply overrides here too) BOTH rows would flip. Pinning that the raw
      // column still rules is what guards the `inputFormat === 'transitions'` gate.
      state.inputFormat = 'snapshot';
      state.statusCategoriesById = { 'Done': 'active', 'In Progress': 'todo' };
      const inProgRow = { status: 'In Progress', statusCategory: 'In Progress', resolution: '', resolved: null } as Partial<NormalizedIssue> as NormalizedIssue;
      const doneRow   = { status: 'Done',        statusCategory: 'Done',        resolution: '', resolved: null } as Partial<NormalizedIssue> as NormalizedIssue;
      const snapInProg = { eff: effectiveStatusCategory(inProgRow), wip: isWIP(inProgRow) };
      const snapDone   = { eff: effectiveStatusCategory(doneRow),   wip: isWIP(doneRow) };
      return { asDone, asWait, snapInProg, snapDone };
    });

    expect(r.asDone.eff).toBe('done');
    expect(r.asDone.wip).toBe(false);   // board-done → not WIP
    expect(r.asWait.eff).toBe('wait');
    expect(r.asWait.wip).toBe(true);    // override Done→Wait now reaches isWIP
    // Snapshot behaviour unchanged: the conflicting override map is IGNORED, the
    // raw "Status Category" column maps directly (In Progress → active = WIP,
    // Done → done = not WIP). If the override leaked in, eff/wip would flip.
    expect(r.snapInProg.eff).toBe('active');  // raw column, NOT the 'todo' override
    expect(r.snapInProg.wip).toBe(true);
    expect(r.snapDone.eff).toBe('done');      // raw column, NOT the 'active' override
    expect(r.snapDone.wip).toBe(false);
  });

  test('CFD departure pool honours a transition override (overridden status stays in WIP)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.dateRange = { from: null, to: null };
      state.inputFormat = 'transitions';
      // SCC-only item the board files under Done, blank Resolved.
      const mk = () => [{ created: new Date(2025, 0, 1), resolved: null, statusCategoryChanged: new Date(2025, 0, 5), status: 'ready 4 testing', statusCategory: 'Done' }] as Partial<NormalizedIssue>[] as NormalizedIssue[];

      state.statusCategoriesById = { 'ready 4 testing': 'done' };
      const doneB = cfdDailyBuckets(mk())!;
      state.statusCategoriesById = { 'ready 4 testing': 'active' };
      const activeB = cfdDailyBuckets(mk())!;
      return {
        doneDeparted: doneB[doneB.length - 1].done,
        activeDeparted: activeB[activeB.length - 1].done,
      };
    });

    expect(r.doneDeparted).toBe(1);    // board-done → counted as a CFD completion
    expect(r.activeDeparted).toBe(0);  // override Done→Active → no longer departs (stays WIP)
  });

  // Under the DEFAULT completionRule ("statusCategory") isCompleted routes
  // through effectiveStatusCategory — the SAME format-branching seam as isWIP/CFD. So on
  // a TRANSITION import, re-categorising a board-misconfigured "done" status must SHRINK
  // the completed cohort (drop the item from getCompleted → Throughput/MC/Lead/Cycle).
  // The other tests in this file force completionRule='resolutionDone' (to isolate isWIP),
  // leaving the statusCategory branch of isCompleted reacting to a transition override
  // unguarded. This drives the REAL #overrideGrid select and observes getCompleted's
  // membership directly (no completionRule forcing, so we exercise the shipped default).
  test('isCompleted (default statusCategory rule) drops a transition-overridden board-"Done" item from getCompleted', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // Start from the raw column: clear any persisted overrides for this workflow sig.
    await page.evaluate(() => {
      try {
        Object.keys(localStorage).filter(k => k.startsWith('flowDash.statusCategoryOverrides'))
          .forEach(k => localStorage.removeItem(k));
      } catch (_) { /* ignore */ }
    });
    await page.locator('#fileInput').setInputFiles(DONE_OVERRIDE_FIXTURE);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Pre-override: default completion rule is the portable "statusCategory" (Done column).
    // OVR-1's current status "Ready For Test" maps to Done via the raw column, blank
    // Resolved but a populated Status Category Changed → getCompletionDate is non-null →
    // it counts as completed. OVR-CLEAN is genuinely Done. We read the cohort as a SET of
    // keys off state.rows (the whole dataset, date-independent) so the assertion observes
    // membership, not the override-branch's internals.
    const before = await page.evaluate(() => {
      const completed = getCompleted(state.rows).map((r: any) => r.key).sort();
      return {
        completionRule: state.completionRule,
        inputFormat: state.inputFormat,
        cat: state.statusCategoriesById['Ready For Test'],
        completed,
        hasOvr1: completed.includes('OVR-1'),
        hasClean: completed.includes('OVR-CLEAN'),
        count: completed.length,
      };
    });
    expect(before.completionRule).toBe('statusCategory'); // the shipped default
    expect(before.inputFormat).toBe('transitions');
    expect(before.cat).toBe('done');        // inferred from the raw "Done" column
    expect(before.hasOvr1).toBe(true);      // board-"Done" → counted as completed
    expect(before.hasClean).toBe(true);     // genuinely Done control

    // Flip "Ready For Test" → wait through the REAL override grid select (set .value +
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

    // Post-override: "Ready For Test" is now 'wait', so isCompleted (statusCategory rule)
    // returns false for OVR-1 → it must leave getCompleted. The genuinely-Done control
    // OVR-CLEAN must stay, and the cohort must shrink by EXACTLY one. If the transition
    // branch of effectiveStatusCategory were reverted (override ignored) OR a raw "done"
    // Status-Category fallback were re-added to isCompleted, OVR-1 would stay in.
    const after = await page.evaluate(() => {
      const completed = getCompleted(state.rows).map((r: any) => r.key).sort();
      return {
        cat: state.statusCategoriesById['Ready For Test'],
        completed,
        hasOvr1: completed.includes('OVR-1'),
        hasClean: completed.includes('OVR-CLEAN'),
        count: completed.length,
      };
    });
    expect(after.cat).toBe('wait');              // override took effect
    expect(after.hasOvr1).toBe(false);           // THE FIX: dropped from the completed cohort
    expect(after.hasClean).toBe(true);           // genuinely-Done control untouched
    expect(after.count).toBe(before.count - 1);  // cohort shrank by exactly one (OVR-1)
  });

  // The ORDER of guards inside isWIP. The body is, in order:
  //   if (isCompleted(row)) return false;        // <-- completion wins FIRST
  //   if (isAbandoned(row) || isDiscarded(row)) return false;
  //   const cat = effectiveStatusCategory(row);  // active|wait → WIP
  // A row can be BOTH completed AND carry an effective active/wait category — e.g. a
  // board files "ready 4 testing" under a transition override of active, yet the item
  // is genuinely resolved (resolution=Done). "Completed" must win: a finished item is
  // NOT in-flight WIP regardless of what its current-status category resolves to. The
  // other tests in this file leave Resolved/resolution blank, so the active branch is
  // only ever reached on NON-completed rows — the completed-AND-active intersection
  // (the only thing the guard ORDER protects) is unguarded. If the isCompleted check
  // moved BELOW the category resolution, the active category would win and a completed
  // item would be miscounted as WIP. We force completionRule='resolutionDone' so
  // isCompleted keys on resolution (independent of the category seam the mutation
  // targets) — the assertion observes WIP membership, not the guard internals.
  test('isWIP: a COMPLETED item with an overridden active/wait category is NOT WIP (completion guard wins)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.completionRule = 'resolutionDone';   // isCompleted keys on resolution, not category
      state.inputFormat = 'transitions';
      // Resolved item whose CURRENT status the board files via an active/wait override.
      // status avoids the abandon/discard/cancel patterns so isAbandoned/isDiscarded
      // stay false and the completion guard is the ONLY thing keeping it out of WIP.
      const row = { status: 'ready 4 testing', statusCategory: 'Done', resolution: 'Done', resolved: new Date(2025, 0, 10) } as Partial<NormalizedIssue> as NormalizedIssue;

      state.statusCategoriesById = { 'ready 4 testing': 'active' };
      const activeOverride = { eff: effectiveStatusCategory(row), completed: isCompleted(row), wip: isWIP(row) };
      state.statusCategoriesById = { 'ready 4 testing': 'wait' };
      const waitOverride = { eff: effectiveStatusCategory(row), completed: isCompleted(row), wip: isWIP(row) };
      return { activeOverride, waitOverride };
    });

    // Both: the category override genuinely resolves to in-flight (active/wait) AND the
    // item is completed — yet isWIP must be false because completion is checked first.
    expect(r.activeOverride.eff).toBe('active');
    expect(r.activeOverride.completed).toBe(true);
    expect(r.activeOverride.wip).toBe(false);   // completion wins over the active category
    expect(r.waitOverride.eff).toBe('wait');
    expect(r.waitOverride.completed).toBe(true);
    expect(r.waitOverride.wip).toBe(false);     // completion wins over the wait category
  });

  // The CFD departure pool accepts BOTH done AND abandoned effective categories
  // as a departure from the in-flight band:
  //   const ec = effectiveStatusCategory(r);
  //   if (r.statusCategoryChanged && (ec === 'done' || ec === 'abandoned')) return +r.statusCategoryChanged;
  // The existing CFD test only exercises the 'done' arm (and its 'active' negative). An
  // SCC-only completion whose effective category is 'abandoned' (e.g. a status overridden
  // to abandoned) leaves the in-flight pool too — abandonment is a flow leak OUT of WIP,
  // not a stuck item. We assert the LAST bucket's cumulative withdrawn === 1 (the row
  // departed, as a CANCELLATION not a completion) for an abandoned
  // override, and === 0 for a neutral active control (proving the departure is driven by
  // the abandoned category, not by the row merely existing). The assertion reads the
  // bucketed departure count — independent of the effectiveStatusCategory branch the
  // mutation edits.
  test('CFD departure pool: an overridden ABANDONED category still departs the in-flight band', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate((dayMs: number) => {
      state.dateRange = { from: null, to: null };
      state.inputFormat = 'transitions';
      // SCC-only item: blank Resolved, but a Status Category Changed timestamp 4 days
      // after Created marks when it left the in-flight pool. statusCategoryChanged is
      // strictly after created so the departure lands in a later bucket than the arrival.
      const created = new Date(2025, 0, 1);
      const mk = () => [{ created, resolved: null, statusCategoryChanged: new Date(+created + 4 * dayMs), status: 'ready 4 testing', statusCategory: 'In Progress' }] as Partial<NormalizedIssue>[] as NormalizedIssue[];

      state.statusCategoriesById = { 'ready 4 testing': 'abandoned' };
      const abandonedB = cfdDailyBuckets(mk())!;
      state.statusCategoriesById = { 'ready 4 testing': 'active' };
      const activeB = cfdDailyBuckets(mk())!;
      return {
        abandonedDeparted: abandonedB[abandonedB.length - 1].withdrawn,
        activeDeparted: activeB[activeB.length - 1].withdrawn,
      };
    }, DAY);

    expect(r.abandonedDeparted).toBe(1);  // override → abandoned → counted as a CFD withdrawal
    expect(r.activeDeparted).toBe(0);     // active control → still in-flight, no departure
  });

  // Value-pin: the CONVERSE of the transition path — a SNAPSHOT import
  // must IGNORE a present status-category override and map the raw "Status Category"
  // column instead. effectiveStatusCategory only consults state.statusCategoriesById
  // behind the `if (state.inputFormat === 'transitions')` guard; in snapshot mode it
  // falls straight through to mapJiraStatusCategory(row.statusCategory). This pins that
  // guard in ISOLATION (the other snapshot assertion in this file is bundled into the
  // big isWIP case and also exercises isWIP; here we observe effectiveStatusCategory
  // directly so the value-pin can't be masked by an isWIP-path change).
  //
  // The expected value "done" is derived from the RAW COLUMN only — Jira's "Done"
  // Status-Category maps to the internal 'done' (see mapJiraStatusCategory) — and is
  // computed independently of the override map, which is deliberately set to the
  // CONFLICTING 'active'. If the inputFormat guard were removed (snapshot consults the
  // map), the override would win and effectiveStatusCategory would return 'active'.
  test('snapshot import IGNORES a present override: raw "Status Category" column wins (inputFormat guard)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.inputFormat = 'snapshot';
      // Override map keyed by status NAME that conflicts head-on with the raw column:
      // it would flip "Done" → 'active' IF snapshot mode consulted it. It must not.
      state.statusCategoriesById = { 'Done': 'active' };
      const row = { status: 'Done', statusCategory: 'Done' } as Partial<NormalizedIssue> as NormalizedIssue;
      return { eff: effectiveStatusCategory(row) };
    });

    // Raw column rules in snapshot mode: Jira "Done" → 'done', NOT the 'active' override.
    expect(r.eff).toBe('done');
  });
});
