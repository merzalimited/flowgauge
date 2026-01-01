import { test, expect } from '@playwright/test';
import path from 'path';
import { INDEX_HTML } from './_helpers';

// ============================================================================
// Stage-column DRAG-TO-REORDER (drag a column instead of clicking the arrow buttons).
// Two layers, each mutation-reddenable:
//   1. the pure op defMoveStageToIndex — a value oracle, proven BYTE-IDENTICAL to a
//      sequence of defReorderStage ±1 steps so the drag and the keyboard
//      buttons can never diverge, with a RETIRED stage interleaved to prove hidden
//      stages are preserved in place.
//   2. the wired editor — synthetic native DnD (dragstart→dragover→drop) flips the
//      order; a status-CARD payload dropped on a column is IGNORED, so
//      the two drags sharing the grid never cross-fire.
// The arrow buttons remain the keyboard/AT path (covered by workflow-stage-editor.spec)
// — drag is purely additive (WCAG 2.1.1 / 2.5.7).
// ============================================================================

const TRANSITIONS = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

// A 5-stage definition with a RETIRED stage (stage_R) interleaved between B and C in
// the definition but NOT in the visible sequence — the case the buttons handle by
// preserving R in place, which the index-move must match exactly.
const SAMPLE_WITH_RETIRED = `(${function () {
  return {
    stages: [
      { id: 'stage_A', name: 'A', category: 'todo', statuses: ['A'] },
      { id: 'stage_B', name: 'B', category: 'active', statuses: ['B'] },
      { id: 'stage_R', name: 'R', category: 'active', statuses: ['R'] },  // retired/hidden
      { id: 'stage_C', name: 'C', category: 'active', statuses: ['C'] },
      { id: 'stage_D', name: 'D', category: 'done', statuses: ['D'] },
    ],
    commitmentStageIndex: 1,
    doneStageIndex: 4,
  };
}.toString()})()`;

// ── 1. Pure op ───────────────────────────────────────────────────────────────
test.describe('defMoveStageToIndex (pure)', () => {
  const VISIBLE = ['stage_A', 'stage_B', 'stage_C', 'stage_D'];   // R excluded (retired)

  test('moves a stage to an absolute visible index, preserving an interleaved retired stage (≡ button steps)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    const out = await page.evaluate(({ mk, visible }) => {
      const def = eval(mk);
      // Move A (visible idx 0) to visible idx 2 — i.e. "after C".
      const viaIndex = defMoveStageToIndex(def, 'stage_A', 2, visible);
      // The equivalent two arrow-button steps, each with the visible order AS IT STANDS at that step.
      let manual = defReorderStage(def, 'stage_A', 1, ['stage_A', 'stage_B', 'stage_C', 'stage_D']);
      manual = defReorderStage(manual, 'stage_A', 1, ['stage_B', 'stage_A', 'stage_C', 'stage_D']);
      return {
        viaIndex: viaIndex.stages.map((s: any) => s.id),
        manual: manual.stages.map((s: any) => s.id),
        inputUnmutated: def.stages.map((s: any) => s.id),   // purity
      };
    }, { mk: SAMPLE_WITH_RETIRED, visible: VISIBLE });
    // R stays between B and C (preserved in place); A lands after C.
    expect(out.viaIndex).toEqual(['stage_B', 'stage_R', 'stage_C', 'stage_A', 'stage_D']);
    expect(out.viaIndex).toEqual(out.manual);                  // identical to the buttons
    expect(out.inputUnmutated).toEqual(['stage_A', 'stage_B', 'stage_R', 'stage_C', 'stage_D']);
  });

  test('moves backward, clamps past the ends, and no-ops on the same index', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    const out = await page.evaluate(({ mk, visible }) => {
      const def = eval(mk);
      const back = defMoveStageToIndex(def, 'stage_D', 0, visible);     // D → first visible
      const clampHigh = defMoveStageToIndex(def, 'stage_A', 99, visible); // beyond end → last visible
      const same = defMoveStageToIndex(def, 'stage_B', 1, visible);      // already at visible idx 1
      const idsOf = (d: any) => d.stages.map((s: any) => s.id);
      return { back: idsOf(back), clampHigh: idsOf(clampHigh), same: idsOf(same) };
    }, { mk: SAMPLE_WITH_RETIRED, visible: VISIBLE });
    expect(out.back).toEqual(['stage_D', 'stage_A', 'stage_B', 'stage_R', 'stage_C']);
    expect(out.clampHigh).toEqual(['stage_B', 'stage_R', 'stage_C', 'stage_D', 'stage_A']);
    expect(out.same).toEqual(['stage_A', 'stage_B', 'stage_R', 'stage_C', 'stage_D']);  // unchanged
  });
});

// ── 2. Wired editor (synthetic native DnD) ────────────────────────────────────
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
