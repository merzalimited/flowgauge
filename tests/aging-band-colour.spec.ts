import { test, expect } from '@playwright/test';
import path from 'path';
import { buildAllCharts, loadDashboard } from './_helpers';

// Aging chart's 50th–85th dots wore the app's
// To-Do blue — the only percentile rung that borrowed a hue that means something
// else everywhere else; swapped to the settled --p70 yellow-green family.
// Demo showcase fixture: has TiS data AND WIP items spread across all four
// band colours (green / mid-band / amber / red), making the mid-band assertion
// non-vacuous. The anonymised fixture has no mid-band WIP items in its cohort.
const SHOWCASE_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_demo_showcase.csv');

// The aging chart's 50th–85th band dots must not use rgba(108,145,194) —
// --accent-4, the app-wide To-Do CATEGORY colour — so an item ageing PAST the
// median would recolour green → blue → amber → red, and the blue step read as a
// category label, not a temperature. Fix: the mid-band fill and its sibling
// .detail-age-band.blue chip both use the --p70 yellow-green (#a8c878,
// rgba(168,200,120)) so the cold→hot read is monotonic throughout.
//
// Mutation-proof:
//   • revert line 9422 to rgba(108,145,194,0.7) → the "old blue is gone" assertion
//     fails immediately (allColors contains the old value);
//   • revert the .detail-age-band.blue CSS → the chip-color assertions fail
//     (computed background contains 108/145/194; computed color contains 108/145/194).
test.describe('aging chart 50th–85th dots use --p70 yellow-green (not To-Do blue)', () => {
  // Pin "now" so the fixed fixture deterministically has WIP items in the [p50,p85)
  // aging band. Aging = new Date() − commitment over the fixture's ABSOLUTE dates, so
  // against real time the WIP items age out of the fixed reference bands (p50≈5.9d,
  // p85≈18.9d, from completed cycle-times) and the mid band empties — a time-bomb.
  // 2026-05-20 puts 4
  // WIP dots in the mid band (neighbouring days hold 3–4, so it's a stable window). The
  // colour assertions stay date-independent, so this only fixes flakiness, not coverage.
  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: new Date('2026-05-20T12:00:00Z') });
  });

  test('mid-band (p50–p85) aging dot fill is yellow-green; old accent-4 blue is absent', async ({ page }) => {
    await loadDashboard(page, SHOWCASE_CSV);
    await buildAllCharts(page);

    // Activate the Risk tab so the aging chart is built from the loaded fixture.
    await page.evaluate(() => { state.activeTab = 'risk'; applyActiveTab(); });
    await buildAllCharts(page);

    const out = await page.evaluate(() => {
      const chart = state.charts.aging;
      if (!chart) return { built: false as const };

      const ds = chart.data.datasets[0] as { data: AgingPoint[]; backgroundColor: string[] };
      const pts: any[] = ds.data;
      const colors: string[] = ds.backgroundColor;
      const { p50, p85 } = (state._agingBands as { p50: number | null; p85: number | null }) || {};

      // Mid-band: not estimated, y >= p50, y < p85 (i.e. below the amber threshold).
      const midBand = pts
        .map((p: any, i: number) => ({
          y: p.y,
          estimated: p.estimated,
          color: colors[i],
          isMid: !p.estimated && p50 != null && p.y >= p50 && (p85 == null || p.y < p85),
        }))
        .filter((d: any) => d.isMid);

      return {
        built: true as const,
        midBandCount: midBand.length,
        midColors: midBand.map((d: any) => d.color as string),
        allColors: colors,
        p50, p85,
        OLD_BLUE: 'rgba(108, 145, 194, 0.7)',
        NEW_GREEN: 'rgba(168, 200, 120, 0.7)',
      };
    });

    expect(out.built, 'aging chart should be built on the Risk tab').toBe(true);
    if (!out.built) return;

    // PRIMARY: the old accent-4 blue must not appear anywhere in the dot colors.
    expect(
      out.allColors,
      'old accent-4 blue rgba(108,145,194,0.7) must not appear in any aging dot',
    ).not.toContain(out.OLD_BLUE);

    // NON-VACUITY: the fixture must have at least one mid-band dot to test.
    expect(
      out.midBandCount,
      'no p50–p85 band dots found — fixture must have WIP items in the mid band',
    ).toBeGreaterThan(0);

    // Every mid-band dot uses the new --p70 yellow-green.
    for (const c of out.midColors) {
      expect(
        c,
        `mid-band dot should be --p70 yellow-green rgba(168,200,120,0.7), got ${c}`,
      ).toBe(out.NEW_GREEN);
    }
  });

  test('clicking a mid-band aging dot: detail chip is yellow-green, not accent-4 blue', async ({ page }) => {
    await loadDashboard(page, SHOWCASE_CSV);
    await buildAllCharts(page);

    await page.evaluate(() => { state.activeTab = 'risk'; applyActiveTab(); });
    await buildAllCharts(page);

    // Find the first mid-band dot (p50 ≤ y < p85, not estimated).
    const target = await page.evaluate(() => {
      const chart = state.charts.aging;
      if (!chart) return null;
      const ds = chart.data.datasets[0];
      const pts: any[] = ds.data;
      const { p50, p85 } = (state._agingBands as { p50: number | null; p85: number | null }) || {};
      if (p50 == null) return null;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (!p.estimated && p.y >= p50 && (p85 == null || p.y < p85)) {
          return { index: i, key: p.key as string };
        }
      }
      return null;
    });

    expect(
      target,
      'no mid-band aging dot found — fixture must have WIP items in the p50–p85 band',
    ).not.toBeNull();

    // Drive the click via the chart's own onClick handler (same path as a real user click).
    await page.evaluate(({ index }) => {
      const chart = state.charts.aging as AgingChart & { options: Pick<AgingChartConfiguration['options'], 'onClick'> };
      chart.options.onClick({}, [{ datasetIndex: 0, index }], chart);
    }, { index: target!.index });

    const panel = page.locator('#detailPanel.open');
    await expect(panel).toBeVisible();

    // The detail chip for the mid band uses the class "blue" (the CSS selector);
    // its VISUAL colour must now be the --p70 yellow-green family, not --accent-4.
    const chip = panel.locator('.detail-age-band.blue');
    await expect(chip).toBeVisible();

    // computed background-color: must NOT match the old accent-4 rgb(108,145,194);
    // MUST match the new --p70 rgb(168,200,120).
    const chipBg = await chip.evaluate((el: Element) => getComputedStyle(el).backgroundColor);
    expect(chipBg, `chip background should be p70 yellow-green, got "${chipBg}"`).not.toMatch(/108.*145.*194/);
    expect(chipBg, `chip background should be p70 yellow-green, got "${chipBg}"`).toMatch(/168.*200.*120/);

    // computed color: must NOT be --accent-4 (rgb 108,145,194); should contain the
    // --p70 family channel values (dark mode: rgb(168,200,120); light: rgb(88,112,38)
    // — either way, NOT the accent-4 blue).
    const chipColor = await chip.evaluate((el: Element) => getComputedStyle(el).color);
    expect(chipColor, `chip text color should be --p70, not --accent-4, got "${chipColor}"`).not.toMatch(/108.*145.*194/);
  });

  // The aging chart's short help routes to the Coach guide that carries the full
  // textual band legend. When the mid-band dot fill moved off To-Do blue, that
  // durable legend had to move with it or Coach would name a colour the user no
  // longer sees on the chart.
  // Mutation-proof: revert the legend word to "blue" → the no-"blue" assertion fails.
  test('the aging chart Coach guide names the mid band by its rendered hue, not "blue"', async ({ page }) => {
    await loadDashboard(page, SHOWCASE_CSV);
    await page.locator('.tab-strip button[data-tab="risk"]').click();

    const btn = page.locator('.info-btn[aria-label="How to read the Aging Work in Progress chart"]');
    expect(await btn.getAttribute('data-tip-html')).toBeNull();
    await expect(btn).toHaveAttribute('data-coach-guide', 'aging-wip');
    await expect(btn).toHaveAttribute('data-coach-link', 'How to read Aging WIP → Coach');

    await btn.click();
    const action = page.locator('#tooltipPopover .tt-coach-link');
    await expect(action).toHaveText('How to read Aging WIP → Coach');
    await action.click();

    const guide = page.locator('.coach-guide[data-coach-guide-id="aging-wip"]');
    await expect(guide).toBeVisible();
    await expect(page.locator('#coachReadingPane')).toBeFocused();
    await expect(guide).toContainText('green below the 50th percentile');
    await expect(guide).toContainText('yellow-green from the 50th to below the 85th');
    await expect(guide).toContainText('amber at or above the 85th');
    await expect(guide).toContainText('red at or above the 95th');
    await expect(guide, 'mid-band legend word must not be the stale "blue"').not.toContainText('blue');
  });
});
