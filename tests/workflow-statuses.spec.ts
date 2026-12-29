import { test, expect } from '@playwright/test';
import path from 'path';
import { INDEX_HTML, loadDashboard, figure, expandAdvisory } from './_helpers';

test.describe('Backlog inference from status category changes', () => {
  // [5] Backlog auto-inference (the "To Do (inferred)" name assigned to the dominant
  // time-in-status id) must gate on the ONE completion rule — getCompletionDate =
  // resolved || statusCategoryChanged — NOT raw r.resolved. Many real boards leave
  // Resolved blank and record completion only via Status Category Changed; the old
  // raw-resolved gate counted ZERO such completions, so the dominant backlog status
  // stayed "(unknown)" / defaulted to 'active' and its To-Do time in status was never
  // subtracted from Cycle Time.
  //
  // fixtures/jira_scc_only_tis.csv: 5 Done-category items with BLANK Resolved but a
  // Status Category Changed completion date, each carrying [CHART] Time in Status with a
  // custom backlog id (10050, the largest aggregate dwell, in 100% of completions). With
  // the fix the inference fires; reverting to the raw-r.resolved gate makes completedWithTis
  // = 0 and the name is never assigned → this test goes red.
  const SCC_FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_scc_only_tis.csv');

  test('backlog inference fires on SCC-only completions (no Resolved), via getCompletionDate', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    await page.locator('#fileInput').setInputFiles(SCC_FIXTURE);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const r = await page.evaluate(() => ({
      inferredName: state.statusIdNames['10050'],
      // sanity: every fixture row completed via SCC, with Resolved blank
      anyResolved: state.rows.some((x: any) => x.resolved),
      completed: state.rows.length,
    }));

    expect(r.completed).toBe(5);
    expect(r.anyResolved).toBe(false);             // completion is SCC-only — the case the bug dropped
    expect(r.inferredName).toBe('To Do (inferred)'); // inference fired off getCompletionDate, not r.resolved
  });
});

test.describe('Category overrides reach every reader', () => {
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
  // These cases drive the override grid; the isWIP, CFD-pool and snapshot cases are in
  // scripts/lib/workflow-stages.test.mjs.
  // Transition fixture for the isCompleted-under-default-rule guard below. OVR-1's
  // CURRENT status is "Ready For Test" with raw Status Category=Done and a BLANK
  // Resolved (board-done only by category); OVR-CLEAN is a genuinely-Done control.
  const DONE_OVERRIDE_FIXTURE = path.resolve(
    __dirname, '..', 'fixtures', 'jira_transitions_done_override.csv');

  test.describe('Status-category override propagation (fix A)', () => {
    // Under the DEFAULT completionRule ("statusCategory") isCompleted routes
    // through effectiveStatusCategory — the SAME format-branching seam as isWIP/CFD. So on
    // a TRANSITION import, re-categorising a board-misconfigured "done" status must SHRINK
    // the completed cohort (drop the item from getCompleted → Throughput/MC/Lead/Cycle).
    // The isWIP cases in scripts/lib/workflow-stages.test.mjs force completionRule='resolutionDone',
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
  });
});

