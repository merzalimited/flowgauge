import { test, expect } from '@playwright/test';
import { serveRepoOverHttp } from './_helpers';

// The page's lists, the Worker side of these contracts and both disclosure surfaces are checked in
// scripts/lib/analytics-events-drift.test.mjs.

// The live host, where the page's analytics gate opens; serveRepoOverHttp keeps every beacon local.
const APP_ORIGIN = 'http://app.flowgauge.app';
const APP_PAGE = APP_ORIGIN + '/index.html';
const EVENTS_ENDPOINT = 'https://flowgauge-events.zain-gulel.workers.dev';

test('the page sends only the approved analytics events', async ({ page }) => {
  const approved = ['sample_loaded', 'forecast_engaged'];
  await serveRepoOverHttp(page, APP_ORIGIN);
  await page.goto(APP_PAGE);
  await page.evaluate((names) => {
    for (const name of names) eval('trackEvent')(name);
  }, [...approved, 'csv_uploaded', 'unapproved_event']);
  expect(await page.evaluate(() => (window as any).__sentBeacons)).toEqual(
    approved.map((body) => ({ url: EVENTS_ENDPOINT, body })),
  );
});

test('the page sends only the approved analytics channels', async ({ page }) => {
  const approved = [
    'li', 'x', 'rkanban', 'rjira', 'ragile', 'atlassian',
    'prokanban', 'hn', 'alternativeto', 'saashub', 'dm', 'yt', 'owner',
  ];
  await serveRepoOverHttp(page, APP_ORIGIN);

  for (const channel of [...approved, 'evil']) {
    await page.goto(APP_PAGE + '?ref=' + encodeURIComponent(channel));
    await page.evaluate(() => eval('trackEvent')( 'sample_loaded'));
    const body = channel === 'evil' ? 'sample_loaded' : 'sample_loaded ' + channel;
    expect(await page.evaluate(() => (window as any).__sentBeacons), channel).toEqual([
      { url: EVENTS_ENDPOINT, body },
    ]);
  }
});
