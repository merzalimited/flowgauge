import { test, expect, type Page, type Route } from '@playwright/test';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { serveRepoOverHttp, ejectToStart, CONSTANT_CSV } from './_helpers';

const DEMO_ORIGIN = 'http://app.flowgauge.app';
const SAMPLE_URL = DEMO_ORIGIN + '/fixtures/jira_demo_showcase.csv';
const RETIRED_RELAY = 'https://flowgauge-waitlist.zain-gulel.workers.dev';
const EVENTS_ENDPOINT = 'https://flowgauge-events.zain-gulel.workers.dev';
const DESKTOP_URL = 'https://flowgauge.app/#desktop-details';

async function openDemo(page: Page) {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  await page.goto(DEMO_ORIGIN);
  await expect(page.locator('#dashboardContent')).toBeVisible();
}

async function reloadDuringHeldOpeningFetch(page: Page, respond: (route: Route) => Promise<void>) {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  await page.goto(DEMO_ORIGIN);
  await page.evaluate((text) => {
    localStorage.setItem(CSV_STORAGE_KEYS.text, text);
    localStorage.setItem(CSV_STORAGE_KEYS.name, 'saved-board.csv');
    localStorage.setItem(CSV_STORAGE_KEYS.ts, new Date().toISOString());
  }, fs.readFileSync(CONSTANT_CSV, 'utf8'));

  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route(SAMPLE_URL, async route => {
    requests++;
    await held;
    await respond(route);
  });
  await page.reload();
  await expect.poll(() => requests).toBe(1);
  await expect(page.locator('#loadSampleBtn')).toBeDisabled();

  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.locator('#fileStatus')).toContainText('saved-board.csv');
  return release;
}

test('hosted demo opens on the sample board with a desktop download and no CSV upload', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const relayRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).origin === RETIRED_RELAY) relayRequests.push(request.url());
  });
  await openDemo(page);

  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  await expect(page.locator('#fileInput')).toHaveCount(0);
  await expect(page.locator('#uploadCsvBtn')).toHaveCount(0);
  await expect(page.locator('#headerUploadBtn')).toHaveCount(0);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    'content',
    'Explore the Flowgauge web demo with a sample team board. The free desktop app connects to Jira and GitHub, imports Jira CSV exports and analyses local Claude Code, Codex and Antigravity usage.',
  );

  const header = page.locator('.sticky-top header');
  const narrowLink = header.getByRole('link', { name: 'Download Desktop', exact: true });
  await expect(narrowLink).toBeInViewport();
  await expect(narrowLink).toHaveAttribute('href', DESKTOP_URL);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

  await page.setViewportSize({ width: 1280, height: 844 });
  const wideLink = header.getByRole('link', { name: 'Download Flowgauge Desktop', exact: true });
  await expect(wideLink).toBeInViewport();
  await expect(wideLink).toHaveAttribute('href', DESKTOP_URL);

  await expect(page.locator('#waitlistToast, #waitlistForm')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /notify me|join the waitlist/i })).toHaveCount(0);
  expect(relayRequests).toEqual([]);
});

test('ejecting the hosted sample offers the desktop app and the sample again', async ({ page }) => {
  await openDemo(page);
  await ejectToStart(page);

  const start = page.locator('#emptyState');
  await expect(start.getByRole('heading', { name: 'See how your team’s work flows' })).toBeVisible();
  const desktopLink = start.getByRole('link', { name: 'Download Flowgauge Desktop', exact: true });
  await expect(desktopLink).toBeVisible();
  await expect(desktopLink).toHaveAttribute('href', DESKTOP_URL);
  await expect(start.locator('.empty-state-ctas > :first-child')).toHaveText('Download Flowgauge Desktop');
  const loadSample = start.getByRole('button', { name: 'Load sample data' });
  const download = (await desktopLink.boundingBox())!;
  const sample = (await loadSample.boundingBox())!;
  const above = download.y + download.height <= sample.y;
  const leftOnSameRow = download.y < sample.y + sample.height && sample.y < download.y + download.height
    && download.x + download.width <= sample.x;
  expect(above || leftOnSameRow, JSON.stringify({ download, sample })).toBe(true);
  await expect(loadSample).toBeFocused();
  await expect(start.getByRole('button', { name: /upload/i })).toHaveCount(0);
  await expect(start.locator('.empty-state-intro')).toContainText(
    'Use Flowgauge Desktop with your own Jira, GitHub, CSV exports and local AI usage. Installers are not published yet, but you can build it from source today.',
  );
  await expect(start.getByRole('link', { name: 'Build Flowgauge from source', exact: true })).toHaveAttribute(
    'href',
    'https://github.com/merzalimited/flowgauge/blob/main/docs/BUILD-FROM-SOURCE.md',
  );

  await loadSample.click();
  await expect(page.locator('#dashboardContent')).toBeVisible();
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
});

