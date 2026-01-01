import { test, expect, Page } from '@playwright/test';
import path from 'path';
import { INDEX_HTML } from './_helpers';

// TIMEZONE-SHIFT ADVISORY.
//
// The ambient browser timezone IS the detector's second input (alongside the raw cell
// string) and is exactly the quantity under measurement, so it must be pinned for every
// test in this file — never inherited from the CI runner's UTC default. The detector's
// hand-built cases are pinned in scripts/lib/timezone-shift-advisory.test.mjs.
test.use({ timezoneId: 'Pacific/Auckland' });

const fx = (name: string) => path.resolve(__dirname, '..', 'fixtures', name);

async function loadFresh(page: Page, fixture: string) {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
  await page.locator('#fileInput').setInputFiles(fixture);
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

test.describe('timezone-shift — wiring (fixtures/jira_offset_timestamps.csv)', () => {
  // Golden values hand-computed independently from the fixture bytes (not captured from
  // the detector): 11 offset-bearing cells across the 3 rows (Created, Status Category
  // Changed, Resolved where present, Status Transition.date), of which 6 cross a day
  // boundary in Pacific/Auckland — the +0300 stamps at local hour >= 15:00.
  test('detectTimezoneShift returns the hand-computed {shifted, offsetCells} on the real fixture', async ({ page }) => {
    await loadFresh(page, fx('jira_offset_timestamps.csv'));
    const r = await page.evaluate(() => detectTimezoneShift(state.rawRows));
    expect(r).toEqual({ shifted: 6, offsetCells: 11 });
  });

  test('the advisory is reachable through the tray seam', async ({ page }) => {
    await loadFresh(page, fx('jira_offset_timestamps.csv'));
    const advisories = await page.evaluate(() => getActiveAdvisories());
    const tz = advisories.find(a => a.id === 'timezone-shift');
    expect(tz).toBeTruthy();
    expect(tz!.label).toBe('Some dates land on a different day in your timezone');
  });
});

// Review finding: this entry must gate on header-recognition exactly like its `date-parse`
// sibling. When the headers weren't recognised nothing is day-bucketed, so claiming the day
// edges are off is noise on a board that computed nothing.
test.describe('timezone-shift — suppressed under header-recognition', () => {
  test('an unrecognised-header export does not fire, even carrying a shifting offset cell', async ({ page }) => {
    await loadFresh(page, fx('jira_localized_headers.csv'));
    const r = await page.evaluate(() => {
      // Inject a cell that DOES cross a day boundary in Auckland. Rebind rather than push:
      // the registry memoises on state.rawRows by identity, so a mutation in place would be
      // served the pre-injection value and this test would prove nothing.
      state.rawRows = [...state.rawRows, { Erstellt: '2025-05-28T23:30:00.000+0300' }];
      return {
        headerRecognitionFired: computeAdvisory('header-recognition') !== null,
        bare: detectTimezoneShift(state.rawRows),
        gated: computeAdvisory('timezone-shift'),
      };
    });
    expect(r.headerRecognitionFired).toBe(true);
    expect(r.bare).toEqual({ shifted: 1, offsetCells: 1 });   // the input WOULD fire on its own...
    expect(r.gated).toBeNull();                               // ...but header-recognition owns this file
  });
});
