import { test, expect } from '@playwright/test';
import path from 'path';
import { INDEX_HTML } from './_helpers';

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