test.describe('Statuses named after prototype keys', () => {
  // Sibling of the 'toString' status cases in scripts/lib/workflow-stages.test.mjs, on the OTHER name-keyed map:
  // state.statusCategoriesById, projected by deriveStatusCategoriesFromStages
  // (04-csv-parsing.js). Built as a plain `{}`, a status literally named '__proto__' read
  // back as Object.prototype, and effectiveStatusCategory — the shared status-category
  // resolver — returned that OBJECT to every consumer through its `if (ov) return ov`
  // branch, where each expects one of the product's category strings.
  //
  // What this pins is the RESOLVER's output, not the map's contents: with the map built
  // null-prototype the resolved category arrives via the mapJiraStatusCategory(row.statusCategory)
  // fallback rather than from the projected map, because the upstream inference map
  // (`const inferred = {}`, same file) drops a '__proto__' key on the same plain-object
  // defect, so the status never reaches a stage at all — a separate, tracked defect whose
  // fix would change stage count and Time-in-Status ordering.
  //
  // Mutation that reddens this: build that map as `{}` instead of Object.create(null) →
  // the resolver returns Object.prototype, an object, for the '__proto__' status.

  // Transition-format (no [CHART] Time in Status — name-keyed detection, per
  // docs/FIXTURES.md §1), so the category map is keyed by status NAME and '__proto__'
  // is genuinely one of those keys.
  const CSV = [
    'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,' +
      'Status Transition.authorEmail,Status Transition.date,Status Transition.from,' +
      'Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created',
    'PK-1,__proto__,,,,,,,,,,In Progress,,1/1/2025 9:00:00',
    'PK-2,Done,Done,4001,Priya Rao,,1/2/2025 9:00:00,__proto__,4001,Done,1/2/2025 9:00:00,Done,1/2/2025 9:00:00,1/1/2025 9:00:00',
  ].join('\n');

  // Independent oracle: the product's three category values. Object.prototype is not one.
  const CATEGORIES = ['todo', 'active', 'done'];

  test('a status named after a prototype key resolves to a real category', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(() => localStorage.clear());
    await page.locator('#fileInput').setInputFiles({
      name: 'proto_status.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(CSV),
    });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const out = await page.evaluate(() => {
      const resolved = effectiveStatusCategory({ status: '__proto__', statusCategory: 'In Progress' } as NormalizedIssue);
      return { format: state.inputFormat, resolvedType: typeof resolved, resolved: String(resolved) };
    });

    expect(out.format).toBe('transitions');

    // The shared resolver hands its consumers a category STRING, never Object.prototype.
    expect(out.resolvedType).toBe('string');
    expect(CATEGORIES).toContain(out.resolved);

    // A '__proto__' status is neither To Do nor Done by name, and its Status Category
    // column says In Progress: the category is 'active'.
    expect(out.resolved).toBe('active');
  });
});

test.describe('Time in status ordering', () => {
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
});

test.describe('Reordering stages by drag', () => {
  // ============================================================================
  // Stage-column DRAG-TO-REORDER (drag a column instead of clicking the arrow buttons).
  // These cases cover the wired editor — synthetic native DnD (dragstart→dragover→drop) flips
  // the order; a status-CARD payload dropped on a column is IGNORED, so the two drags sharing
  // the grid never cross-fire. The pure op defMoveStageToIndex is in
  // scripts/lib/workflow-stages.test.mjs.
  // The arrow buttons remain the keyboard/AT path (covered by workflow-stage-editor.spec)
  // — drag is purely additive (WCAG 2.1.1 / 2.5.7).
  // ============================================================================

  const TRANSITIONS = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

  // ── Wired editor (synthetic native DnD) ────────────────────────────────────
  test.describe('stage-column drag (wired)', () => {
    async function loadFresh(page: any) {
      await page.goto(INDEX_HTML);
      await expect(page.locator('#fileInput')).toBeAttached();
      await page.evaluate(() => {
        try {
          Object.keys(localStorage)
            .filter(k => k.startsWith('flowDash.statusCategoryOverrides') || k.startsWith('flowDash.workflowDefinition'))
            .forEach(k => localStorage.removeItem(k));
        } catch (_) { /* ignore */ }
      });
      await page.locator('#fileInput').setInputFiles(TRANSITIONS);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
      await page.evaluate(() => (window as any).openStageEditorModal());
      const toggle = page.locator('#overrideGrid #stageShowRetired');   // reveal In Review (0 tickets)
      if (await toggle.count()) await toggle.check();
    }

    test('dragging a column reorders it (dragover is acceptingly preventDefaulted)', async ({ page }) => {
      await loadFresh(page);
      const before = await page.evaluate(() => state.workflowDefinition.stages.map((s: any) => s.statuses[0]));
      expect(before).toEqual(['To Do', 'In Progress', 'In Review', 'Done']);

      // Drag the "In Review" column onto the LEFT half of "In Progress" → drop before it.
      const res = await page.evaluate(() => {
        const grid = document.getElementById('overrideGrid')!;
        const src = grid.querySelector('.stage-col[data-stage-id="stage_In Review"] .stage-drag-handle') as HTMLElement;
        const tgtCol = grid.querySelector('.stage-col[data-stage-id="stage_In Progress"]') as HTMLElement;
        const dt = new DataTransfer();
        const fire = (el: HTMLElement, type: string, clientX = 0) => {
          const ev = new DragEvent(type, { bubbles: true, cancelable: true, clientX });
          Object.defineProperty(ev, 'dataTransfer', { value: dt });
          el.dispatchEvent(ev);
          return ev;
        };
        fire(src, 'dragstart');
        const r = tgtCol.getBoundingClientRect();
        const over = fire(tgtCol, 'dragover', r.left + r.width * 0.25);   // left half → "before"
        fire(tgtCol, 'drop', r.left + r.width * 0.25);
        fire(src, 'dragend');
        return { overPrevented: over.defaultPrevented, hadType: dt.types.includes('application/x-stage-id') };
      });
      expect(res.hadType).toBe(true);          // dragstart populated the dedicated payload
      expect(res.overPrevented).toBe(true);    // the column accepted the drop

      const after = await page.evaluate(() => ({
        order: state.workflowDefinition.stages.map((s: any) => s.statuses[0]),
        persisted: localStorage.getItem(state.workflowDefStorageKey),
      }));
      expect(after.order).toEqual(['To Do', 'In Review', 'In Progress', 'Done']);   // moved
      expect(after.persisted).toContain('In Review');                               // committed
    });

    test('a status-card payload dropped on a column is ignored — no phantom reorder', async ({ page }) => {
      await loadFresh(page);
      const before = await page.evaluate(() => state.workflowDefinition.stages.map((s: any) => s.statuses[0]));

      const overPrevented = await page.evaluate(() => {
        const grid = document.getElementById('overrideGrid')!;
        const card = grid.querySelector('.status-card[data-status-key="To Do"]') as HTMLElement;
        const otherCol = grid.querySelector('.stage-col[data-stage-id="stage_Done"]') as HTMLElement;
        const dt = new DataTransfer();
        const fire = (el: HTMLElement, type: string) => {
          const ev = new DragEvent(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, 'dataTransfer', { value: dt });
          el.dispatchEvent(ev);
          return ev;
        };
        fire(card, 'dragstart');                       // sets text/plain (a card payload)
        const over = fire(otherCol, 'dragover');       // over the COLUMN, not its body
        fire(otherCol, 'drop');
        fire(card, 'dragend');
        return over.defaultPrevented;
      });
      // The column-level handler must NOT accept a card payload (only the body does), and
      // the stage order must be untouched — a card in column padding can't reorder columns.
      expect(overPrevented).toBe(false);
      const after = await page.evaluate(() => state.workflowDefinition.stages.map((s: any) => s.statuses[0]));
      expect(after).toEqual(before);
    });
  });
});

