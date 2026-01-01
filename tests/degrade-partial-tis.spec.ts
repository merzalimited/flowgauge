import { test, expect } from '@playwright/test';
import path from 'path';
import { expandAdvisory, figure, INDEX_HTML } from './_helpers';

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
