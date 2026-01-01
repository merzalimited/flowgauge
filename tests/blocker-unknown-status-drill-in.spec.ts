import { test, expect } from '@playwright/test';
import path from 'path';
import { loadDashboard } from './_helpers';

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
// cluster card -> observe the opened panel), following the blocked-tile-click.spec.ts
// pattern, not a static render check — a render-only assertion would miss the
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
