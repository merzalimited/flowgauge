// Flowgauge OAuth relay: brokers ONLY the OAuth 2.0 authorization-code and
// refresh-token grants for the desktop app's Jira live-connect (3LO).
//
// WHY THIS EXISTS: Atlassian's OAuth 2.0 (3LO) flow is a CONFIDENTIAL client — the
// token exchange requires a client_secret that must never ship inside the desktop
// app binary (anyone could extract it and impersonate Flowgauge). This Worker is
// the only place that secret lives. It injects client_id + client_secret from
// server-side env and forwards the caller's code/refresh_token to Atlassian.
//
// TRUST BOUNDARY: this relay's ONLY job is the token exchange. Board/issue data
// NEVER transits it — once the desktop app has a token, it talks to Atlassian's
// REST API directly. A compromise of this Worker's request/response path exposes
// no Jira data, but it does expose the tokens passing through: the app sends its
// refresh token here at startup and during native session renewal (workers/README.md, accepted residual risk).
//
// DELIBERATELY SELF-CONTAINED: mirrors workers/events-relay.js's prologue shape
// (body-size cap, fail-open rate limiter, fail-loud essential-binding check) rather
// than importing a shared module, so each Worker stays a single pasteable file.
//
// UPSTREAM CAP: besides the per-IP limiter, one shared limiter (OAUTH_UPSTREAM_LIMITER) caps how
// many token requests reach Atlassian at all, so a flood of distinct callers cannot exhaust the
// client's allowance there. It is approximate and per Cloudflare location. The secret never
// appears in a response, a header, a log line or the upstream URL.
//
// DEPLOY (owner-authorised). From workers/ :
//   npx wrangler deploy -c wrangler.oauth.toml
// An agent can run that deploy once the owner asks for it: wrangler on this machine holds the
// owner's OAuth token with workers_scripts:write. Only `wrangler login` itself needs a human,
// because it opens a browser.
// One-time secret setup (NOT committed anywhere — see wrangler.oauth.toml):
//   npx wrangler secret put ATLASSIAN_CLIENT_ID
//   npx wrangler secret put ATLASSIAN_CLIENT_SECRET

// Atlassian's token endpoint. FIXED — never derived from request input, so there
// is no SSRF surface here.
const TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
const RATE_LIMIT_SOURCE_HEADER = 'X-Flowgauge-Rate-Limit-Source';
const RATE_LIMIT_SOURCE_RELAY = 'relay';
const RATE_LIMIT_SOURCE_ATLASSIAN = 'atlassian';
// Token payloads (a code/refresh_token + redirect_uri) are tiny — reject an
// oversized request from Content-Length before buffering it (mirrors events-relay's
// cap).
const MAX_BODY_BYTES = 8192;
// Fixed key for the shared upstream limiter: every token request counts against one counter.
const UPSTREAM_LIMIT_KEY = 'atlassian-token';
// Loopback hosts the desktop app's redirect_uri may use. Jira 3LO requires the redirect_uri to
// EXACTLY match the ONE callback URL registered in the Atlassian console (JRACLOUD-92180 — no
// wildcard/dynamic port), so the app binds a FIXED registered port; this relay-side check accepts
// only http to a loopback host on an explicit non-default port (never https, a remote host, a
// missing or default port, or userinfo) as defense-in-depth, the exact match being enforced by
// Atlassian on the authorize side.
const LOOPBACK_HOSTNAMES = ['127.0.0.1', '[::1]', 'localhost'];

// Parsed, not prefix-matched: `http://localhost:@evil.example/cb` starts with a loopback prefix
// but its host is evil.example.
/** @param {unknown} uri */
function isLoopbackRedirect(uri) {
  if (typeof uri !== 'string') return false;
  let url;
  try { url = new URL(uri); } catch (e) { return false; }
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname) && url.port !== ''
    && url.username === '' && url.password === '';
}

