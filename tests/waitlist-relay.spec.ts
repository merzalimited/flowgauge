import { test, expect } from '@playwright/test';
import worker from '../workers/waitlist-relay.js';

test('Retired waitlist rejects signup without forwarding', async () => {
  const relay: {
    fetch(request: Request, env: { MAILERLITE_TOKEN: string }): Response | Promise<Response>;
  } = worker;
  const body = JSON.stringify({ email: 'subscriber@example.invalid' });
  const cases = [
    { name: 'demo signup', origin: 'https://app.flowgauge.app', method: 'POST', body },
    { name: 'promo signup', origin: 'https://flowgauge.app', method: 'POST', body },
    { name: 'malformed signup', origin: 'https://flowgauge.app', method: 'POST', body: '{' },
    { name: 'promo preflight', origin: 'https://flowgauge.app', method: 'OPTIONS' },
  ];
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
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

      const response = await relay.fetch(request, { MAILERLITE_TOKEN: 'test-token' });
      expect.soft(response.status, input.name).toBe(410);
      expect.soft(jsonReads, input.name).toBe(0);
      expect.soft(request.bodyUsed, input.name).toBe(false);
    }
    expect(upstreamCalls).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
