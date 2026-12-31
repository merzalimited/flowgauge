import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';

// Evaluate the complete relay module so quoted comments cannot masquerade as live entries.
async function workerLists(source) {
  const module = await import('data:text/javascript;base64,' + Buffer.from(
    source + '\nexport { ALLOWED_EVENTS, ALLOWED_CHANNELS };',
  ).toString('base64'));
  return {
    events: [...module.ALLOWED_EVENTS],
    channels: [...module.ALLOWED_CHANNELS],
    worker: module.default,
  };
}

const relayLists = () => workerLists(readFileSync(resolve('workers', 'events-relay.js'), 'utf8'));

// The page's lists, from evaluating its analytics source rather than searching the text.
function pageLists() {
  return structuredClone(loadPage(pageSource(['02b-analytics']), ['events: [...ANALYTICS_EVENTS]', 'channels: [...ANALYTICS_CHANNELS]'],
    { IS_DESKTOP: false, location: { search: '', hostname: '' }, URLSearchParams }).page);
}

const EVENTS_ENDPOINT = 'https://flowgauge-events.zain-gulel.workers.dev';

test('comment-only relay entries are absent from executable allowlists', async () => {
  const lists = await workerLists(`
    const ALLOWED_EVENTS = new Set([
      'sample_loaded', /* 'csv_uploaded' */ 'forecast_engaged',
    ]);
    const ALLOWED_CHANNELS = new Set([
      'li', // 'owner'
    ]);
    export default {};
  `);
  assert.deepStrictEqual(lists.events, ['sample_loaded', 'forecast_engaged']);
  assert.deepStrictEqual(lists.channels, ['li']);
});

test('analytics events match the approved page source and relay contract', async () => {
  const approved = ['sample_loaded', 'forecast_engaged'];
  const { events, worker } = await relayLists();
  assert.deepStrictEqual(events.sort(), [...approved].sort());
  assert.deepStrictEqual(pageLists().events.sort(), [...approved].sort());

  for (const event of [...approved, 'csv_uploaded', 'unapproved_event']) {
    const writes = [];
    const response = await worker.fetch(new Request(EVENTS_ENDPOINT, {
      method: 'POST', headers: { Origin: 'https://app.flowgauge.app' }, body: event,
    }), { EVENTS: { writeDataPoint: (point) => writes.push(point) } });
    const allowed = approved.includes(event);
    assert.equal(response.status, allowed ? 204 : 400, event);
    assert.deepStrictEqual(writes, allowed ? [{ blobs: [event, ''], indexes: [event] }] : [], event);
  }
});

test('analytics channels match the approved page source and relay contract', async () => {
  const approved = [
    'li', 'x', 'rkanban', 'rjira', 'ragile', 'atlassian',
    'prokanban', 'hn', 'alternativeto', 'saashub', 'dm', 'yt', 'owner',
  ];
  const { channels, worker } = await relayLists();
  assert.deepStrictEqual(channels.sort(), [...approved].sort());
  const pageChannels = pageLists().channels;
  assert.deepStrictEqual(pageChannels.sort(), [...approved].sort());
  assert.ok(pageChannels.includes('li'), 'both privacy surfaces cite `li` as their example channel');
  assert.ok(pageChannels.includes('owner'), 'the reserved self-exclusion value "owner" must be on the allowlist');
  // Lowercase words cannot contain wire separators or per-visit punctuation; the closed
  // approved list remains the boundary that prevents arbitrary identifiers.
  for (const value of [...pageChannels, ...channels]) {
    assert.match(value, /^[a-z]+$/, `channel "${value}" must be a bare lowercase word`);
  }

  for (const channel of [...approved, 'evil']) {
    const writes = [];
    const response = await worker.fetch(new Request(EVENTS_ENDPOINT, {
      method: 'POST', headers: { Origin: 'https://app.flowgauge.app' },
      body: 'sample_loaded ' + channel,
    }), { EVENTS: { writeDataPoint: (point) => writes.push(point) } });
    assert.equal(response.status, 204, channel);
    assert.deepStrictEqual(writes, [{
      blobs: ['sample_loaded', channel === 'evil' ? '' : channel], indexes: ['sample_loaded'],
    }], channel);
  }
});

// The `li` and `owner` checks and Worker writes above anchor these published privacy promises.
test('both privacy surfaces disclose the channel marker, its reserved value and that the app never stores it', () => {
  const mentions = {
    'src/shell/03-shell.html': '<code>owner</code>',
    'docs/PRIVACY.md': '`owner`',
  };
  for (const [surface, token] of Object.entries(mentions)) {
    const text = readFileSync(resolve(surface), 'utf8');
    assert.ok(text.includes('?ref='), `${surface} must name the marker the page reads`);
    assert.ok(text.includes('the app never stores it'), `${surface} must say the app does not keep it`);
    assert.ok(text.includes('not who used it'), `${surface} must not claim it identifies the visitor`);
    assert.ok(text.includes(token), `${surface} must name the reserved value while the page can send it`);
    assert.ok(text.includes('our own testing'), `${surface} must say what the reserved value is for`);
  }
});
