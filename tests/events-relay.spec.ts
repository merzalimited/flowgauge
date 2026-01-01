import { test, expect } from '@playwright/test';
// plain ESM Worker module, no .d.ts; esbuild resolves it at runtime.
import worker from '../workers/events-relay.js';

// The events relay is a separate Cloudflare artifact (not
// part of index.html), so these run in Node against its exported fetch handler directly — no
// browser. The Worker only touches request.method / request.headers.get(...) / request.text()
// and the global Response, so a minimal request stub fully exercises it.
//
// Defects guarded (each test is mutation-proven against the pre-fix code):
//   • no body-size cap before buffering: an oversized Content-Length must be rejected 413
//     BEFORE request.text() is read (and before any dataset write).
//   • unguarded limiter await fails CLOSED: a rejected EVENTS_RATE_LIMITER.limit() promise
//     must fail OPEN (proceed un-limited), not throw out of fetch().
//   • a missing EVENTS binding silently returned 204 (success) while dropping every event.
//     Fail loud instead (500).

const ALLOWED = 'https://app.flowgauge.app';   // the only allowlisted origin for this Worker
const VALID_EVENT = 'csv_uploaded';            // one of ALLOWED_EVENTS

// Minimal request stub: the handler reads method, the Origin + CF-Connecting-IP + Content-Length
// headers, and text().
function mkReq({ method = 'POST', origin, body, ip, contentLength }: { method?: string; origin?: string | null; body?: string; ip?: string; contentLength?: string }) {
  const m: Record<string, string> = {};
  if (origin !== undefined && origin !== null) m['origin'] = origin;
  if (ip !== undefined) m['cf-connecting-ip'] = ip;
  if (contentLength !== undefined) m['content-length'] = contentLength;
  return {
    method,
    headers: { get: (k: string) => (k.toLowerCase() in m ? m[k.toLowerCase()] : null) },
    text: async () => { if (body === undefined) throw new Error('no body'); return body; },
  } as any;
}

// Env with a stubbed dataset-write binding + call tracker, so a test can assert the write did
// (or did not) happen.
function envWithDataset(rateLimiter?: any) {
  const writes: Array<{ blobs: string[]; indexes: string[] }> = [];
  const env: any = { EVENTS: { writeDataPoint: (dp: any) => writes.push(dp) } };
  if (rateLimiter) env.EVENTS_RATE_LIMITER = rateLimiter;
  return { env, writes };
}

test.describe('body-size cap + limiter fail-open', () => {
  test('an oversized Content-Length is rejected 413 BEFORE the body is read (no dataset write)', async () => {
    // Pre-fix the worker has no size check at all and would proceed straight to request.text()
    // (and, with a valid event body, on to the dataset write).
    const { env, writes } = envWithDataset();
    const res = await worker.fetch(
      mkReq({ origin: ALLOWED, contentLength: String(2 * 1024 * 1024), body: VALID_EVENT }),
      env
    );
    expect(res.status).toBe(413);
    // Load-bearing: the oversized body must never reach the dataset write.
    expect(writes).toHaveLength(0);
  });

  test('a limiter fault (rejected promise) fails OPEN — event still recorded, not 429/crash', async () => {
    // Precondition/contrast: a NON-throwing limiter returning {success:false} DOES yield 429,
    // proving the limiter path is actually live (not just skipped).
    const blocked = envWithDataset({ limit: async () => ({ success: false }) });
    const blockedRes = await worker.fetch(
      mkReq({ origin: ALLOWED, ip: '203.0.113.7', body: VALID_EVENT }),
      blocked.env
    );
    expect(blockedRes.status).toBe(429);
    expect(blocked.writes).toHaveLength(0);

    // Pre-fix the unguarded `await ... .limit()` rejection propagates out of fetch() and this
    // await itself throws — the assertions below never run.
    const faulted = envWithDataset({ limit: async () => { throw new Error('limiter down'); } });
    const res = await worker.fetch(
      mkReq({ origin: ALLOWED, ip: '203.0.113.7', body: VALID_EVENT }),
      faulted.env
    );
    expect(res.status).toBe(204);               // proceeded past the faulted limiter, not blocked
    expect(faulted.writes).toHaveLength(1);      // the event WAS recorded — not rate_limited/crashed
    expect(faulted.writes[0]).toEqual({ blobs: [VALID_EVENT, ''], indexes: [VALID_EVENT] });
  });
});