export default {
  /**
   * @param {Request} request
   * @param {{ ATLASSIAN_CLIENT_ID?: string, ATLASSIAN_CLIENT_SECRET?: string, OAUTH_RATE_LIMITER?: RateLimit, OAUTH_UPSTREAM_LIMITER?: RateLimit }} env
   */
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response(null, { status: 405 });

    // DELIBERATE DIFFERENCE #1 (vs events-relay.js): NO Origin allowlist here. The
    // caller is a native desktop app, which sends no Origin header at all — an Origin
    // gate would break every legitimate request. The abuse controls are the per-IP rate
    // limit, the shared upstream cap and the grant-shape allowlist, not caller identity.
    //
    // ACCEPTED RESIDUAL RISK: this relay is an unauthenticated confidential-client redemption
    // oracle. It redeems any loopback authorization code or refresh token presented to it, so a
    // malicious LOCAL process that intercepts a victim's code could mint the victim's tokens here,
    // refresh token included. Atlassian 3LO has no PKCE (ECO-283) and no relay-side change can
    // substitute. The acceptance and its terms live in workers/README.md.

    // Mirrored from events-relay: reject an oversized request from Content-Length before
    // buffering the body.
    const clen = request.headers.get('Content-Length');
    if (clen && Number(clen) > MAX_BODY_BYTES) return new Response(null, { status: 413 });

    // Ephemeral per-IP rate limit — the real abuse cap for a public endpoint.
    // Guarded on the binding so the Worker still runs un-limited in CI unit tests.
    if (env.OAUTH_RATE_LIMITER) {
      const ip = request.headers.get('CF-Connecting-IP');
      if (ip) {
        // A rejected limiter promise fails OPEN, as an absent binding does, and says so in one fixed
        // warning that holds no address, token or error text.
        let limited = false;
        try {
          const { success } = await env.OAUTH_RATE_LIMITER.limit({ key: ip });
          limited = !success;
        } catch (e) { console.warn('Per-address rate limiter failed; the call was let through unlimited.'); }
        if (limited) {
          return new Response(null, {
            status: 429,
            headers: { [RATE_LIMIT_SOURCE_HEADER]: RATE_LIMIT_SOURCE_RELAY },
          });
        }
      }
    }

    let body;
    try { body = await request.json(); } catch (e) { return new Response(null, { status: 400 }); }

    // Grant-shape allowlist: reject anything that isn't exactly one of the two
    // grants this relay brokers, BEFORE any upstream call.
    /** @type {Record<string, string>} */
    let upstreamBody;
    if (body && body.grant_type === 'authorization_code') {
      if (typeof body.code !== 'string' || !isLoopbackRedirect(body.redirect_uri)) {
        return new Response(null, { status: 400 });
      }
      upstreamBody = {
        grant_type: 'authorization_code',
        code: body.code,
        redirect_uri: body.redirect_uri,
      };
    } else if (body && body.grant_type === 'refresh_token') {
      if (typeof body.refresh_token !== 'string') return new Response(null, { status: 400 });
      upstreamBody = { grant_type: 'refresh_token', refresh_token: body.refresh_token };
    } else {
      return new Response(null, { status: 400 });
    }

    // ESSENTIAL BINDING GUARD (DELIBERATE DIFFERENCE #2): unlike events-relay.js,
    // this Worker holds a SECRET and guards a shared upstream allowance — a misconfigured deploy
    // (missing secrets or upstream limiter) must fail loud, never silently proceed with a blank
    // client_secret or an uncapped path to Atlassian.
    if (!env.ATLASSIAN_CLIENT_ID || !env.ATLASSIAN_CLIENT_SECRET || !env.OAUTH_UPSTREAM_LIMITER) {
      return new Response(null, { status: 500 });
    }

    // Upstream cap: one shared counter for everything that would reach Atlassian. A rejected
    // limiter promise fails OPEN with its own fixed warning, as the per-IP limiter does.
    let capped = false;
    try {
      const { success } = await env.OAUTH_UPSTREAM_LIMITER.limit({ key: UPSTREAM_LIMIT_KEY });
      capped = !success;
    } catch (e) { console.warn('Upstream rate limiter failed; the call was let through uncapped.'); }
    if (capped) {
      return new Response(null, {
        status: 429,
        headers: { [RATE_LIMIT_SOURCE_HEADER]: RATE_LIMIT_SOURCE_RELAY },
      });
    }

    // Inject the confidential credentials server-side — the caller never supplies
    // or sees these.
    upstreamBody.client_id = env.ATLASSIAN_CLIENT_ID;
    upstreamBody.client_secret = env.ATLASSIAN_CLIENT_SECRET;

    // Reaching Atlassian and reading its answer share one try: an unreachable endpoint and an
    // unreadable answer are both a 502.
    let upstream;
    let text;
    try {
      upstream = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(upstreamBody),
        redirect: 'manual',
      });
      text = await upstream.text();
    } catch (e) {
      return new Response(null, { status: 502 });
    }

    // Never relay the client secret: an answer that contains it is withheld.
    if (text.includes(env.ATLASSIAN_CLIENT_SECRET)) return new Response(null, { status: 502 });

    // Return the upstream status/body unchanged. A 429 gets fixed provenance
    // metadata selected here; no upstream header or body field is promoted.
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': 'application/json' };
    if (upstream.status === 429) {
      headers[RATE_LIMIT_SOURCE_HEADER] = RATE_LIMIT_SOURCE_ATLASSIAN;
    }
    return new Response(text, {
      status: upstream.status,
      headers,
    });
  },
};
