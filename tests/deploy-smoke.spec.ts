import { test, expect } from '@playwright/test';
import { INDEX_HTML, SHOWCASE_CSV, buildAllCharts, loadForecast, setMcItems } from './_helpers';

// DEPLOY SMOKE — the deploy job runs this spec plus offline-self-contained and
// hosted-demo-storefront against the staged (MINIFIED) page and the staged
// sample file before publishing. The full
// suite already ran against a minified build at PR time ("build
// once, test what ships"), so this is the belt-and-braces render check for
// catastrophic build breakage — kept deliberately small. It also runs as part
// of the normal chromium suite (that's fine, it's fast).

test.describe('Deploy smoke', () => {
  test('loads the sample board and renders the dashboard', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles(SHOWCASE_CSV);

    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 15_000 });
    await buildAllCharts(page);
    const canvases = await page.locator('#dashboardContent canvas').count();
    expect(canvases).toBeGreaterThan(0);

    const r = await page.evaluate(() => {
      const rows = state.rows;
      const validCreated = rows.filter((x: any) => x.created instanceof Date && !isNaN(x.created.getTime())).length;
      const validResolved = rows.filter((x: any) => x.resolved instanceof Date && !isNaN(x.resolved.getTime())).length;
      return { total: rows.length, validCreated, validResolved };
    });

    expect(r.total).toBeGreaterThan(0);
    expect(r.validCreated).toBeGreaterThanOrEqual(Math.floor(r.total * 0.9));
    expect(r.validResolved).toBeGreaterThan(0);
  });

  test('forecast input interaction re-renders', async ({ page }) => {
    // Seed Math.random before load (repo convention — see scripts/lib/monte-carlo.test.mjs):
    // the MC engine is otherwise unseeded, and the before/after inequality below
    // must hold deterministically, not distributionally.
    await page.addInitScript(() => {
      let s = 1234567;
      Math.random = () => { s = (s * 48271) % 2147483647; return (s - 1) / 2147483646; };
    });
    await loadForecast(page, SHOWCASE_CSV);

    // Default #mcItems scope is "20" — the forecast is already computed.
    const before = await page.evaluate(() =>
      document.querySelector('#mcWhen .mc-result-row.p85 .mc-num')!.textContent
    );
    expect(before).toBeTruthy();

    // A real event handler, surviving minification: change the scope and
    // confirm the forecast re-renders with a new number, not a static page.
    await setMcItems(page, '5');

    const after = await page.evaluate(() =>
      document.querySelector('#mcWhen .mc-result-row.p85 .mc-num')!.textContent
    );
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
  });
});
