import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Locks the shared flow-metric helper extracted from getCycleTime / getActiveTime /
// getCommitmentAge:
//   • fromFlowElseTis(row, flowFn, tisFn) — the ONE place the row.flow > [CHART] precedence
//     lives, so the three getters can't drift on ordering.
// Its sibling sumTimeInStatusByCategoryWithConfig (the ONE [CHART] Time-in-Status category summation) is
// pinned in scripts/lib/duration-calculations.test.mjs.
// Mutation-proof notes are inline per test.

test.describe('Flow-metric shared helpers (precedence)', () => {
  test('fromFlowElseTis prefers the flow value (even when null) and only falls back when row.flow is absent', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const r = await page.evaluate(() => {
      return {
        flowWins: fromFlowElseTis({ flow: { cycleDays: 7 } } as unknown as DurationIssue, (f: any) => f.cycleDays, () => 'TIS'),
        // flow present but its field is null ⇒ STILL the flow value (presence decides, not truthiness).
        flowNullHonoured: fromFlowElseTis({ flow: { cycleDays: null } } as unknown as DurationIssue, (f: any) => f.cycleDays, () => 'TIS'),
        tisFallback: fromFlowElseTis({ timeInStatus: {} } as Partial<DurationIssue> as DurationIssue, (f: any) => f.cycleDays, () => 'TIS'),
      };
    });
    // Mutation: invert the ternary (return tisFn when row.flow present) → flowWins becomes 'TIS'.
    expect(r.flowWins).toBe(7);
    // Mutation: guard on row.flow.cycleDays != null instead of row.flow → flowNullHonoured becomes 'TIS'.
    expect(r.flowNullHonoured).toBeNull();
    expect(r.tisFallback).toBe('TIS');
  });
});
