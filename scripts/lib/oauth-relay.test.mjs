import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
// plain ESM Worker module.
import worker from '../../workers/oauth-relay.js';

process.env.TZ = 'Europe/London';

// The OAuth relay holds the Atlassian client secret and redeems tokens on the desktop app's behalf.
// The Worker is a separate Cloudflare artifact (not part of index.html), so these run in Node against
// its exported fetch handler, with stubbed env bindings, a stubbed global fetch for Atlassian, and a
// request stub that offers only method, headers.get and json().
//
// Oracle: Atlassian's 3LO token endpoint documentation and Cloudflare's rate-limit
// binding documentation, never the relay's code. Every response from every test passes through
// call(), which fails the test if the secret appears in a body or header or any console method wrote
// anything other than the expected lines.

const SECRET = 'client-secret-value-that-must-never-leak';
const CLIENT_ID = 'client-id-value';
const TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
const SOURCE_HEADER = 'X-Flowgauge-Rate-Limit-Source';
const IP = '203.0.113.7';

function mkReq({ method = 'POST', body, ip, contentLength } = {}) {
  const m = {};
  if (ip !== undefined) m['cf-connecting-ip'] = ip;
  if (contentLength !== undefined) m['content-length'] = contentLength;
  const state = { jsonReads: 0 };
  const req = {
    method,
    headers: { get: (k) => (k.toLowerCase() in m ? m[k.toLowerCase()] : null) },
    json: async () => {
      state.jsonReads += 1;
      if (body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return body;
    },
  };
  return { req, state };
}

// A limiter stub that records every key it is asked about and answers from `answer`.
function mkLimiter(answer = async () => ({ success: true })) {
  const keys = [];
  const limiter = { limit: async ({ key }) => { keys.push(key); return answer(); } };
  return { limiter, keys };
}

function mkEnv(over = {}) {
  const upstreamLimiter = mkLimiter();
  const perIp = mkLimiter();
  const env = {
    ATLASSIAN_CLIENT_ID: CLIENT_ID,
    ATLASSIAN_CLIENT_SECRET: SECRET,
    OAUTH_RATE_LIMITER: perIp.limiter,
    OAUTH_UPSTREAM_LIMITER: upstreamLimiter.limiter,
    ...over,
  };
  return { env, upstreamLimiter, perIp };
}

const upstreamCalls = [];
let upstreamAnswer;
const realFetch = globalThis.fetch;
const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'];
const realConsole = {};
let consoleCalls = [];

const tokenAnswer = () => new Response('{"access_token":"at","refresh_token":"rt","expires_in":3600}', { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  upstreamCalls.length = 0;
  consoleCalls = [];
  upstreamAnswer = async () => tokenAnswer();
  globalThis.fetch = async (url, init) => {
    upstreamCalls.push({ url: String(url), init });
    return upstreamAnswer();
  };
  for (const name of consoleMethods) {
    realConsole[name] = console[name];
    console[name] = (...args) => { consoleCalls.push([name, ...args]); };
  }
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of consoleMethods) console[name] = realConsole[name];
});

// The one way a test reaches the relay: it fails if the secret is in the response (body or any
// header) or if the relay wrote any console output other than the expected lines.
async function call(req, env, expectedLogs = []) {
  const res = await worker.fetch(req, env);
  const text = await res.text();
  const headerDump = Array.from(res.headers.entries()).map(([k, v]) => `${k}: ${v}`).join('\n');
  assert.ok(!text.includes(SECRET), 'response body must not contain the client secret');
  assert.ok(!headerDump.includes(SECRET), 'response headers must not contain the client secret');
  assert.deepStrictEqual(consoleCalls, expectedLogs, 'the relay must write exactly the expected log lines');
  return { res, text };
}

const authCodeBody = (over = {}) => ({ grant_type: 'authorization_code', code: 'abc', redirect_uri: 'http://127.0.0.1:8123/cb', ...over });
const refreshBody = (over = {}) => ({ grant_type: 'refresh_token', refresh_token: 'rt-in', ...over });

