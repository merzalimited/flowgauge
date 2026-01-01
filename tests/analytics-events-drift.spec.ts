import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import path from 'path';
import { serveRepoOverHttp } from './_helpers';

const root = process.cwd();

// Evaluate the complete relay module so quoted comments cannot masquerade as live entries.
async function workerLists(source: string): Promise<{ events: string[]; channels: string[]; worker: any }> {
  const module = await import('data:text/javascript;base64,' + Buffer.from(
    source + '\nexport { ALLOWED_EVENTS, ALLOWED_CHANNELS };',
  ).toString('base64'));
  return {
    events: [...module.ALLOWED_EVENTS],
    channels: [...module.ALLOWED_CHANNELS],
    worker: module.default,
  };
}

test('comment-only relay entries are absent from executable allowlists', async () => {
  const lists = await workerLists(`
    const ALLOWED_EVENTS = new Set([
      'csv_uploaded', /* 'sample_loaded' */ 'forecast_engaged',
    ]);
    const ALLOWED_CHANNELS = new Set([
      'li', // 'owner'
    ]);
    export default {};
  `);
  expect(lists.events).toEqual(['csv_uploaded', 'forecast_engaged']);
  expect(lists.channels).toEqual(['li']);
});

// The live host, where the page's analytics gate opens; serveRepoOverHttp keeps every beacon local.
const APP_ORIGIN = 'http://app.flowgauge.app';
const APP_PAGE = APP_ORIGIN + '/index.html';
const EVENTS_ENDPOINT = 'https://flowgauge-events.zain-gulel.workers.dev';

test('analytics events match the approved executable page and relay contract', async ({ page }) => {
  const approved = ['csv_uploaded', 'sample_loaded', 'forecast_engaged'];
  const { events, worker } = await workerLists(readFileSync(path.join(root, 'workers/events-relay.js'), 'utf8'));
  expect(events.sort()).toEqual([...approved].sort());

  await serveRepoOverHttp(page, APP_ORIGIN);
  await page.goto(APP_PAGE);
  const pageEvents = await page.evaluate(() => [...eval('ANALYTICS_EVENTS')] as string[]);
  expect(pageEvents.sort()).toEqual([...approved].sort());
  await page.evaluate((names) => {
    for (const name of names) eval('trackEvent')(name);
  }, [...approved, 'unapproved_event']);
  expect(await page.evaluate(() => (window as any).__sentBeacons)).toEqual(
    approved.map((body) => ({ url: EVENTS_ENDPOINT, body })),
  );

  for (const event of [...approved, 'unapproved_event']) {
    const writes: unknown[] = [];
    const response = await worker.fetch(new Request(EVENTS_ENDPOINT, {
      method: 'POST', headers: { Origin: 'https://app.flowgauge.app' }, body: event,
    }), { EVENTS: { writeDataPoint: (point: unknown) => writes.push(point) } });
    expect(response.status, event).toBe(event === 'unapproved_event' ? 400 : 204);
    expect(writes, event).toEqual(event === 'unapproved_event' ? [] : [{ blobs: [event, ''], indexes: [event] }]);
  }
});

test('analytics channels match the approved executable page and relay contract and disclosures', async ({ page }) => {
  const approved = [
    'li', 'x', 'rkanban', 'rjira', 'ragile', 'atlassian',
    'prokanban', 'hn', 'alternativeto', 'saashub', 'dm', 'yt', 'owner',
  ];
  const { channels, worker } = await workerLists(readFileSync(path.join(root, 'workers/events-relay.js'), 'utf8'));
  expect(channels.sort()).toEqual([...approved].sort());
  await serveRepoOverHttp(page, APP_ORIGIN);

  for (const channel of [...approved, 'evil']) {
    await page.goto(APP_PAGE + '?ref=' + encodeURIComponent(channel));
    if (channel === 'li') {
      const pageChannels = await page.evaluate(() => [...eval('ANALYTICS_CHANNELS')] as string[]);
      expect(pageChannels.sort()).toEqual([...approved].sort());
      expect(pageChannels, 'both privacy surfaces cite `li` as their example channel').toContain('li');
      expect(pageChannels, 'the reserved self-exclusion value "owner" must be on the allowlist').toContain('owner');
      // Lowercase words cannot contain wire separators or per-visit punctuation; the closed
      // approved list remains the boundary that prevents arbitrary identifiers.
      for (const value of [...pageChannels, ...channels]) {
        expect(value, `channel "${value}" must be a bare lowercase word`).toMatch(/^[a-z]+$/);
      }
    }
    await page.evaluate(() => eval('trackEvent')( 'csv_uploaded'));
    const body = channel === 'evil' ? 'csv_uploaded' : 'csv_uploaded ' + channel;
    expect(await page.evaluate(() => (window as any).__sentBeacons), channel).toEqual([
      { url: EVENTS_ENDPOINT, body },
    ]);

    const writes: unknown[] = [];
    const response = await worker.fetch(new Request(EVENTS_ENDPOINT, {
      method: 'POST', headers: { Origin: 'https://app.flowgauge.app' },
      body: 'csv_uploaded ' + channel,
    }), { EVENTS: { writeDataPoint: (point: unknown) => writes.push(point) } });
    expect(response.status, channel).toBe(204);
    expect(writes, channel).toEqual([{
      blobs: ['csv_uploaded', channel === 'evil' ? '' : channel], indexes: ['csv_uploaded'],
    }]);
  }

  // Successful `li` and `owner` emissions above anchor these published privacy promises.
  const mentions: Record<string, string> = {
    'src/shell/03-shell.html': '<code>owner</code>',
    'docs/PRIVACY.md': '`owner`',
  };
  for (const [surface, token] of Object.entries(mentions)) {
    const text = readFileSync(path.join(root, surface), 'utf8');
    expect(text, `${surface} must name the marker the page reads`).toContain('?ref=');
    expect(text, `${surface} must say the app does not keep it`).toContain('the app never stores it');
    expect(text, `${surface} must not claim it identifies the visitor`).toContain('not who used it');
    expect(text, `${surface} must name the reserved value while the page can send it`).toContain(token);
    expect(text, `${surface} must say what the reserved value is for`).toContain('our own testing');
  }
});
