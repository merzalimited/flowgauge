import { test, expect, type Page } from '@playwright/test';
import { INDEX_HTML, stubDesktopRuntime, expectConnectCardReachable } from './_helpers';

// THE STOREFRONT'S "CONNECT A SOURCE" CARD IN A SHORT WINDOW, BEHIND A CLASSIC SCROLLBAR. The
// connect row floats the card over the ghost chart only while the room below the hero can hold it, which
// connect-source-card.spec.ts proves at the default window's 892px of page. Below that the row joins the
// flow at the card's natural height and the page scrolls as one, so the card never sits in a nested scroll
// box shorter than itself; the ghost chart stays pinned to the drop zone's floor behind it. Heights: 572
// is the minimum 900×600 window less the macOS title bar (the same convention as 892 for 920), and 760
// proves the whole short range is covered. The page scrollbar is shown (a launch option must be
// top-level) and forced present at every height with `overflow-y: scroll`. The bar is the shell's
// themed one, 24px wide on every Chromium and WebKit webview, so every test meets the real gutter beside
// the card. The opener asserts the 24px so the construction cannot silently lapse. The web build has no card, so its
// storefront is unchanged at every height.

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function openDesktopStorefront(page: Page, height: number) {
  await stubDesktopRuntime(page);
  await page.setViewportSize({ width: 900, height });
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.addStyleTag({
    content: ':root { overflow-y: scroll; }',
  });
  expect(await page.evaluate(() => window.innerWidth - document.documentElement.clientWidth),
    'the themed page scrollbar is 24px').toBe(24);
}

for (const source of [
  { tab: 'Jira', panel: '#liveConnectPanel' },
  { tab: 'GitHub', panel: '#githubConnectPanel' },
  { tab: 'Usage', panel: '#usageFilePanel' },
]) {
  for (const height of [572, 760]) {
    test(`at 900×${height} with ${source.tab} picked behind a classic scrollbar, every control of the card is reachable with no nested scroll box`, async ({ page }) => {
      // Mutation: apply the tall absolute/capped row at every height, so the short window clips the card inside a nested scroll box.
      await openDesktopStorefront(page, height);
      await page.getByRole('tab', { name: source.tab }).click();
      await expect(page.locator(`#connectSourceCard ${source.panel}`)).toBeVisible();
      await expectConnectCardReachable(page);
    });
  }
}

test('in a short window the ghost chart sits behind the card, not below it', async ({ page }) => {
  // Mutation: remove the default desktop chart-position rule, so the chart falls in flow below the card.
  await openDesktopStorefront(page, 572);
  await page.getByRole('tab', { name: 'Jira' }).click();
  await expect(page.locator('#connectSourceCard #liveConnectPanel')).toBeVisible();
  const result = await page.evaluate(() => {
    const card = document.getElementById('connectSourceCard')!;
    const chart = document.querySelector('.empty-state-chart')!;
    const zone = document.getElementById('emptyState')!;
    const c = card.getBoundingClientRect();
    const g = chart.getBoundingClientRect();
    const z = zone.getBoundingClientRect();
    const x = Math.max(c.left, g.left) + 20;
    const docY = window.scrollY + (Math.max(c.top, g.top) + c.bottom) / 2;
    window.scrollTo(0, docY - window.innerHeight / 2);
    const hit = document.elementFromPoint(x, docY - window.scrollY);
    return {
      chartTop: g.top, chartBottom: g.bottom, cardBottom: c.bottom, zoneBottom: z.bottom,
      hitInCard: !!hit && card.contains(hit),
    };
  });
  expect(result.chartTop, 'the chart starts above the card bottom').toBeLessThan(result.cardBottom);
  expect(result.chartBottom, 'the chart reaches the card bottom').toBeGreaterThanOrEqual(result.cardBottom);
  expect(result.chartBottom, 'the chart stays inside the drop zone').toBeLessThanOrEqual(result.zoneBottom);
  expect(result.hitInCard, 'where the two overlap, the card is on top').toBe(true);
});

test('the web build is unaffected: no connect card, and the ghost chart stays in flow at 900×572', async ({ page }) => {
  // Mutation: drop `:has(#liveConnectStack)` from the drop-zone and chart selectors and the web chart leaves the flow.
  await page.setViewportSize({ width: 900, height: 572 });
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await expect(page.locator('#emptyState')).toBeVisible();
  await expect(page.locator('#liveConnectStack')).toHaveCount(0);
  await expect(page.locator('.empty-state-chart')).toHaveCSS('position', 'static');
  await expect(page.locator('#emptyState')).toHaveCSS('flex-grow', '1');
  await expect(page.locator('#emptyState')).toHaveCSS('flex-shrink', '1');
});