describe('OAuth relay', () => {
  test('a non-POST request is refused 405 before any upstream call', async () => {
    const { env, upstreamLimiter, perIp } = mkEnv();
    for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
      const { req, state } = mkReq({ method, body: refreshBody(), ip: IP });
      const { res } = await call(req, env);
      assert.equal(res.status, 405, method);
      assert.equal(state.jsonReads, 0, method);
    }
    assert.equal(upstreamCalls.length, 0);
    assert.equal(perIp.keys.length, 0);
    assert.equal(upstreamLimiter.keys.length, 0);
  });

  test('an oversized Content-Length is refused 413 before the body is read', async () => {
    const { env, upstreamLimiter, perIp } = mkEnv();
    const { req, state } = mkReq({ body: refreshBody(), ip: IP, contentLength: String(2 * 1024 * 1024) });
    const { res } = await call(req, env);
    assert.equal(res.status, 413);
    assert.equal(state.jsonReads, 0);
    assert.equal(upstreamCalls.length, 0);
    assert.equal(perIp.keys.length, 0);
    assert.equal(upstreamLimiter.keys.length, 0);
  });

  test('a caller over the per-IP limit is refused 429 from the relay', async () => {
    const perIp = mkLimiter(async () => ({ success: false }));
    const { env, upstreamLimiter } = mkEnv({ OAUTH_RATE_LIMITER: perIp.limiter });
    const { req, state } = mkReq({ body: refreshBody(), ip: IP });
    const { res } = await call(req, env);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get(SOURCE_HEADER), 'relay');
    assert.deepStrictEqual(perIp.keys, [IP]);
    assert.equal(state.jsonReads, 0);
    assert.equal(upstreamCalls.length, 0);
    assert.equal(upstreamLimiter.keys.length, 0);
  });

  test('a body that is not JSON is refused 400', async () => {
    const { env, upstreamLimiter } = mkEnv();
    const { req } = mkReq({ ip: IP });
    const { res } = await call(req, env);
    assert.equal(res.status, 400);
    assert.equal(upstreamCalls.length, 0);
    assert.equal(upstreamLimiter.keys.length, 0);
  });

  test('an authorization_code grant without a string code or a loopback redirect_uri is refused 400', async () => {
    const cases = [
      ['no code', { code: undefined }],
      ['numeric code', { code: 123 }],
      ['https loopback', { redirect_uri: 'https://127.0.0.1:1/cb' }],
      ['loopback as a subdomain prefix', { redirect_uri: 'http://127.0.0.1.evil.example/cb' }],
      ['localhost userinfo naming a remote host', { redirect_uri: 'http://localhost:@evil.example/cb' }],
      ['remote host with an explicit port', { redirect_uri: 'http://evil.example:8123/cb' }],
      ['loopback without a port', { redirect_uri: 'http://127.0.0.1/cb' }],
      ['loopback on the default port', { redirect_uri: 'http://127.0.0.1:80/cb' }],
      ['loopback with a user name only', { redirect_uri: 'http://u@127.0.0.1:8123/cb' }],
      ['loopback with a password only', { redirect_uri: 'http://:SYNTHETIC-CREDENTIAL@127.0.0.1:8123/cb' }],
    ];
    for (const [label, over] of cases) {
      const { env, upstreamLimiter } = mkEnv();
      const { req } = mkReq({ body: authCodeBody(over), ip: IP });
      const { res } = await call(req, env);
      assert.equal(res.status, 400, label);
      assert.equal(upstreamCalls.length, 0, label);
      assert.equal(upstreamLimiter.keys.length, 0, label);
    }
  });

  test('a refresh_token grant without a string refresh_token is refused 400', async () => {
    for (const refresh_token of [undefined, 42, null, { a: 1 }]) {
      const { env, upstreamLimiter } = mkEnv();
      const { req } = mkReq({ body: refreshBody({ refresh_token }), ip: IP });
      const { res } = await call(req, env);
      assert.equal(res.status, 400, String(refresh_token));
      assert.equal(upstreamCalls.length, 0);
      assert.equal(upstreamLimiter.keys.length, 0);
    }
  });

  test('any other grant_type is refused 400', async () => {
    const bodies = [
      { grant_type: 'client_credentials' },
      { grant_type: 'password', username: 'u', password: 'p' },
      { grant_type: 'AUTHORIZATION_CODE', code: 'abc', redirect_uri: 'http://127.0.0.1:8123/cb' },
      { code: 'abc', redirect_uri: 'http://127.0.0.1:8123/cb' },
      {},
      null,
      'refresh_token',
    ];
    for (const body of bodies) {
      const { env, upstreamLimiter } = mkEnv();
      const { req } = mkReq({ body, ip: IP });
      const { res } = await call(req, env);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(upstreamCalls.length, 0);
      assert.equal(upstreamLimiter.keys.length, 0);
    }
  });

  test('a deploy missing the client id, the client secret or the upstream limiter is refused 500 before any upstream call', async () => {
    const missing = [
      ['client id', 'ATLASSIAN_CLIENT_ID'],
      ['client secret', 'ATLASSIAN_CLIENT_SECRET'],
      ['upstream limiter', 'OAUTH_UPSTREAM_LIMITER'],
    ];
    for (const [label, binding] of missing) {
      const { env, upstreamLimiter } = mkEnv({ [binding]: undefined });
      const { req } = mkReq({ body: refreshBody(), ip: IP });
      const { res } = await call(req, env);
      assert.equal(res.status, 500, label);
      assert.equal(upstreamCalls.length, 0, label);
      assert.equal(upstreamLimiter.keys.length, 0, label);
    }
  });

  test('a request over the upstream cap is refused 429 from the relay without calling Atlassian', async () => {
    const CAP = 3;
    let seen = 0;
    const upstreamLimiter = mkLimiter(async () => ({ success: ++seen <= CAP }));
    const { env } = mkEnv({ OAUTH_UPSTREAM_LIMITER: upstreamLimiter.limiter });
    const statuses = [];
    for (let i = 0; i < CAP + 2; i++) {
      const { req } = mkReq({ body: refreshBody(), ip: IP });
      const { res } = await call(req, env);
      statuses.push(res.status);
      if (i >= CAP) assert.equal(res.headers.get(SOURCE_HEADER), 'relay');
    }
    assert.deepStrictEqual(statuses, [200, 200, 200, 429, 429]);
    assert.deepStrictEqual(upstreamLimiter.keys, Array(CAP + 2).fill('atlassian-token'));
    assert.equal(upstreamCalls.length, CAP);
  });

  test('an unreachable Atlassian or an unreadable answer is refused 502', async () => {
    const answers = [
      ['unreachable', async () => { throw new TypeError('network down'); }],
      ['unreadable answer', async () => ({ status: 200, text: async () => { throw new TypeError('body stream broke'); } })],
    ];
    for (const [label, answer] of answers) {
      upstreamAnswer = answer;
      const { env } = mkEnv();
      const { req } = mkReq({ body: refreshBody(), ip: IP });
      const { res, text } = await call(req, env);
      assert.equal(res.status, 502, label);
      assert.equal(text, '', label);
    }
  });

  test('an Atlassian answer that echoes the client secret is withheld as 502', async () => {
    upstreamAnswer = async () => new Response(`{"error":"invalid_client","error_description":"bad secret ${SECRET}"}`, { status: 401 });
    const { env } = mkEnv();
    const { req } = mkReq({ body: refreshBody(), ip: IP });
    const { res, text } = await call(req, env);
    assert.equal(res.status, 502);
    assert.equal(text, '');
    assert.equal(upstreamCalls.length, 1);
  });

  test('an authorization_code grant from each loopback form reaches Atlassian once with the server-side credentials in the body', async () => {
    for (const redirect_uri of ['http://127.0.0.1:8123/cb', 'http://[::1]:8123/cb', 'http://localhost:8123/cb']) {
      upstreamCalls.length = 0;
      const { env } = mkEnv();
      // The caller tries to supply its own credentials; only the server-side ones may be sent.
      const { req } = mkReq({ body: authCodeBody({ redirect_uri, client_id: 'caller-id', client_secret: 'caller-secret', extra: 'x' }), ip: IP });
      const { res, text } = await call(req, env);
      assert.equal(res.status, 200, redirect_uri);
      assert.equal(text, '{"access_token":"at","refresh_token":"rt","expires_in":3600}', redirect_uri);
      assert.equal(upstreamCalls.length, 1, redirect_uri);
      const { url, init } = upstreamCalls[0];
      assert.equal(url, TOKEN_URL);
      assert.ok(!url.includes(SECRET));
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'manual');
      assert.ok(!JSON.stringify(init.headers).includes(SECRET));
      assert.deepStrictEqual(JSON.parse(init.body), {
        grant_type: 'authorization_code',
        code: 'abc',
        redirect_uri,
        client_id: CLIENT_ID,
        client_secret: SECRET,
      });
    }
  });

  test('a refresh_token grant reaches Atlassian once and its answer passes through', async () => {
    const { env } = mkEnv();
    const { req } = mkReq({ body: refreshBody(), ip: IP });
    const { res, text } = await call(req, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'application/json');
    assert.equal(text, '{"access_token":"at","refresh_token":"rt","expires_in":3600}');
    assert.equal(upstreamCalls.length, 1);
    const { url, init } = upstreamCalls[0];
    assert.equal(url, TOKEN_URL);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.deepStrictEqual(JSON.parse(init.body), {
      grant_type: 'refresh_token',
      refresh_token: 'rt-in',
      client_id: CLIENT_ID,
      client_secret: SECRET,
    });
  });

  test('an Atlassian 429 passes through marked as Atlassian\'s', async () => {
    upstreamAnswer = async () => new Response('{"error":"rate_limited"}', { status: 429, headers: { 'Content-Type': 'application/json' } });
    const { env } = mkEnv();
    const { req } = mkReq({ body: refreshBody(), ip: IP });
    const { res, text } = await call(req, env);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get(SOURCE_HEADER), 'atlassian');
    assert.equal(text, '{"error":"rate_limited"}');
    assert.equal(upstreamCalls.length, 1);
  });

  test('a fault in either limiter fails open, writes one fixed warning naming it, and the request still reaches Atlassian', async () => {
    const PER = 'Per-address rate limiter failed; the call was let through unlimited.';
    const UP = 'Upstream rate limiter failed; the call was let through uncapped.';
    const faulted = mkLimiter(async () => { throw new Error(`limiter down for ${IP}`); });
    const cases = [
      ['per-IP limiter', { OAUTH_RATE_LIMITER: faulted.limiter }, [['warn', PER]]],
      ['upstream limiter', { OAUTH_UPSTREAM_LIMITER: faulted.limiter }, [['warn', UP]]],
      ['both limiters', { OAUTH_RATE_LIMITER: faulted.limiter, OAUTH_UPSTREAM_LIMITER: faulted.limiter }, [['warn', PER], ['warn', UP]]],
    ];
    for (const [label, over, expectedLogs] of cases) {
      upstreamCalls.length = 0;
      consoleCalls = [];
      const { env } = mkEnv(over);
      const { req } = mkReq({ body: refreshBody(), ip: IP });
      const { res, text } = await call(req, env, expectedLogs);
      assert.equal(res.status, 200, label);
      assert.equal(text, '{"access_token":"at","refresh_token":"rt","expires_in":3600}', label);
      assert.equal(upstreamCalls.length, 1, label);
    }
  });
});
