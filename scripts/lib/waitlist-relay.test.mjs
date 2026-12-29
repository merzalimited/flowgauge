import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../workers/waitlist-relay.js';

process.env.TZ = 'Europe/London';

test('Retired waitlist rejects signup without forwarding', async () => {
  const body = JSON.stringify({ email: 'subscriber@example.invalid' });
  const cases = [
    { name: 'demo signup', origin: 'https://app.flowgauge.app', method: 'POST', body },
    { name: 'promo signup', origin: 'https://flowgauge.app', method: 'POST', body },
    { name: 'malformed signup', origin: 'https://flowgauge.app', method: 'POST', body: '{' },
    { name: 'promo preflight', origin: 'https://flowgauge.app', method: 'OPTIONS' },
  ];
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  const failures = [];
  globalThis.fetch = async () => {
    upstreamCalls++;
    return new Response(null, { status: 200 });
  };

  try {
    for (const input of cases) {
      const request = new Request('https://waitlist.example.invalid', {
        method: input.method,
        headers: {
          Origin: input.origin,
          'Content-Type': 'application/json',
          'Access-Control-Request-Method': 'POST',
        },
        body: input.body,
      });
      let jsonReads = 0;
      const readJson = request.json.bind(request);
      request.json = () => {
        jsonReads++;
        return readJson();
      };

      const response = await worker.fetch(request, { MAILERLITE_TOKEN: 'test-token' });
      if (response.status !== 410) failures.push(`${input.name}: status ${response.status}`);
      if (jsonReads !== 0) failures.push(`${input.name}: ${jsonReads} JSON reads`);
      if (request.bodyUsed !== false) failures.push(`${input.name}: body used`);
    }
    assert.deepStrictEqual(failures, []);
    assert.equal(upstreamCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