test('a CSV dropped on the hosted demo is refused with a pointer to the desktop app', async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    const reads: string[] = [];
    (window as any).__droppedFileReads = reads;
    const count = (name: string, blob: unknown) => {
      if (blob instanceof File && blob.name === 'dropped.csv') reads.push(name);
    };
    for (const name of ['text', 'arrayBuffer', 'stream', 'slice']) {
      const original = (Blob.prototype as any)[name];
      (Blob.prototype as any)[name] = function (this: Blob, ...args: unknown[]) {
        count(name, this);
        return original.apply(this, args);
      };
    }
    for (const name of ['readAsText', 'readAsArrayBuffer', 'readAsDataURL', 'readAsBinaryString']) {
      const original = (FileReader.prototype as any)[name];
      (FileReader.prototype as any)[name] = function (this: FileReader, ...args: unknown[]) {
        count(name, args[0]);
        return original.apply(this, args);
      };
    }
  });

  const drop = await page.evaluate(() => {
    const csv = [
      'Issue key,Summary,Status,Status Category,Resolution,Created,Resolved',
      'TEST-1,Thing,Done,Done,Done,01/Jan/25 9:00 AM,02/Jan/25 9:00 AM',
    ].join('\n');
    const dt = new DataTransfer();
    dt.items.add(new File([csv], 'dropped.csv', { type: 'text/csv' }));
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
    document.dispatchEvent(over);
    const highlighted = document.getElementById('emptyState')!.classList.contains('drag-over');
    const dropped = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
    document.dispatchEvent(dropped);
    return { dragoverPrevented: over.defaultPrevented, highlighted, dropPrevented: dropped.defaultPrevented };
  });

  expect(drop).toEqual({ dragoverPrevented: true, highlighted: false, dropPrevented: true });
  await expect(page.getByRole('alert')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__droppedFileReads)).toEqual([]);
  await expect(page.getByRole('alert').locator('.error-banner-message')).toHaveText(
    'This web demo does not open CSV files. Open your own CSV in Flowgauge Desktop.',
  );
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  expect(await page.evaluate(() => state.currentCsvName)).toBe('sample-team-board.csv');
});

test('the hosted demo counts the sample only when a visitor chooses it', async ({ page }) => {
  await openDemo(page);
  expect(await page.evaluate(() => (window as any).__sentBeacons)).toEqual([]);

  await ejectToStart(page);
  await page.getByRole('button', { name: 'Load sample data' }).click();
  await expect(page.locator('#dashboardContent')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__sentBeacons)).toEqual([
    { url: EVENTS_ENDPOINT, body: 'sample_loaded' },
  ]);
});

test('a dataset reloaded during the opening fetch is kept', async ({ page }) => {
  const release = await reloadDuringHeldOpeningFetch(page, route => route.fallback());
  const loadSample = page.locator('#loadSampleBtn');

  release();
  // The button is re-armed only after the fetched response has been handled.
  await expect(loadSample).toBeEnabled();
  await expect(page.locator('#fileStatus')).toContainText('saved-board.csv');
  expect(await page.evaluate(() => state.currentCsvName)).toBe('saved-board.csv');
  await expect(page.locator('#localPill')).toHaveAttribute(
    'data-icon-tip',
    'This demo opens on a made-up sample board. Nothing is uploaded.',
  );
});

test('a failed opening fetch stays quiet once a dataset is reloaded', async ({ page }) => {
  const release = await reloadDuringHeldOpeningFetch(page, route => route.fulfill({ status: 500, body: 'unavailable' }));
  const loadSample = page.locator('#loadSampleBtn');

  release();
  // The button is re-armed only after the failed response has been handled.
  await expect(loadSample).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('#fileStatus')).toContainText('saved-board.csv');
});

