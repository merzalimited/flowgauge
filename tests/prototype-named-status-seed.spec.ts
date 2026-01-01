import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// A status literally named 'toString' (or any other Object.prototype member
// name) would poison two single-source seams in deriveDefaultWorkflowDefinition's
// comparator + the statusIdNames seed (04-csv-parsing.js) — both did an unguarded `x in obj`
// / `obj[x]` read against a plain object, which resolves an INHERITED Object.prototype member
// for exactly those names. The fix mirrors the existing `has` guard at line 819
// (Object.prototype.hasOwnProperty.call). This is a GOLDEN-MASTER test: it loads the SAME
// board twice (with / without one extra 'toString' status) and asserts the ordinary statuses'
// seeded order is byte-identical between the two runs — plus that the 'toString' status's own
// display name is the literal string, not the native-code function it inherits.
//
// The fixture is engineered so the tie-break actually matters: 'Code Review' and
// 'In Development' are DETECTED in reverse-of-changelog order (Code Review first-seen, then
// In Development), so the seeded stage order can only land correctly (In Development before
// Code Review) if the changelog-rank tie-break in deriveDefaultWorkflowDefinition actually
// runs — exactly the comparator the 'toString' status's inherited-member read corrupts.
//
// Mutation that reddens assertion 1: reverting `Object.prototype.hasOwnProperty.call(rank, a)`
// / `(..., b)` back to `(a in rank)` / `(b in rank)` at the comparator makes 'toString' read
// `Object.prototype.toString` (a function) as its "rank"; `ra - rb` against that function is
// NaN, which the sort engine treats as a tie — and because a real tie-break swap (In
// Development ⇄ Code Review) is genuinely required here, the corrupted comparator lands the
// TWO REAL statuses in the wrong relative order (verified against the real pipeline's own
// inputs before writing this fixture — see the PR notes). Reverting either statusIdNames
// guard (site 2/3) makes assertion 2 read the inherited native-code function instead of the
// literal name.

// Transition-format (no [CHART] Time in Status — name-keyed detection, per
// docs/FIXTURES.md §1). Four issues:
//   PS-1  current = Code Review     (detected 1st: seeds 'Code Review' first)
//   PS-2  current = toString        (ONLY in the "with toString" variant — detected 2nd)
//   PS-3  current = In Development  (detected 3rd)
//   PS-4  current = Done, with the ONLY changelog history in the board:
//         In Development → Code Review → Done, giving In Development rank 0,
//         Code Review rank 1 (inferStatusOrderFromTransitions) — a REAL, distinct rank
//         pair that DISAGREES with detection order (Code Review was detected first, but
//         must sort second). The seeded order can only get this right via the rank
//         tie-break, which is exactly what the 'toString' status's poisoned read corrupts.
function buildCsv(includeToString: boolean): string {
  const header = 'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,' +
    'Status Transition.authorEmail,Status Transition.date,Status Transition.from,' +
    'Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';
  const rows = [
    'PS-1,Code Review,,,,,,,,,,In Progress,,1/1/2025 9:00:00',
    ...(includeToString ? ['PS-2,toString,,,,,,,,,,In Progress,,1/1/2025 9:00:00'] : []),
    'PS-3,In Development,,,,,,,,,,In Progress,,1/1/2025 9:00:00',
    'PS-4,Done,Done,4002,Alex Stone,,1/3/2025 9:00:00,Code Review,4002,Done,1/3/2025 9:00:00,Done,1/3/2025 9:00:00,1/1/2025 9:00:00',
    'PS-4,Done,Done,4001,Priya Rao,,1/2/2025 9:00:00,In Development,4001,Code Review,1/3/2025 9:00:00,Done,1/3/2025 9:00:00,1/1/2025 9:00:00',
  ];
  return [header, ...rows].join('\n');
}

async function loadCsv(page: import('@playwright/test').Page, includeToString: boolean) {
  await page.goto(INDEX_HTML);
  await page.evaluate(() => localStorage.clear());
  await page.locator('#fileInput').setInputFiles({
    name: includeToString ? 'with_tostring.csv' : 'control.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(buildCsv(includeToString)),
  });
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

test.describe('A status literally named "toString" cannot poison the workflow-def seed', () => {
  test('golden master: ordinary statuses keep their seeded order with a toString status present', async ({ page }) => {
    await loadCsv(page, false);
    const controlOrder: string[] = await page.evaluate(() =>
      state.workflowDefinition.stages.map((s: any) => s.statuses[0]));

    // Independent oracle (hand-derived from the fixture, not recomputed the way the code
    // computes it): In Development visited before Code Review in the ONLY changelog history
    // on the board → the changelog-rank tie-break must place it first despite being detected
    // AFTER Code Review; Done is a different category and always sorts last.
    expect(controlOrder).toEqual(['In Development', 'Code Review', 'Done']);

    await loadCsv(page, true);
    const withToStringOrder: string[] = await page.evaluate(() =>
      state.workflowDefinition.stages.map((s: any) => s.statuses[0]));

    // The 'toString' stage itself is allowed to appear anywhere (it carries no real rank —
    // Infinity, correctly last within its tied category); what must NOT move is the relative
    // order of the ORDINARY statuses around it.
    const ordinaryOnly = withToStringOrder.filter(name => name !== 'toString');
    expect(ordinaryOnly).toEqual(controlOrder);
  });

  test('the toString status seeds its literal name, not the inherited native-code function', async ({ page }) => {
    await loadCsv(page, true);
    const out = await page.evaluate(() => ({
      idNames: state.statusIdNames['toString'],
      stageName: state.workflowDefinition.stages.find((s: any) => s.statuses[0] === 'toString')?.name,
    }));

    expect(out.idNames).toBe('toString');
    expect(out.stageName).toBe('toString');
    expect(String(out.idNames)).not.toContain('native code');
    expect(out.idNames).not.toBe(Object.prototype.toString);
  });
});
