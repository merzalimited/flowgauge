import { test, expect } from '@playwright/test';
import path from 'path';
import { loadDashboard } from './_helpers';

// The fix for the "In Review before In Progress" nonsense: Jira's coarse category labels both
// "In Progress" (active) but not which comes first. inferStatusOrderFromTransitions reads the
// CHANGELOG and ranks each status by its average first-visit position across items, so In
// Progress (visited earlier) ranks before In Review — the order the bucket can't give. This
// pins the inference itself (decisive, independent of any rendered panel) and that the seeded
// stage order honours it.
//
// Mutation that reddens it: neutralise the inference (return {}, or reverse the position
// accumulation) → In Progress no longer ranks before In Review and the seeded stage order
// falls back to detection order, failing the In-Progress-before-In-Review assertions.
const TRANSITIONS = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');
// A deliberately MESSY board: three clean forward items, one with REWORK (In Review →
// In Progress bounce), and one CONFLICTING item that visits In Review before In Progress.
// First-visit averaging must absorb the rework and let the majority forward flow win.
const REWORK = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_rework.csv');

test.describe('Workflow order is inferred from the transition history', () => {
  test('In Progress ranks before In Review (changelog order, not the coarse bucket)', async ({ page }) => {
    await loadDashboard(page, TRANSITIONS);

    const out = await page.evaluate(() => {
      const rank = inferStatusOrderFromTransitions(state.rows);
      const stageIdx = (name: string) =>
        state.workflowDefinition.stages.findIndex((s: any) => s.statuses.includes(name));
      return {
        rank,
        stageOrder: state.workflowDefinition.stages.map((s: any) => s.statuses[0]),
        ipStage: stageIdx('In Progress'),
        irStage: stageIdx('In Review'),
      };
    });

    // The inference itself: To Do < In Progress < In Review < Done (lower rank = earlier).
    expect(out.rank['To Do']).toBeLessThan(out.rank['In Progress']);
    expect(out.rank['In Progress']).toBeLessThan(out.rank['In Review']);
    expect(out.rank['In Review']).toBeLessThan(out.rank['Done']);

    // And the seeded stage order honours it: In Progress's stage precedes In Review's,
    // giving the full, correct workflow order.
    expect(out.ipStage).toBeGreaterThanOrEqual(0);
    expect(out.ipStage).toBeLessThan(out.irStage);
    expect(out.stageOrder).toEqual(['To Do', 'In Progress', 'In Review', 'Done']);
  });

  test('robust to rework and a minority conflicting flow (majority order wins)', async ({ page }) => {
    await loadDashboard(page, REWORK);

    const out = await page.evaluate(() => {
      const rank = inferStatusOrderFromTransitions(state.rows);
      return { rank, stageOrder: state.workflowDefinition.stages.map((s: any) => s.statuses[0]) };
    });

    // Despite W4 bouncing In Review → In Progress (rework) and W5 visiting In Review FIRST
    // (a minority conflicting flow), first-visit averaging keeps the dominant order intact.
    expect(out.rank['To Do']).toBeLessThan(out.rank['In Progress']);
    expect(out.rank['In Progress']).toBeLessThan(out.rank['In Review']);
    expect(out.rank['In Review']).toBeLessThan(out.rank['Done']);
    expect(out.stageOrder).toEqual(['To Do', 'In Progress', 'In Review', 'Done']);
  });

});
