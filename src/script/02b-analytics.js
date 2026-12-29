// ============================================================================
// USAGE ANALYTICS (privacy-safe, WEB-ONLY, anonymous event counts)
// ============================================================================
// Measures the free-web funnel: did a visitor actually USE the tool (upload a CSV,
// load the sample, engage the forecast). The bright line:
// transmit only the FACT an action happened — a fixed event NAME, no payload — NEVER
// anything derived from the user's file (no description/assignee/dates/keys/counts).
// So "your Jira data never leaves your machine" holds literally; this sends an
// anonymous, no-data ping like "csv_uploaded".
// The ping may also carry ONE label from a fixed allowlist —
// the name of the Flowgauge link the visit arrived through, which is a marketing channel or
// the owner's own testing link. It describes OUR links, never the user, and
// nothing above changes: still no identifier, still nothing derived from the user's file,
// still nothing written to the device.
//
// THREE GATES, in order. trackEvent SELF-gates, so hook sites carry NO branching —
// they just call trackEvent('...'). That keeps the parse/metrics/render engine
// byte-identical on web and desktop (the IS_DESKTOP hard invariant: telemetry lives
// only behind this seam, never in a computation path):
//   1. DESKTOP fires NOTHING, always. An offline "no rug-pull" native app that phones
//      home contradicts the pitch, so IS_DESKTOP short-circuits every event.
//   2. LOCAL / OFFLINE fires NOTHING. Only the live hosted app (app.flowgauge.app) is
//      instrumented — so the artifact opened from file:// / air-gapped / on any other
//      host makes ZERO egress, and "loads and runs with zero external requests" stays
//      literally true (offline-self-contained.spec stays green, untouched).
//   3. UNKNOWN events are dropped (allowlist), so a typo can't leak a new signal.
// Endpoint = the events Worker (workers/events-relay.js → Cloudflare Analytics Engine),
// which is IP-blind (writes the event name and, when present, our channel label — never the
// caller address, which it uses only as an ephemeral rate-limit key). The page reads no override:
// specs serve it on ANALYTICS_HOST and intercept this URL test-side.
const ANALYTICS_ENDPOINT = 'https://flowgauge-events.zain-gulel.workers.dev';
// MIRRORED in workers/events-relay.js (ALLOWED_EVENTS), tests/analytics-events.spec.ts,
// scripts/lib/analytics-events-drift.test.mjs and tests/analytics-events-drift.spec.ts. Adding an
// event means updating the page, Worker, that Node test and both specs, then redeploying the Worker
// (`npx wrangler deploy -c wrangler.events.toml` from workers/) — the beacon is
// fire-and-forget (no response is ever read), so a page-only addition would be
// silently 400-dropped in prod and read as a permanent, misleading zero.
// Event scoping (deliberate asymmetry): csv_uploaded is SUCCESS-scoped — it fires
// only after a parse that renders, because junk user files are common and must not
// inflate the funnel's key step. sample_loaded is ATTEMPT-scoped — it fires on the
// CTA click, because the fixture ships with the site, so a failed fetch there is a
// hosting bug we'd rather see reflected in the count than have hidden by it.
const ANALYTICS_EVENTS = new Set(['csv_uploaded', 'sample_loaded', 'forecast_engaged']);
const ANALYTICS_HOST = 'app.flowgauge.app'; // the live dashboard; NOT the promo apex
const analyticsFired = new Set();            // once per page load per event — reach, not volume
// MARKETING-CHANNEL LABELS. Each value names one of OUR OWN links, so a posting round can
// be read as "did THIS channel send people who actually used the tool" and a dead channel can be
// cut. It describes our marketing, never the visitor — an addition to the
// name-only line above, reasoning in docs/RESEARCH-tracking-and-measurement.md (Line B).
// MIRRORED in workers/events-relay.js (ALLOWED_CHANNELS), with the approved list pinned by
// scripts/lib/analytics-events-drift.test.mjs (page source and Worker) and
// tests/analytics-events-drift.spec.ts (live page). Update the page, Worker, that test and that
// spec together, and redeploy the Worker as for the event names.
// `owner` is the ONE value that names no marketing channel: it names the link the owner
// opens the live app through. It excludes nothing HERE — the events still fire and are still
// recorded — because the subtraction happens when the dataset is read (docs/ADMIN.md §6). Why a
// URL marker rather than the self-exclusion flag the analytics vendors store in the site owner's
// browser: docs/RESEARCH-tracking-and-measurement.md, "Keeping the owner's own visits out of the
// totals".
const ANALYTICS_CHANNELS = new Set([
  'li', 'x', 'rkanban', 'rjira', 'ragile', 'atlassian',
  'prokanban', 'hn', 'alternativeto', 'saashub', 'dm', 'yt',
  'owner',
]);
// Read ONCE, at parse, from this page load's own URL — then the URL is never consulted again and
// the value is never written anywhere: not to state, not to window, not to localStorage,
// sessionStorage, IndexedDB, or a cookie. Reading a marker and discarding it is precisely what
// keeps this outside the device-storage rule in docs/PRODUCT-RULES.md#usage-measurement.
// Exact match, no case folding — same strictness as the event names —
// because the value arrives from an address bar, where anyone can type anything.
const ANALYTICS_CHANNEL = (() => {
  try {
    const ref = new URLSearchParams(location.search).get('ref');
    return ref !== null && ANALYTICS_CHANNELS.has(ref) ? ref : '';
  } catch (e) { return ''; }   // analytics must never be able to break the app
})();

// Gate 2: the shipped endpoint on the live host, '' (dormant) everywhere else.
function analyticsEndpoint() {
  return location.hostname === ANALYTICS_HOST ? ANALYTICS_ENDPOINT : '';
}

// Fire-and-forget an anonymous usage ping. Body = the event NAME as plain text, plus
// " <channel>" when this page load arrived through one of our own marked links (a
// CORS-simple request either way → no preflight; the cross-origin response is unreadable,
// which is fine — we never read it). Never throws into the caller: analytics must not be
// able to break the app.
/** @param {string} name */
function trackEvent(name) {
  if (IS_DESKTOP) return;                    // gate 1: desktop = zero telemetry
  if (!ANALYTICS_EVENTS.has(name)) return;   // gate 3: allowlist only
  if (analyticsFired.has(name)) return;      // once per page load
  const url = analyticsEndpoint();
  if (!url) return;                          // gate 2: dormant off the live host
  analyticsFired.add(name);                  // mark before send; no retry on failure
  // Build the body ONCE, above the transport branch, so both paths carry the same bytes (a body
  // built inside the fetch branch would leave the sendBeacon path — the one real browsers take —
  // silently unlabelled). A string body keeps this text/plain, which is CORS-safelisted, so there
  // is still no preflight. No channel = the bare name.
  const body = ANALYTICS_CHANNEL ? name + ' ' + ANALYTICS_CHANNEL : name;
  try {
    if (navigator.sendBeacon) navigator.sendBeacon(url, body);
    else fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {});
  } catch (e) { /* best-effort; swallow */ }
}