test.describe('Done state under category overrides', () => {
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
});

test.describe('Drill-in on an unknown status', () => {
  // ── the '(unknown)' blocker-cluster card's drill-in was always empty ──
  // 13-blocker-clusters.js groups flagged WIP rows with a falsy r.status under the
  // synthesized '(unknown)' label (byStatus grouping). The status-cluster drill-in
  // handler in 25-init.js filtered with `r.status === key`, but no real row's r.status
  // is literally the string '(unknown)' — so clicking that cluster card always opened
  // an empty panel, contradicting the non-zero count just clicked. Fix: match the
  // falsy-status condition itself (`!r.status`) when key === '(unknown)', and say so
  // honestly in the panel eyebrow ("Blocked in (unknown status)").
  //
  // This is an end-to-end interaction test (real CSV load -> real DOM click on the
  // cluster card -> observe the opened panel), following the 'Blocked tile drill-down' cases
  // in blocked-time.spec.ts, not a static render check — a render-only assertion would miss the
  // click-through-to-empty-panel bug entirely.
  const BLANK_STATUS_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_blank_status_flagged.csv');

  test('clicking the "(unknown)" status cluster opens a panel with the actual blank-status flagged item, not empty', async ({ page }) => {
    await loadDashboard(page, BLANK_STATUS_CSV);

    // The blocker-clusters card lives on the Risk tab, not the default overview.
    await page.locator('.tab-strip button[data-tab="risk"]').click();

    // Guard against a vacuous test: the fixture must yield exactly one flagged WIP row
    // with a falsy status (BSF-1) — an independent count from the fixture's own design,
    // not recomputed the way the code computes the cluster.
    const unknownStatusFlaggedCount = await page.evaluate(() => {
      return state.filtered.filter((r) => r.flagged && isWIP(r) && !r.status).length;
    });
    expect(unknownStatusFlaggedCount).toBe(1);

    const clusterRow = page.locator('.blocker-cluster-row[data-cluster-kind="status"][data-cluster-key="(unknown)"]');
    await expect(clusterRow).toHaveCount(1);
    // The card's own displayed count must match the row we clicked, so the panel
    // that opens is judged against what the user actually saw on the card.
    await expect(clusterRow.locator('.blocker-cluster-row-count')).toHaveText('1');

    const panel = page.locator('#detailPanel');
    await expect(panel).not.toHaveClass(/open/);

    await clusterRow.click();

    await expect(panel).toHaveClass(/open/);
    // MUTATION: revert to `filter = (r) => r.status === key` -> items = [] -> the panel
    // renders its empty message ("Nothing currently flagged...") instead of 1 row, and
    // the eyebrow stays the raw `Blocked in (unknown)` instead of the honest wording.
    await expect(panel.locator('.detail-panel-eyebrow')).toHaveText('Blocked in (unknown status)');
    await expect(panel.locator('.blocked-item')).toHaveCount(1);
    await expect(panel.locator('.detail-empty')).toHaveCount(0);
  });
});

