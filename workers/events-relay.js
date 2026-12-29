// Flowgauge usage-analytics sink: records anonymous, no-data usage events from the
// hosted web app so we can see whether visitors actually TRY the tool.
//
// WHY THIS EXISTS: the free web app is client-side and captures no PII by design, so
// the only way to learn "did anyone upload a CSV / run a forecast" is an explicit,
// privacy-safe ping. The bright line: transmit only the FACT an
// action happened — a fixed event NAME — NEVER anything derived from the user's file.
// So "your Jira data never leaves your machine" holds; this counts anonymous events.
//
// IP-BLIND BY DESIGN: the only things written to the Analytics Engine dataset are the
// event name and, when the incoming link carried one, a label naming OUR OWN link (a
// marketing channel, or the owner's own testing link) — both from closed allowlists,
// neither derived from the user.
// The caller IP is used solely as an EPHEMERAL rate-limit key (never
// stored, never associated with an event) — the same IP the static host already sees
// for the page request. That is what makes the "anonymous, no-data" claim honest:
// this Worker is single-purpose and does exactly this, nothing more. (The user-facing
// copy deliberately makes NO "open-source"/auditability claim about it — the repo is
// private, so that claim would be unverifiable.)
//
// Keep the Worker self-contained for direct deployment.
//
// DEPLOY. From workers/ :
//   npx wrangler deploy -c wrangler.events.toml
// This is an OWNER-AUTHORISED action, not an impossible one: wrangler on this machine holds the
// owner's OAuth token with workers_scripts:write, so an agent can run the deploy once the owner
// asks for it. Only `wrangler login` itself needs a human, because it opens a browser.
// DEPLOY THIS BEFORE THE LABELLED PAGE SHIPS. This version accepts both the bare
// "<event>" body and the labelled "<event> <channel>" one, so deploying it early is harmless.
// The PREVIOUS version matched the whole body against ALLOWED_EVENTS, so it answers a labelled
// body with 400 and records NOTHING — a page-before-Worker window silently loses the event
// itself, not merely its label, for exactly the visitors the label exists to count. Probe a
// deployed Worker with an off-list channel, which the old one rejects and this one accepts
// without recording a channel:
//   curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://flowgauge-events.zain-gulel.workers.dev \
//     -H 'Origin: https://app.flowgauge.app' --data-raw 'sample_loaded zzz'    # 204 = deployed
// One-time setup in the Cloudflare dashboard (or via wrangler):
//   1. Create an Analytics Engine dataset binding named EVENTS (dataset "flowgauge_events").
//   2. (optional) A Rate limiter binding named EVENTS_RATE_LIMITER (20 req / 60s).
// Both are declared in wrangler.events.toml so `wrangler deploy` wires them. The web app
// points here via ANALYTICS_ENDPOINT (src/script/02b-analytics.js) and fires ONLY on the
// live host app.flowgauge.app — the local/offline artifact and the desktop build send nothing.

// PROD origin only — the dashboard. The promo apex has its own (pageview) analytics; a
// non-browser caller sends no Origin and is rejected. Origin is browser-spoofable, so the
// rate limit below is the actual abuse cap.
const ALLOWED_ORIGINS = ['https://app.flowgauge.app'];
// The event allowlist — mirrored in the page (ANALYTICS_EVENTS). A body whose FIRST token isn't
// exactly one of these is dropped entirely, so a typo or a probe can't inject a new signal (or any
// free text). An unrecognised second token is a different case: see ALLOWED_CHANNELS below.
const ALLOWED_EVENTS = new Set(['csv_uploaded', 'sample_loaded', 'forecast_engaged']);
// The channel allowlist — mirrored in the page (ANALYTICS_CHANNELS). Each value names one
// of OUR OWN marketing links, never anything about the visitor: the page reads it from the `?ref=`
// marker on the incoming URL and forgets it. Because it arrives from an address bar, where anyone
// can type anything, a value that is not exactly one of these is DROPPED — that closed list is the
// whole reason a URL parameter can be recorded at all (docs/PRODUCT-RULES.md#usage-measurement).
// Adding one means updating the page, this file, scripts/lib/analytics-events-drift.test.mjs and
// tests/analytics-events-drift.spec.ts **and redeploying this Worker**. That test compares executable
// page and Worker channel sets with the approved list and refuses a value that is not a bare
// lowercase word; that spec checks the channels the live page sends against its own list.
// That guard sees IN-REPO drift only. A
// missed redeploy is not in-repo-detectable, which is why the redeploy is spelled out above.
// `owner` is the one value that names no marketing channel: it marks the link the owner
// opens the live app through. Nothing here treats it specially — it is recorded exactly like any
// other label, and the subtraction happens when the dataset is queried (docs/ADMIN.md §6).
// Dropping it here instead would delete the evidence that a row was owner-generated, which is the
// opposite of the point.
const ALLOWED_CHANNELS = new Set([
  'li', 'x', 'rkanban', 'rjira', 'ragile', 'atlassian',
  'prokanban', 'hn', 'alternativeto', 'saashub', 'dm', 'yt',
  'owner',
]);
// The body is a tiny event name plus an optional channel (<=~40 chars) — reject an
// oversized request from the Content-Length header before buffering it.
const MAX_BODY_BYTES = 1024;

