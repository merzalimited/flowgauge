import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Completion anchored on the FIRST entry into a Done-category status, from the
// timeline (ActionableAgile / JiraMetrics first_time_in_or_right_of_column('Done')).
// This OVERRIDES Jira's Resolved field (which can lag the real Done-entry) and the
// last-category-move SCC (which mis-dates a board with several Done statuses or a
// post-done edit). Three layers, each mutation-proof:
//   1. the pure helper in scripts/lib/completion-reopen.test.mjs,
//   2. computeFlowFromTransitions exposing completedMs (= the `end` it was capped at),
//   3. the real upload path: getCompletionDate / leadTime / the completed cohort all
//      bucket on first-Done-entry, overriding a later Resolved and post-done transitions.
// Snapshot / [CHART] imports (no row.flow) are unaffected — see completion-date-helper.spec.ts.

test.describe('first-entry-into-Done completion anchor', () => {
  test('end-to-end: completion overrides a later Resolved AND ignores post-done transitions', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // Two done issues, both entering Done on Jan10:
    //  OVERRIDE-1 — Resolved is Jan20 (later); first-Done must win.
    //  REOPEN-1   — no Resolved; reopened then re-done Jan15; first entry (Jan10) must win.
    // Dates include day>12 (15, 20) so date-format detection locks month-first.
    const H = 'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,Status Transition.authorEmail,Status Transition.date,Status Transition.from,Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';
    const rows = [
      `OVERRIDE-1,Done,Done,"o2,o1",Alex,,1/2/2025 9:00:00,To Do,o1,In Progress,,Done,1/20/2025 9:00:00,1/1/2025 9:00:00`,
      `OVERRIDE-1,Done,Done,"o2,o1",Alex,,1/10/2025 9:00:00,In Progress,o2,Done,,Done,1/20/2025 9:00:00,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/2/2025 9:00:00,To Do,r1,In Progress,,Done,,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/10/2025 9:00:00,In Progress,r2,Done,,Done,,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/12/2025 9:00:00,Done,r3,In Progress,,Done,,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/15/2025 9:00:00,In Progress,r4,Done,,Done,,1/1/2025 9:00:00`,
    ];
    const csv = [H, ...rows].join('\n');
    await page.locator('#fileInput').setInputFiles({ name: 'firstdone.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const r = await page.evaluate(() => {
      const ov = state.rows.find((x: any) => x.key === 'OVERRIDE-1');
      const re = state.rows.find((x: any) => x.key === 'REOPEN-1');
      const jan10 = +parseJiraDate('1/10/2025 9:00:00')!;
      const jan15 = +parseJiraDate('1/15/2025 9:00:00')!;
      const jan20 = +parseJiraDate('1/20/2025 9:00:00')!;
      const completedKeysDates = getCompleted(state.rows).map((x: any) => ({ key: x.key, d: +getCompletionDate(x)! }));
      return {
        format: state.inputFormat,
        ovCompletion: +getCompletionDate(ov!)!,
        ovLead: ov!.leadTime,
        ovCompletedMs: ov!.flow!.completedMs,
        reCompletion: +getCompletionDate(re!)!,
        reLead: re!.leadTime,
        jan10, jan15, jan20,
        completedKeysDates,
      };
    });

    expect(r.format).toBe('transitions');
    // OVERRIDE-1: first Done (Jan10) wins over the later Resolved (Jan20).
    expect(r.ovCompletion).toBe(r.jan10);
    expect(r.ovCompletion).not.toBe(r.jan20);
    expect(r.ovCompletedMs).toBe(r.jan10);
    expect(r.ovLead).toBeCloseTo(9, 5);  // Jan1 → Jan10
    // REOPEN-1: FIRST Done entry (Jan10), not the last transition (Jan15).
    expect(r.reCompletion).toBe(r.jan10);
    expect(r.reCompletion).not.toBe(r.jan15);
    expect(r.reLead).toBeCloseTo(9, 5);
    // The completed cohort (which throughput / Monte Carlo bucket on) sees Jan10 for both.
    const byKey = Object.fromEntries(r.completedKeysDates.map((x: any) => [x.key, x.d]));
    expect(byKey['OVERRIDE-1']).toBe(r.jan10);
    expect(byKey['REOPEN-1']).toBe(r.jan10);
  });
});