test.describe('missing EVENTS binding fails loud, not silently 204', () => {
  test('EVENTS binding absent → 500, no silent success', async () => {
    // Pre-fix the write was `if (env.EVENTS) { ... }` with an unconditional 204 return — a
    // dashboard-editor deploy that forgot to wire the EVENTS binding would silently drop every
    // event while reporting success to the page.
    const res = await worker.fetch(mkReq({ origin: ALLOWED, body: VALID_EVENT }), {});
    expect(res.status).toBe(500);
  });

  test('EVENTS binding present → 204, event recorded (contrast — the guard does not over-fire)', async () => {
    const { env, writes } = envWithDataset();
    const res = await worker.fetch(mkReq({ origin: ALLOWED, body: VALID_EVENT }), env);
    expect(res.status).toBe(204);
    expect(writes).toEqual([{ blobs: [VALID_EVENT, ''], indexes: [VALID_EVENT] }]);
  });
});

// The optional channel label. The body gains a second token after ONE space (exactly
// U+0020 — a tab or newline separator is not a separator here, it makes the whole body one
// unrecognised token and 400s):
// `"<event> <channel>"`, where the channel names one of OUR OWN marketing links (the `?ref=`
// marker the page read out of its URL) and never anything about the visitor. The closed
// allowlist is what keeps it that way: the token arrives from an address bar, where anyone can
// type anything, so a value that is not one of ours is DROPPED rather than recorded.
//
// The asymmetry between the two rejection paths is deliberate and load-bearing:
//   • an unrecognised CHANNEL degrades to '' and the event is STILL recorded — a mislabelled
//     link must never cost us the activation count itself;
//   • a malformed BODY (three tokens) is rejected outright, because that is not a shape the
//     page can produce and it is the shape a probe would use to smuggle free text.
// The channel goes in a blob and NEVER in `indexes`: Analytics Engine takes exactly one index
// per data point, and a second one makes the write silently not record.
test.describe('the optional channel label', () => {
  test('an off-allowlist channel never reaches the dataset, and the event still records', async () => {
    // THE privacy claim of this change. `evil` stands for any free text an address bar can
    // carry. Mutation: write `parts[1]` without the ALLOWED_CHANNELS check → 'evil' lands in
    // blob2 → red.
    const { env, writes } = envWithDataset();
    const res = await worker.fetch(mkReq({ origin: ALLOWED, body: `${VALID_EVENT} evil` }), env);
    expect(res.status).toBe(204);
    expect(writes).toEqual([{ blobs: [VALID_EVENT, ''], indexes: [VALID_EVENT] }]);
  });

  test('an allowlisted channel is recorded alongside the event name', async () => {
    const { env, writes } = envWithDataset();
    const res = await worker.fetch(mkReq({ origin: ALLOWED, body: `${VALID_EVENT} li` }), env);
    expect(res.status).toBe(204);
    expect(writes).toEqual([{ blobs: [VALID_EVENT, 'li'], indexes: [VALID_EVENT] }]);
  });

  test('a bare event name — the shape a cached page keeps sending — still records', async () => {
    // Backward compatibility in the direction that actually happens: this Worker deploys BEFORE
    // the labelled page ships, so every live beacon is one-token for a while, and a browser
    // holding the old page keeps sending one token long after. Mutation: require two parts → red.
    const { env, writes } = envWithDataset();
    const res = await worker.fetch(mkReq({ origin: ALLOWED, body: VALID_EVENT }), env);
    expect(res.status).toBe(204);
    expect(writes).toEqual([{ blobs: [VALID_EVENT, ''], indexes: [VALID_EVENT] }]);
  });

  test('a third token is rejected 400 with no write', async () => {
    // The page cannot produce this (channels are /^[a-z]+$/, so no embedded space); it is the
    // free-text smuggling shape. Mutation: drop the parts-length check → 204 → red.
    const { env, writes } = envWithDataset();
    const res = await worker.fetch(mkReq({ origin: ALLOWED, body: `${VALID_EVENT} li extra` }), env);
    expect(res.status).toBe(400);
    expect(writes).toHaveLength(0);
  });

  test('a transposed body is rejected 400 by the event gate, with no write', async () => {
    // Guards the ORDER of the two tokens: `li csv_uploaded` must not be read as event
    // `csv_uploaded`. Note which gate does this — the pre-existing ALLOWED_EVENTS check on
    // parts[0], not the length check — so removing the length check leaves this green.
    // Mutation: read the event from the LAST token instead of the first → 204 → red.
    const { env, writes } = envWithDataset();
    const res = await worker.fetch(mkReq({ origin: ALLOWED, body: `li ${VALID_EVENT}` }), env);
    expect(res.status).toBe(400);
    expect(writes).toHaveLength(0);
  });
});