test('a failed opening load leaves the sample and desktop actions', async ({ page }) => {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  const fail = (route: Route) => route.fulfill({ status: 500, body: 'unavailable' });
  await page.route(SAMPLE_URL, fail);
  await page.goto(DEMO_ORIGIN);

  await expect(page.getByRole('alert')).toContainText('Could not load the sample dataset');
  const start = page.locator('#emptyState');
  const loadSample = start.getByRole('button', { name: 'Load sample data' });
  await expect(loadSample).toBeEnabled();
  await expect(start.getByRole('link', { name: 'Download Flowgauge Desktop', exact: true })).toBeVisible();

  await page.unroute(SAMPLE_URL, fail);
  await loadSample.click();
  await expect(page.locator('#dashboardContent')).toBeVisible();
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
});

test('stage settings saved before workflow scoping survive the opening sample', async ({ page }) => {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  // A same-origin page without the app, so storage is seeded once, before the app first loads.
  await page.goto(DEMO_ORIGIN + '/seed-storage');
  await page.evaluate((text) => {
    localStorage.setItem('flowDash.cachedCsv.v1', text);
    localStorage.setItem('flowDash.cachedCsv.name', 'saved-board.csv');
    localStorage.setItem('flowDash.cachedCsv.loadedAt', new Date().toISOString());
    // Detection reads Done as done.
    localStorage.setItem('flowDash.statusCategoryOverrides.v1', JSON.stringify({ Done: { category: 'wait', name: 'Done' } }));
  }, fs.readFileSync(CONSTANT_CSV, 'utf8'));

  await page.goto(DEMO_ORIGIN);
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  await ejectToStart(page);
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.locator('#fileStatus')).toContainText('saved-board.csv');
  expect(await page.evaluate(() => state.statusCategoriesById['Done'])).toBe('wait');
});

test('a stalled opening load ends with an error and a retry', async ({ playwright, launchOptions }) => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/csv', 'Access-Control-Allow-Origin': '*' });
    response.write('Issue key,Summary,Status\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  // This test's own browser: Chromium otherwise refuses the plain-http demo page a request to the loopback server.
  const browser = await playwright.chromium.launch({
    ...launchOptions,
    args: [...(launchOptions.args ?? []), '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'],
  });
  try {
    const page = await browser.newPage();
    const { port } = server.address() as AddressInfo;
    await serveRepoOverHttp(page, DEMO_ORIGIN);
    const stallUrl = `http://127.0.0.1:${port}/sample.csv`;
    const stall = (route: Route) => route.continue({ url: stallUrl });
    await page.route(SAMPLE_URL, stall);
    await page.clock.install();
    // Playwright reports the response under the address the request was sent on to.
    const headers = page.waitForResponse(stallUrl);
    await page.goto(DEMO_ORIGIN);
    expect((await headers).status()).toBe(200);
    const loadSample = page.locator('#loadSampleBtn');
    await expect(loadSample).toBeDisabled();

    await page.clock.runFor(30_000);
    await expect(page.getByRole('alert')).toContainText('Could not load the sample dataset');
    await expect(loadSample).toBeEnabled();

    await page.unroute(SAMPLE_URL, stall);
    await loadSample.click();
    await expect(page.locator('#dashboardContent')).toBeVisible();
    await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});

test('a sample address that answers with a web page reports the sample, not an upload', async ({ page }) => {
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  await page.route(SAMPLE_URL, route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '<meta charset="utf-8">',
      '<title>Flowgauge</title>',
      '</head>',
      '<body>',
      '<p>Not the sample.</p>',
      '</body>',
      '</html>',
    ].join('\n'),
  }));
  await page.goto(DEMO_ORIGIN);

  // The button is re-armed only after the answer has been handled.
  await expect(page.locator('#loadSampleBtn')).toBeEnabled();
  await expect(page.locator('#dashboardContent')).toBeHidden();
  expect(await page.evaluate(() => state.rows)).toEqual([]);
  await expect(page.getByRole('alert')).toContainText('Could not load the sample dataset');
  await expect(page.getByRole('alert')).not.toContainText(/upload/i);
});
