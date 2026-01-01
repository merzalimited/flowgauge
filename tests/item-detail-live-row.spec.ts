import { test, expect } from '@playwright/test';
import { buildAllCharts, INDEX_HTML } from './_helpers';

// Three item-detail correctness fixes on the
// snapshot/[CHART] (!row.flow) path of openItemDetail. All three CSVs below are
// SYNTHETIC snapshot exports (Status column + [CHART] Time in Status field, no
// Status Transition.* columns), so state.rows carry no row.flow — the code path
// these fixes target.

const HEADER = 'Issue key,Issue Type,Summary,Status,Status Category,Resolution,Priority,' +
  'Assignee,Reporter,Project key,Created,Updated,Status Category Changed,' +
  'Custom field ([CHART] Time in Status)';


// False-green percentile chip on all-null bands.
//
// agingReferenceBands() returns {p50:null,p85:null,p95:null} when zero items have
// ever delivered. Before the fix, hasCohortBand's `!!agePercentiles` was true for
// that all-null object, so the chip rendered a false "within 50th percentile"
// green. The fix requires at
// least one non-null band. Independent truth: with zero delivered items there
// is no cohort to compare against, so the panel must show the neutral fallback
// chip, never a percentile band.
test.describe('no false-green percentile chip on an all-null cohort', () => {
  test('WIP item opened with zero delivered items in the dataset shows "no cohort to compare", not a percentile band', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // WIP-1: sitting in an active-category status, with a computable commitment
    // age (2 days' [CHART] To-Do dwell so getCommitmentAge resolves a real
    // headlineDays — otherwise headlineDays==null alone would route to the
    // fallback chip regardless of the fix, making the test vacuous). No
    // completed items anywhere in the dataset — so agingReferenceBands() has
    // nothing to compute a percentile from.
    const rows = [
      `WIP-1,Story,In-flight item,In Progress,In Progress,,Medium,Alex,Alex,ALPHA,01/Jan/26 9:00 AM,15/Jan/26 9:00 AM,05/Jan/26 9:00 AM,1_*:*_1_*:*_172800000`,
    ];
    const csv = [HEADER, ...rows].join('\n');
    await page.locator('#fileInput').setInputFiles({ name: 'nocohort.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Confirm the fixture premise: no delivered items exist at all, so the
    // cohort really is empty (not just filtered out).
    const premise = await page.evaluate(() => ({
      format: state.inputFormat,
      completedCount: state.rows.filter((r: any) => r.status === 'Done').length,
    }));
    expect(premise.format).toBe('snapshot');
    expect(premise.completedCount).toBe(0);

    await page.evaluate(() => { state.activeTab = 'risk'; applyActiveTab(); });
    await buildAllCharts(page);

    // Drive the real aging-chart click handler for WIP-1's dot.
    const loc = await page.evaluate(() => {
      const chart = state.charts.aging!;
      const pts = chart.data.datasets[0].data as any[];
      const idx = pts.findIndex((p: any) => p.key === 'WIP-1');
      return {
        index: idx,
        fill: chart.data.datasets[0].backgroundColor[idx],
        plain: chartAccentRgba(0.6),
        percentileFills: [pctRgba(50, '0.7'), pctRgba(70, '0.7'), pctRgba(85, '0.85'), pctRgba(95, '0.85')],
      };
    });
    expect(loc.index).toBeGreaterThanOrEqual(0);
    // With no bands a real-age dot has no risk colour: a percentile colour would say
    // "compared with delivered work", and nothing has delivered.
    expect(loc.fill).toBe(loc.plain);
    expect(loc.percentileFills).not.toContain(loc.fill);
    await expect(page.locator('#agingFootnote')).toContainText('No percentile lines: Cycle Time is unavailable. Nothing was completed inside the current filters and date window. Widen the date window or the filters.');
    await page.evaluate(({ index }) => {
      const chart = state.charts.aging!;
      (chart.options.onClick as any)({}, [{ datasetIndex: 0, index }], chart);
    }, loc);

    const panel = page.locator('#detailPanel.open');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.detail-panel-key')).toHaveText('WIP-1');

    // The headline chip must be the neutral fallback, never a percentile band.
    await expect(panel.locator('.detail-age-band')).toHaveText('no cohort to compare');
    await expect(panel.locator('.detail-age-band')).toHaveClass(/neutral/);
    await expect(panel.locator('.detail-age-band')).not.toHaveText(/percentile/);
  });
});

// Suppress the still-ticking live row on delivered items.
//
// A delivered item's clock is terminal; the synthetic "(currently)" live TiS row
// belongs only to the 'aging' (in-flight) context. Before the fix, the guard only
// excluded 'abandoned', so a resolved-in-place item (Resolution set, status still
// sitting in an active-category column) opened from the Lead scatter still showed
// a ticking live row — contradicting its own "delivered" framing. Independent
// truth: a delivered item's clock stopped at resolution, so no row can be "live".
test.describe('no live "(currently)" row on a delivered item', () => {
  test('a resolved-in-place item opened from the Lead scatter shows no live row', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // DONE-1: Resolution is set (so isCompleted accepts it under the 'resolution'
    // rule) but Status/Status Category are still "In Progress" — resolved without
    // the board being moved, the resolved-in-place shape.
    // Status Category Changed is recent, so if the guard regressed, a live
    // row would render with a large, obviously-wrong "days" value.
    const rows = [
      `DONE-1,Story,Resolved in place,In Progress,In Progress,Done,Medium,Alex,Alex,ALPHA,01/Jan/26 9:00 AM,20/Jan/26 9:00 AM,18/Jan/26 9:00 AM,1_*:*_1_*:*_86400000`,
    ];
    const csv = [HEADER, ...rows].join('\n');
    await page.locator('#fileInput').setInputFiles({ name: 'resolvedinplace.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    // Set the completion rule to "Resolution is set (any value)" via the real
    // picker so isCompleted(DONE-1) is true and it's a genuine Lead-scatter point.
    await page.selectOption('#completionRule', 'resolution');
    // The picker's change handler re-filters/re-renders; wait for the row to
    // land in the completed cohort before proceeding.
    await page.waitForFunction(() => {
      const row = state.rows.find((r: any) => r.key === 'DONE-1');
      return row && isCompleted(row);
    });

    const premise = await page.evaluate(() => {
      const row = state.rows.find((r: any) => r.key === 'DONE-1')!;
      return {
        format: state.inputFormat,
        hasFlow: !!row.flow,
        isCompleted: isCompleted(row),
        effCat: effectiveStatusCategory(row),
      };
    });
    expect(premise.format).toBe('snapshot');
    expect(premise.hasFlow).toBe(false);
    expect(premise.isCompleted).toBe(true);
    expect(premise.effCat).toBe('active'); // still sitting in an active-category status

    await buildAllCharts(page);

    // Find DONE-1 on the Lead scatter and drive the real onClick path (context
    // 'leadtime' — the delivered/terminal context).
    const loc = await page.evaluate(() => {
      const chart = state.charts.leadScatter!;
      for (let di = 0; di < chart.data.datasets.length; di++) {
        const ds = chart.data.datasets[di];
        if (!ds || !ds.data) continue;
        for (let i = 0; i < ds.data.length; i++) {
          const p = ds.data[i];
          if (p && p.row && p.row.key === 'DONE-1') return { datasetIndex: di, index: i };
        }
      }
      return null;
    });
    expect(loc, 'DONE-1 not found on the Lead scatter — fixture/premise broken').not.toBeNull();
    await page.evaluate(({ datasetIndex, index }) => {
      const chart = state.charts.leadScatter!;
      (chart.options.onClick as any)({}, [{ datasetIndex, index }], chart);
    }, loc!);

    const panel = page.locator('#detailPanel.open');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.detail-panel-key')).toHaveText('DONE-1');
    await expect(panel.locator('.detail-section h4').first()).toHaveText('Lead time');

    // INVARIANT: no element in the Time-in-status section reads "(currently)".
    const section = page.locator('.detail-section').filter({ has: page.locator('h4', { hasText: 'Time in status' }) });
    await expect(section).toBeVisible();
    await expect(section.locator('text=/\\(currently\\)/')).toHaveCount(0);
  });
});

// The live row's value is category-entry, so the label must be the
// CATEGORY, not the specific status.
//
// The live row renders only in the 'aging' context on a !row.flow row.
// Its liveDays derives from row.statusCategoryChanged = entry into the current
// CATEGORY (not the current status), so labelling it with the specific status
// name overstates that status's own visit by however long was spent in a PRIOR
// same-category status (already listed as its own TiS row). The fix labels the
// synthetic row with the category wording (statusCatLabel) instead.
//
// Independent truth (the review's worked example): an item entered the active
// category ~21 days ago via "In Progress", then moved to "In Review" (still
// active-category) ~1 day ago. The true "In Review" visit is ~1 day; the
// category-entry clock (statusCategoryChanged) is ~21 days. Before the fix the
// label read "In Review (currently)" showing the ~21d figure under a per-status
// name — misleadingly implying 21 days in "In Review" specifically. The fix
// relabels it "In Progress (currently)" (statusCatLabel, Jira's raw category
// wording here) so the label matches what the number actually measures.
test.describe('the live row is labelled by category, not by status', () => {
  test('an item that moved between two same-category statuses shows the live row labelled by category', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // WIP-2: current status "In Review" (raw Status Category "In Progress" —
    // Jira's 3-bucket category has no separate "In Review" bucket), entered the
    // active category (statusCategoryChanged) 21 days ago, but the [CHART] TiS
    // payload already records a completed prior visit to "In Progress" (status id
    // 3, Jira's reserved active-category id) of 20 days — leaving only ~1 day
    // unaccounted, which is the live "In Review" tick were it labelled correctly.
    const rows = [
      `WIP-2,Story,Moved within category,In Review,In Progress,,Medium,Alex,Alex,ALPHA,01/Jan/26 9:00 AM,20/Jan/26 9:00 AM,01/Jan/26 9:00 AM,3_*:*_1_*:*_1728000000`,
    ];
    const csv = [HEADER, ...rows].join('\n');
    await page.locator('#fileInput').setInputFiles({ name: 'samecattwostatus.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const premise = await page.evaluate(() => {
      const row = state.rows.find((r: any) => r.key === 'WIP-2')!;
      return {
        format: state.inputFormat,
        hasFlow: !!row.flow,
        effCat: effectiveStatusCategory(row),
        status: row.status,
        priorInProgressDays: (row.timeInStatus['3'] || 0) / 86400000,
      };
    });
    expect(premise.format).toBe('snapshot');
    expect(premise.hasFlow).toBe(false);
    expect(premise.effCat).toBe('active');
    expect(premise.status).toBe('In Review'); // the CURRENT status, distinct from statusCatLabel
    expect(premise.priorInProgressDays).toBeCloseTo(20, 5);

    await page.evaluate(() => { state.activeTab = 'risk'; applyActiveTab(); });
    await buildAllCharts(page);

    const loc = await page.evaluate(() => {
      const chart = state.charts.aging!;
      const pts = chart.data.datasets[0].data as any[];
      const idx = pts.findIndex((p: any) => p.key === 'WIP-2');
      return { index: idx };
    });
    expect(loc.index).toBeGreaterThanOrEqual(0);
    await page.evaluate(({ index }) => {
      const chart = state.charts.aging!;
      (chart.options.onClick as any)({}, [{ datasetIndex: 0, index }], chart);
    }, loc);

    const panel = page.locator('#detailPanel.open');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.detail-panel-key')).toHaveText('WIP-2');

    // The "At a glance" statusCatLabel this row renders with — the ground truth
    // the live row's label must match (read independently off the DOM, not
    // recomputed from the same code path the fix touches).
    const atAGlanceCat = (await page.locator('.detail-stat-row', { hasText: 'Status' })
      .locator('.muted').first().textContent() || '').replace('·', '').trim();
    expect(atAGlanceCat).toBe('In Progress'); // statusCatLabel: Jira's raw category wording here

    const section = page.locator('.detail-section').filter({ has: page.locator('h4', { hasText: 'Time in status' }) });
    await expect(section).toBeVisible();
    const liveRow = section.locator('.detail-tis-row').filter({ has: page.locator('.live') });
    await expect(liveRow).toHaveCount(1);
    const liveName = (await liveRow.locator('.detail-tis-name > div > div:first-child').textContent() || '').trim();

    // INVARIANT 1 (label): the live row is labelled by CATEGORY, not by the
    // current status name "In Review".
    expect(liveName).toBe(`${atAGlanceCat} (currently)`);
    expect(liveName).not.toBe('In Review (currently)');

    // INVARIANT 2 (non-vacuity): the live value is the category-entry figure
    // (~21d from statusCategoryChanged), NOT the true per-status "In Review" dwell
    // (~1d) — proving the number is honestly the category clock the new label
    // names, not a smaller per-status figure hiding under the old label.
    const liveValueText = (await liveRow.locator('.detail-tis-value').textContent() || '');
    const liveDaysMatch = liveValueText.match(/(\d+(?:\.\d+)?)d/);
    expect(liveDaysMatch).not.toBeNull();
    const liveDays = parseFloat(liveDaysMatch![1]);
    expect(liveDays).toBeGreaterThan(18); // ~21d category-entry clock (statusCategoryChanged)
    expect(liveDays).not.toBeLessThan(2); // NOT the ~1d true per-status "In Review" dwell
  });
});

// The At-a-glance section of an abandoned item sits flush under the panel header: its top margin is 0, set by
// an inline style on the section. Independent truth: the computed margin-top of that section is 0px.
test.describe('abandoned item detail panel', () => {
  test('the At a glance section of an abandoned item has no top margin', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const rows = [
      `WIP-1,Story,In-flight item,In Progress,In Progress,,Medium,Alex,Alex,ALPHA,01/Jan/26 9:00 AM,15/Jan/26 9:00 AM,05/Jan/26 9:00 AM,1_*:*_1_*:*_172800000`,
    ];
    const csv = [HEADER, ...rows].join('\n');
    await page.locator('#fileInput').setInputFiles({ name: 'abandonedmargin.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await page.evaluate(() => openItemDetail(state.rows.find((r: any) => r.key === 'WIP-1')!, null, { context: 'abandoned' }));

    const panel = page.locator('#detailPanel');
    await expect(panel).toHaveClass(/open/);
    await expect(panel.locator('.detail-panel-eyebrow')).toHaveText('Abandoned item');
    const glance = panel.locator('.detail-section').filter({ has: page.locator('h4', { hasText: 'At a glance' }) });
    await expect(glance).toHaveCSS('margin-top', '0px');
  });
});