test.describe('Suspicious category warning', () => {
  // Guards workflow-category integrity: on import we
  // WARN when a workflow status's current category plainly disagrees with its name, in
  // either direction — a Done-bucket status named like in-flight work (over-counts done,
  // hides WIP) or a To-Do-bucket status named like committed work (under-counts WIP).
  // Detection reads state.statusCategoriesById LIVE, so re-categorising a flagged status
  // in the override panel drops it from the notice on the next refresh() — the human
  // owning the semantics IS the dismissal. The nudge surfaces in its own #pageWorkflowBanner
  // slot (distinct from the data-shape #pageQualityBanner). It is a Tier-2 (bell-first)
  // advisory — it starts tucked in the notifications bell, so the banner-rendering tests
  // below expand it via showWorkflowNudge() first (the tiering itself is owned by
  // notifications-tray.spec.ts). Which statuses the detector flags is checked in
  // scripts/lib/uploaded-advisories.test.mjs.
  // No-TiS snapshot with three GENUINELY-suspicious statuses and three clean controls:
  //   Ready for QA (Done)        → done-but-inflight  ← flagged
  //   Done Dev (Done)            → done-but-inflight  ← flagged
  //   Ready for Release (To Do)  → todo-but-committed ← flagged
  //   In Progress (In Progress)  → active, name reads in-flight but cat≠done → NOT flagged
  //   Done (Done)                → done, name carries no in-flight token     → NOT flagged
  //   Backlog (To Do)            → todo, name carries no committed token     → NOT flagged
  const SUSPICIOUS_FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_suspicious_categories.csv');
  // Transition import where the current status "Ready For Test" is filed under Jira's Done
  // category (direction A) — exercises the format-agnostic detector on the transition path.
  const TRANSITION_FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_done_override.csv');

  // Wipe any persisted overrides for every workflow so detection starts from the raw
  // Jira "Status Category" column, then load the fixture.
  async function loadFresh(page: any) {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    await page.evaluate(() => {
      try {
        Object.keys(localStorage).filter(k => k.startsWith('flowDash.statusCategoryOverrides'))
          .forEach(k => localStorage.removeItem(k));
      } catch (_) { /* ignore */ }
    });
    await page.locator('#fileInput').setInputFiles(SUSPICIOUS_FIXTURE);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  }

  // workflow-config is a Tier-2 (bell-first) advisory: it starts in the notifications
  // bell, not inline. Expand it via the bell's "Show" so the inline banner renders.
  async function showWorkflowNudge(page: any) {
    await page.locator('#notifBell').click();
    await page.locator('.notif-restore[data-notif-id="workflow-config"]').click();
  }

  // Drive the REAL override-grid select for a status (snapshot keys data-id by NAME):
  // set .value + dispatch 'change', which persists the override and calls refresh().
  async function recategorise(page: any, statusName: string, category: string) {
    await page.evaluate(() => (window as any).openStageEditorModal());
    // Re-categorise via the stage editor: each status seeds its own stage (id
    // `stage_<statusKey>`), so changing that stage's category re-categorises the status.
    const sel = page.locator(`#overrideGrid .stage-cat[data-stage="stage_${statusName}"]`);
    await expect(sel).toHaveCount(1);
    await page.evaluate(({ name, cat }: { name: string; cat: string }) => {
      const el = document.querySelector(`#overrideGrid .stage-cat[data-stage="stage_${name}"]`) as HTMLSelectElement | null;
      if (!el) throw new Error(`stage category select not found for ${name}`);
      el.value = cat;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, { name: statusName, cat: category });
  }

  test.describe('Suspicious-category nudge (workflow-category integrity)', () => {
    // The banner renders into its own slot with the count and the flagged names, split by
    // direction. Pins that the nudge actually surfaces (not just the pure function). Tier-2:
    // it's bell-first, so expand it before asserting the inline content.
    test('renders the nudge banner with the count and flagged names', async ({ page }) => {
      await loadFresh(page);
      await expect(page.locator('#pageWorkflowBanner')).toBeEmpty(); // bell-first, not inline
      await showWorkflowNudge(page);

      const banner = page.locator('#pageWorkflowBanner #workflowConfigBanner');
      await expect(banner).toHaveCount(1);
      const text = await page.locator('#pageWorkflowBanner').innerText();
      expect(text).toMatch(figure('4 workflow statuses may be mis-categorised'));
      expect(text).toContain('Ready for QA');
      expect(text).toContain('Done Dev');
      expect(text).toContain('Tested');
      expect(text).toContain('Ready for Release');
      // Collapsed: the why/how detail is display:none, and the only place a clean status
      // name could leak is that detail — so 'Backlog' (never named in any copy) must be absent.
      expect(text).not.toContain('Backlog');

      // The data-shape banner is a SEPARATE slot — this no-TiS snapshot legitimately
      // shows it too; the nudge must not render into the data-shape slot.
      expect(await page.locator('#pageQualityBanner #workflowConfigBanner').count()).toBe(0);
    });

    // INTERACTION + live-state proof: re-categorising a flagged status through the real
    // override grid drops it from the nudge on the next refresh, and fixing all three
    // clears the banner entirely. Mutation target: if the detector read the seeded
    // (pre-override) category instead of state.statusCategoriesById, the count would
    // never fall and the banner would never clear.
    test('re-categorising a flagged status removes it from the nudge; fixing all clears the banner', async ({ page }) => {
      await loadFresh(page);
      await showWorkflowNudge(page); // Tier-2: expand the bell-first nudge to assert inline
      await expect(page.locator('#pageWorkflowBanner')).toContainText(figure('4 workflow statuses'));

      // Fix the first done-but-inflight status → 4 drops to 3 and its name disappears.
      await recategorise(page, 'Ready for QA', 'active');
      await expect(page.locator('#pageWorkflowBanner')).toContainText(figure('3 workflow statuses'));
      await expect(page.locator('#pageWorkflowBanner')).not.toContainText('Ready for QA');
      await expect(page.locator('#pageWorkflowBanner')).toContainText('Done Dev');

      // Fix the rest → the banner empties out (slot cleared, no banner element).
      await recategorise(page, 'Done Dev', 'active');
      await recategorise(page, 'Tested', 'active');
      await recategorise(page, 'Ready for Release', 'active');
      await expect(page.locator('#pageWorkflowBanner #workflowConfigBanner')).toHaveCount(0);
      expect((await page.locator('#pageWorkflowBanner').innerHTML()).trim()).toBe('');

      // And the detector agrees nothing remains flagged.
      const remaining = await page.evaluate(() => computeSuspiciousStatusCategories().length);
      expect(remaining).toBe(0);
    });

    // The "Why?" toggle reveals the why/how detail (mirrors the missing-data banner's
    // expand wiring; guards the re-render path that toggles state.workflowConfigBannerExpanded).
    test('the Why? toggle expands the explanation', async ({ page }) => {
      await loadFresh(page);
      await showWorkflowNudge(page); // Tier-2: expand the bell-first nudge to assert inline

      const banner = page.locator('#workflowConfigBanner');
      await expect(banner).not.toHaveClass(/expanded/);
      await page.locator('#workflowConfigExpand').click();
      await expect(banner).toHaveClass(/expanded/);
      const detail = await page.locator('#pageWorkflowBanner').innerText();
      expect(detail).toContain('Why this matters');
      expect(detail).toContain('How to fix');
      // Snapshot honesty: this fixture is a NAME-KEYED no-TiS snapshot
      // (no [CHART] Time in Status column, so statusCategoriesById is keyed by status
      // NAME) — effectiveStatusCategory honours the override directly (05-filtering.js),
      // so re-categorising through the panel moves live WIP/throughput immediately, same
      // as a transition import. Only a NUMERIC-ID TiS snapshot is editor-limited (see the
      // sibling test below), so the honest copy here is "Numbers update immediately", not
      // the re-export copy.
      expect(detail).toContain('Numbers update immediately');
      expect(detail).not.toContain('re-export');
    });

    // The counterpart to the test above: a NUMERIC-ID TiS snapshot (statusCategoriesKeyedByName
    // false) is the one case the override editor can't reach live — effectiveStatusCategory
    // can't link a current status to its time-in-status ID (the §9 linkage gap), which is why
    // 12-status-override-panel.js's tisSnapshotCatLimited note only shows there. Forcing that
    // flag off on this same loaded fixture and re-rendering the banner proves the discriminator
    // still routes to the re-export copy for that case. Mutation target: reverting the
    // discriminator back to `state.inputFormat === 'transitions'` would give this case the live
    // copy too, since inputFormat stays 'snapshot' either way — this test would go red.
    test('a numeric-id TiS snapshot still gets the re-export copy', async ({ page }) => {
      await loadFresh(page);
      await showWorkflowNudge(page);
      await page.locator('#workflowConfigExpand').click();

      await page.evaluate(() => {
        state.statusCategoriesKeyedByName = false;
        (window as any).renderAdvisoryBanners();
      });

      const detail = await page.locator('#pageWorkflowBanner').innerText();
      expect(detail).toContain('re-export');
      expect(detail).not.toContain('Numbers update immediately');
    });

    // The detector is format-agnostic (reads state.statusCategoriesById, populated on both
    // paths). This pins the TRANSITION path end-to-end: it flags a board-"Done" review
    // status, renders the banner with the TRANSITION copy (panel fix IS live here), and the
    // flag clears when re-categorised through the real grid — proving the live read works on
    // transitions, not just snapshot. A regression in transition normalisation that stopped
    // surfacing the status would go uncaught by the snapshot-only tests above.
    test('fires on a transition import and clears on re-categorise (live read, both formats)', async ({ page }) => {
      await page.goto(INDEX_HTML);
      await expect(page.locator('#fileInput')).toBeAttached();
      await page.evaluate(() => {
        try {
          Object.keys(localStorage).filter(k => k.startsWith('flowDash.statusCategoryOverrides'))
            .forEach(k => localStorage.removeItem(k));
        } catch (_) { /* ignore */ }
      });
      await page.locator('#fileInput').setInputFiles(TRANSITION_FIXTURE);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

      await showWorkflowNudge(page); // Tier-2: expand the bell-first nudge to assert inline
      await expect(page.locator('#pageWorkflowBanner')).toContainText('Ready For Test');
      // Transition copy: the panel fix IS live here, so the "numbers update immediately"
      // wording is correct on this path (the converse of the snapshot test above).
      await page.locator('#workflowConfigExpand').click();
      await expect(page.locator('#pageWorkflowBanner')).toContainText('Numbers update immediately');

      // Re-categorise through the real grid → the detector re-reads live state and clears it.
      await recategorise(page, 'Ready For Test', 'wait');
      await expect(page.locator('#pageWorkflowBanner')).not.toContainText('Ready For Test');
      const stillFlagged = await page.evaluate(() =>
        computeSuspiciousStatusCategories().some(f => f.name === 'Ready For Test'));
      expect(stillFlagged).toBe(false);
    });
  });
});

test.describe('Partial time-in-status coverage', () => {
  // The PARTIAL-coverage degrade band (0% < computable-cycle
  // availability < 30%) for BOTH the Cycle Time card placeholder AND the
  // missing-data banner.
  //
  // Every shipped fixture lands cycle availability at 0% (jira_no_tis: no
  // [CHART] field at all) or well above 30% (jira_anonymised: full coverage).
  // Nothing exercises the OPEN interval (0, 0.30) — the band where the export
  // CARRIES the [CHART] field but it's populated on too few completed items.
  // In that band the copy must say "the field exists but is under-populated"
  // (fixable by re-exporting all fields), NOT "the field is absent from this export"
  // (the tisAbsent branch). A regression that
  // collapses the partial band into the tisAbsent copy would mislead the user
  // and would go uncaught today.
  //
  // jira_partial_tis.csv is built for exactly this: 10 completed Done items, 2
  // carrying a [CHART] Time in Status payload (a To-Do dwell + an In-Progress
  // dwell, so getCycleTime is computable) and 8 with a blank [CHART] field →
  // availability = 2/10 = 0.20, strictly inside (0, 0.30). The To-Do dwell on
  // the populated rows keeps the card OUT of the no-To-Do state, so the card
  // lands in the some-coverage-but-below-threshold branch, not the no-To-Do or
  // full-coverage branches.
  //
  // Mutation-proof: force availability/datasetAvailability to 0 (route the card
  // to the tisAbsent branch and zero the banner pct) and the partial-band copy +
  // the "20%" figure vanish, so the assertions below go red.
  const PARTIAL_TIS_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_partial_tis.csv');

  test.describe('Degrade: partial [CHART] coverage lands in the (0, 30%) band', () => {
    test('the Cycle card AND the missing-data banner both report the partial 20% coverage, not the tisAbsent copy', async ({ page }) => {
      await page.goto(INDEX_HTML);
      await expect(page.locator('#fileInput')).toBeAttached();
      await page.locator('#fileInput').setInputFiles(PARTIAL_TIS_CSV);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

      // --- Independent ground truth: 2 of the fixture's 10 Done rows carry a [CHART] Time in
      // Status payload, counted off the CSV (docs/FIXTURES.md), so availability is 0.2 and the
      // UI rounds it to 20%.
      const stats = await page.evaluate(() => {
        const s = getCycleTimeSeries({});
        return { availability: s.availability, computable: s.computableCount, total: s.totalCompleted, noTodoCategorised: s.noTodoCategorised };
      });

      // The card's series engine must land on the hand count, in the partial band, and NOT in the
      // no-To-Do state (which would mask the partial copy).
      expect(stats.total).toBe(10);
      expect(stats.computable).toBe(2);
      expect(stats.availability).toBeCloseTo(0.2, 5);
      expect(stats.noTodoCategorised).toBe(false);

      // --- Cycle Time card: PARTIAL-band placeholder. ------------------------
      const cycleUnavailable = page.locator('#cycleTimeCardBody .cycle-unavailable');
      await expect(cycleUnavailable).toBeVisible();
      const cardText = (await cycleUnavailable.innerText()).replace(/\s+/g, ' ').trim();

      // Names the computed coverage percentage AND the below-threshold wording —
      // the distinct partial-band message.
      expect(cardText).toMatch(figure('20%'));
      expect(cardText).toMatch(/below the 30% threshold/i);
      // Snapshot partial copy cites a missing per-item work-start timestamp...
      expect(cardText).toMatch(/work-start timestamp/i);
      // ...and must NOT collapse into the no-To-Do or the field-absent
      // copy (the regression this test exists to catch).
      expect(cardText).not.toMatch(/No status is categorised as/i);
      expect(cardText).not.toMatch(/some Jira sites/i);
      expect(cardText).not.toContain("doesn't include");

      // --- Missing-data banner: PARTIAL-band finding. ------------------------
      await expandAdvisory(page, 'missing-data');
      const banner = page.locator('#missingDataBanner');
      await expect(banner).toBeVisible();
      // Expand so the per-finding fix detail is in the DOM.
      const expandBtn = banner.locator('#missingDataExpand');
      if (await expandBtn.count()) {
        await expandBtn.click();
        await expect(banner.locator('.pb-detail')).toBeVisible();
      }
      const bannerText = (await banner.innerText()).replace(/\s+/g, ' ').trim();
      expect(bannerText).toContain('[CHART] Time in Status');
      // The distinct "field exists but is under-populated" finding, with the pct.
      expect(bannerText).toMatch(/populated on only/i);
      expect(bannerText).toMatch(figure('20%'));
      expect(bannerText).toMatch(/below the 30% threshold/i);
      // Must NOT be the tisAbsent / field-absent copy.
      expect(bannerText).not.toMatch(/some Jira sites/i);
    });
  });
});