/** @param {string} origin */
function cors(origin) {
  /** @type {Record<string, string>} */
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
  if (ALLOWED_ORIGINS.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

export default {
  /**
   * @param {Request} request
   * @param {{ EVENTS?: AnalyticsEngineDataset, EVENTS_RATE_LIMITER?: RateLimit }} env
   */
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';

    // Server-side origin allowlist (defence-in-depth; CORS is browser-only). A missing
    // Origin is a non-browser caller → reject before any dataset write.
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return new Response(null, { status: 403, headers: cors(origin) });
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: cors(origin) });

    // Reject an oversized request from the Content-Length header before buffering.
    const clen = request.headers.get('Content-Length');
    if (clen && Number(clen) > MAX_BODY_BYTES) return new Response(null, { status: 413, headers: cors(origin) });

    // Ephemeral per-IP rate limit — the real abuse cap for a public endpoint. The IP is a
    // transient limiter key only; it is NEVER written to the dataset (the IP-blind contract).
    // Guarded on the binding so the Worker still runs un-limited in CI unit tests.
    if (env.EVENTS_RATE_LIMITER) {
      const ip = request.headers.get('CF-Connecting-IP');
      if (ip) {
        // A rejected limiter promise must fail OPEN (proceed un-limited), the same
        // posture as an absent binding — not throw out of fetch() (Worker 1101).
        let limited = false;
        try {
          const { success } = await env.EVENTS_RATE_LIMITER.limit({ key: ip });
          limited = !success;
        } catch (e) { /* limiter unavailable → fail OPEN, same as an absent binding */ }
        if (limited) return new Response(null, { status: 429, headers: cors(origin) });
      }
    }

    // Body is the event NAME as plain text, optionally followed by ONE space and a channel
    // label ("csv_uploaded li") — still a CORS-simple request, so still no preflight. Both
    // tokens are matched against closed allowlists, so the only bytes this endpoint can ever
    // record are fixed labels of ours: never file contents, never free text.
    let body = '';
    try { body = (await request.text()).trim(); } catch (e) { body = ''; }
    // Split on a single space, not /\s+/: the page emits exactly one separator, so anything
    // else is malformed and gets the same treatment as free text.
    const parts = body.split(' ');
    if (parts.length > 2) {
      return new Response(null, { status: 400, headers: cors(origin) });
    }
    // parts[0] — never the last token — so a transposed "li csv_uploaded" fails here.
    const event = parts[0];
    if (!ALLOWED_EVENTS.has(event)) {
      return new Response(null, { status: 400, headers: cors(origin) });
    }
    // DELIBERATE ASYMMETRY: an unrecognised CHANNEL degrades to '' and the event is still
    // recorded, because a mislabelled link must never cost us the activation count itself. An
    // unrecognised EVENT still 400s above. `parts[1]` is undefined for a bare body, which is
    // simply not in the set.
    const channel = ALLOWED_CHANNELS.has(parts[1]) ? parts[1] : '';

    // ESSENTIAL BINDING GUARD: unlike EVENTS_RATE_LIMITER (genuinely optional — the
    // Worker degrades to un-limited), EVENTS is load-bearing — this endpoint's whole job is
    // the write. An absent binding (e.g. a dashboard-editor paste deploy that never
    // wires bindings — see the DEPLOY note above) would silently drop every event while still
    // returning 204 (success).
    if (!env.EVENTS) return new Response(null, { status: 500, headers: cors(origin) });

    // Write ONLY the event name and our own channel label — no IP, no headers, no timestamp we
    // add, nothing user-derived. The channel goes in a BLOB and never in `indexes`: Analytics
    // Engine takes exactly one index per data point, and a second one makes the write silently
    // not record. Keeping `indexes: [event]` also leaves every earlier row's meaning intact.
    env.EVENTS.writeDataPoint({ blobs: [event, channel], indexes: [event] });
    // 204: the page fires this fire-and-forget (sendBeacon) and never reads the response.
    return new Response(null, { status: 204, headers: cors(origin) });
  },
};
