#!/usr/bin/env node
// Generator for fixtures/jira_demo_showcase.csv — the "Load sample data" payload.
//
// SYNTHETIC data (FIXTURES.md §2): a fictional product team ("NOVA") authored to
// light up every dashboard capability at once, which no single real export does:
//   - transition format, name-keyed (named statuses everywhere — no numeric-ID
//     columns on the aging chart, full Cycle/Queue/Touch/FE from row.flow)
//   - ~40 weeks of history: throughput ramps ~7→~14/wk with a holiday dip, so
//     trend lines, MC sampling and the what-if have something to say
//   - per-type lead-time distributions (bugs fast, stories slow, lognormal tails)
//   - WIP spread with a Code Review pile-up (echoes the real-board insight that
//     review capacity is the visible constraint) + 3 aging outliers, 3 flagged
//   - commitment-aware waste: abandoned (worked, then cancelled) vs discarded
//     (killed straight from Backlog) — both via one terminal "Cancelled" status
//   - rework loops (Code Review → In Progress) and decommit parking
//     (In Progress → Selected for Development → back) for honest FE/queue reads
//   - a recent bug-arrival spike + a standing open-bug backlog for both Quality
//     charts (flow + date-independent snapshot)
//   - WIP kept ~flat across the trailing 6 weeks so the CFD-dysfunction advisory
//     (CFD_ADVISORY thresholds) does NOT fire on the demo's first impression
//
// Deterministic: seeded PRNG, fixed ANCHOR. Regenerate with
//   node fixtures/generate-demo-showcase.mjs
// The sample-load path (shiftSampleDatesWholeWeeks in index.html) shifts every
// timestamp forward by WHOLE WEEKS, deriving its base from the fixture's own
// newest timestamp — nothing to sync when you regenerate; moving ANCHOR is
// optional (it only refreshes the authored content's internal "today"). DO keep
// the one pinned timestamp format (YYYY-MM-DDTHH:mm:ss.SSS, offsetless — the
// data is synthetic so an offset would assert a timezone fact never true) —
// the shifter and the format-guard test key on it. After regenerating, update the
// #sampleHint issue count in index.html (drift-guarded by sample-data.spec.ts).

import { writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const ANCHOR = Date.UTC(2026, 5, 11, 12, 0, 0); // 2026-06-11T12:00Z — "today" at generation time
const DAY = 86400000;
const START = ANCHOR - 280 * DAY;               // ~40 weeks of history
// Nothing in the fixture may postdate CAP — 26h of headroom under the anchor, so
// a visitor (or CI run) on regeneration day, hours BEFORE the anchor moment or on
// a skewed clock, still never sees future-dated transitions (negative ages).
// This is THE freshness boundary: completed work that overshoots it is DROPPED at
// the authoring site (clamping piled fake completions onto "today"); everything
// else (WIP entries, spikes) is CLAMPED to it in finalize().
const CAP = ANCHOR - 26 * 3600000;

// --- seeded PRNG (mulberry32) ----------------------------------------------
let _s = 0x9e3779b9;
function rnd() {
  _s |= 0; _s = (_s + 0x6d2b79f5) | 0;
  let t = Math.imul(_s ^ (_s >>> 15), 1 | _s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = arr => arr[Math.floor(rnd() * arr.length)];
function weighted(pairs) { // [[value, weight], …]
  const total = pairs.reduce((s, p) => s + p[1], 0);
  let r = rnd() * total;
  for (const [v, w] of pairs) { r -= w; if (r <= 0) return v; }
  return pairs[pairs.length - 1][0];
}
// lognormal in DAYS: exp(N(ln(median), sigma))
function logn(medianDays, sigma) {
  const u1 = Math.max(rnd(), 1e-9), u2 = rnd();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.exp(Math.log(medianDays) + sigma * z);
}

// --- workflow ----------------------------------------------------------------
// Names chosen so categorizeStatusForFallback auto-categorises sensibly with NO
// stage-editor pass: Backlog / Selected for Development → todo (exact regex
// matches), Done / Cancelled → done, everything else → active. "Code Review" and
// "Ready for Release" are deliberate wait-shaped names so the stage editor demo
// (flip them to Wait, watch FE/Touch react) is natural and rewarding.
const CAT = { // Jira's coarse Status Category column, per status
  'Backlog': 'To Do', 'Selected for Development': 'To Do',
  'In Progress': 'In Progress', 'Code Review': 'In Progress',
  'Testing': 'In Progress', 'Ready for Release': 'In Progress',
  'Done': 'Done', 'Cancelled': 'Done',
};
const AUTHORS = ['Maya Chen', 'Tomás Silva', 'Priya Nair', 'Jonas Weber',
                 'Aisha Diallo', 'Sam O’Rourke', 'Lena Kowalski'];
const LABELS = [['checkout', 3], ['payments', 3], ['mobile-app', 2], ['platform', 2],
                ['tech-debt', 2], ['customer-request', 3], ['onboarding', 1], ['reporting', 1]];

function sampleLabels(type) {
  const n = weighted([[0, 35], [1, 40], [2, 20], [3, 5]]);
  const pool = [...LABELS];
  if (type === 'Bug') pool.push(['customer-request', 4]); // bugs skew customer-reported
  if (type === 'Task') pool.push(['tech-debt', 3]);
  const out = new Set();
  while (out.size < n) out.add(weighted(pool));
  return [...out];
}

// Snap a ms timestamp into business-ish hours (Mon–Fri 09:00–18:00 UTC), always
// forward, so transition chains stay monotonic.
function businessSnap(ms) {
  for (let guard = 0; guard < 5; guard++) {
    const d = new Date(ms);
    const day = d.getUTCDay(), h = d.getUTCHours();
    if (day === 6) { ms = startOfDayHour(ms + 2 * DAY, 9); continue; }
    if (day === 0) { ms = startOfDayHour(ms + DAY, 9); continue; }
    if (h < 9) { ms = startOfDayHour(ms, 9); continue; }
    if (h >= 18) { ms = startOfDayHour(ms + DAY, 9); continue; }
    break;
  }
  return ms + Math.floor(rnd() * 4 * 3600000); // jitter within the working day
}
function startOfDayHour(ms, hour) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, Math.floor(rnd() * 50));
}

function iso(ms) { return new Date(ms).toISOString().slice(0, 23); }

// --- dwell models (days) ------------------------------------------------------
// Dwell mass deliberately sits in the WAIT stages (Code Review / Ready for
// Release — seeded as wait categories by the sample load path), not In Progress:
// aggregate Flow Efficiency = touch/cycle must land in the realistic
// knowledge-work band (~15–40%; Vacanti: inattentive teams 5–15%, >40% rare),
// not the ~100% a raw all-active import reads. It also IS the demo's
// review-bottleneck story — the aging pile and the FE number agree.
const QUEUE = { Bug: [1.5, 1.0], Story: [6, 1.1], Task: [4, 0.9], Enhancement: [12, 1.2] };
const INPROG = { Bug: [1.0, 0.8], Story: [1.9, 0.8], Task: [1.4, 0.7], Enhancement: [1.7, 0.7] };
const REVIEW = { Bug: [2.2, 0.8], Story: [5.5, 0.8], Task: [3.5, 0.8], Enhancement: [4.5, 0.8] };

// Build the post-commitment status/dwell chain for a worked item.
// Returns [{status, days}, …] from 'Selected for Development' onward (Done excluded).
function buildChain(type) {
  const chain = [];
  chain.push({ status: 'Selected for Development', days: logn(0.8, 0.8) });
  chain.push({ status: 'In Progress', days: logn(...INPROG[type]) });
  if (rnd() < 0.04) { // decommit: parked back in Selected mid-flight, then resumed
    chain.push({ status: 'Selected for Development', days: logn(8, 0.6) });
    chain.push({ status: 'In Progress', days: logn(...INPROG[type]) * 0.6 });
  }
  chain.push({ status: 'Code Review', days: logn(...REVIEW[type]) });
  if (rnd() < 0.15) { // review bounce: back to dev, then re-review
    chain.push({ status: 'In Progress', days: logn(0.8, 0.7) });
    chain.push({ status: 'Code Review', days: logn(1.5, 0.8) });
  }
  const testP = type === 'Bug' ? 0.4 : 0.6;
  if (rnd() < testP) chain.push({ status: 'Testing', days: logn(0.8, 0.8) });
  if (rnd() < 0.7) chain.push({ status: 'Ready for Release', days: logn(2.5, 1.0) });
  return chain;
}

// A Task is a counted work item, so every type here is in the default view.
const issueType = () => weighted([['Bug', 38], ['Task', 12], ['Story', 43], ['Enhancement', 7]]);

// --- issue assembly -----------------------------------------------------------
const issues = []; // {key,type,status,resolution,created,resolved,scc,labels,flagged,transitions:[{from,to,at,author}]}
let keyN = 0;
const nextKey = () => `NOVA-${++keyN}`;

// Walk a chain from a commitment timestamp; emit transitions. Returns end ms.
function emitChain(issue, commitMs, chain, terminal) {
  let prev = 'Backlog', t = commitMs;
  for (const seg of chain) {
    t = businessSnap(t);
    issue.transitions.push({ from: prev, to: seg.status, at: t, author: pick(AUTHORS) });
    prev = seg.status;
    t += seg.days * DAY;
  }
  if (terminal) {
    t = businessSnap(t);
    issue.transitions.push({ from: prev, to: terminal, at: t, author: pick(AUTHORS) });
    issue.status = terminal;
    return t;
  }
  issue.status = prev;
  return t;
}

function finalize(issue) {
  issue.transitions.sort((a, b) => a.at - b.at);
  // businessSnap only ever snaps FORWARD, so a chain crossing several weekends
  // accumulates late drift — without this clamp a handful of items "complete"
  // days after the anchor, i.e. in the demo's future. Walk back from the last
  // transition: cap everything at anchor−2h, keep ≥30min between neighbours.
  let cap = CAP;
  for (let i = issue.transitions.length - 1; i >= 0; i--) {
    const tr = issue.transitions[i];
    if (tr.at > cap) tr.at = cap;
    cap = tr.at - 30 * 60000;
  }
  // Terminal items resolve exactly when their final transition lands (post-clamp).
  if ((issue.status === 'Done' || issue.status === 'Cancelled') && issue.transitions.length) {
    issue.resolved = issue.transitions[issue.transitions.length - 1].at;
  }
  // Created must precede the first transition — the backward clamp (and a long
  // queue draw against the START floor) can otherwise leave history before birth.
  if (issue.transitions.length) {
    issue.created = Math.min(issue.created, issue.transitions[0].at - 3600000);
  }
  // Status Category Changed = last transition that crossed a Jira category edge.
  let scc = issue.created;
  let prevCat = 'To Do';
  for (const tr of issue.transitions) {
    const c = CAT[tr.to];
    if (c !== prevCat) { scc = tr.at; prevCat = c; }
  }
  issue.scc = scc;
  issues.push(issue);
}

// 1) Completed work, throughput-first: weekly target ramps ~7 → ~14 with noise
//    and a holiday dip, completions placed on weekdays, history built backwards.
for (let w = 0; w < 40; w++) {
  const ramp = 7 + (w / 39) * 7;
  const weekStart = START + w * 7 * DAY;
  // holiday dip: the two weeks around Dec 25 / Jan 1 run at ~30%
  const mid = new Date(weekStart + 3 * DAY);
  const isHoliday = (mid.getUTCMonth() === 11 && mid.getUTCDate() >= 18) ||
                    (mid.getUTCMonth() === 0 && mid.getUTCDate() <= 4);
  // tight weekly noise: the MC how-many/when histograms are sums over this
  // history, and a calmer pool reads as the clean near-symmetric bell it should
  let target = Math.round(ramp * (isHoliday ? 0.3 : 1) + (rnd() * 2.4 - 1.2));
  target = Math.max(isHoliday ? 1 : 3, target);
  for (let i = 0; i < target; i++) {
    const type = issueType();
    const doneMs = businessSnap(weekStart + Math.floor(rnd() * 5) * DAY + (10 + rnd() * 7) * 3600000);
    if (doneMs > CAP) continue;
    const chain = buildChain(type);
    const chainDays = chain.reduce((s, c) => s + c.days, 0);
    const commitMs = doneMs - chainDays * DAY;
    const queueDays = logn(...QUEUE[type]);
    // floor at the history window's edge, but NEVER at/after commitment — an
    // early-week item with a long chain draw can push commitMs below the floor
    const created = Math.min(commitMs - 0.25 * DAY,
                             Math.max(START - 25 * DAY, commitMs - queueDays * DAY));
    const issue = { key: nextKey(), type, created, resolution: 'Done', resolved: null,
                    labels: sampleLabels(type), flagged: false, transitions: [] };
    const end = emitChain(issue, commitMs, chain, 'Done');
    // businessSnap drifts forward over weekends; a chain that lands past the
    // freshness boundary is dropped, NOT clamped — clamping piled them all onto
    // "today" and the throughput chart's final week read as a fake 2x spike.
    // (Key gaps from drops are fine — real boards have them.)
    if (end > CAP) continue;
    issue.resolved = end;
    finalize(issue);
  }
}

// 2) WIP now — the aging chart's cast. Spread echoes the review-bottleneck story.
//    ages = days since entering the CURRENT stage (young-skewed + outliers).
const WIP_PLAN = [
  ['In Progress', 11, () => logn(2.5, 0.9)],
  ['Code Review', 9, () => logn(4, 0.9)],   // the pile-up
  ['Testing', 4, () => logn(2, 0.8)],
  ['Ready for Release', 4, () => logn(3, 1.0)],
];
for (const [stage, count, ageGen] of WIP_PLAN) {
  for (let i = 0; i < count; i++) {
    const type = issueType();
    const stageAge = Math.min(ageGen(), 25);
    const stageEntered = ANCHOR - stageAge * DAY;
    // history up TO the current stage — stop before anything DOWNSTREAM of it:
    // when buildChain rolled a path without the target stage (Testing is
    // probabilistic), naively keeping the whole chain emitted a backward
    // Ready-for-Release -> Testing hop (a rework loop the team never made)
    const STAGE_ORDER = ['Selected for Development', 'In Progress', 'Code Review', 'Testing', 'Ready for Release'];
    const want = STAGE_ORDER.indexOf(stage);
    const full = buildChain(type);
    const upto = [];
    for (const seg of full) {
      if (STAGE_ORDER.indexOf(seg.status) > want) break;
      upto.push(seg);
      if (seg.status === stage) break;
    }
    if (!upto.some(s => s.status === stage)) upto.push({ status: stage, days: 0 });
    const priorDays = upto.slice(0, -1).reduce((s, c) => s + c.days, 0);
    const commitMs = stageEntered - priorDays * DAY;
    const created = commitMs - logn(...QUEUE[type]) * DAY;
    const issue = { key: nextKey(), type, created, resolution: '', resolved: null,
                    labels: sampleLabels(type), flagged: false, transitions: [] };
    upto[upto.length - 1].days = 0; // chain walker stops AT the stage; entry time is what matters
    emitChain(issue, commitMs, upto, null);
    finalize(issue);
  }
}
// 2b) three handcrafted aging outliers — the drill-down's demo stars, two flagged
const OUTLIERS = [
  { stage: 'Code Review', stageAge: 38, type: 'Story', flag: true,  label: 'payments' },
  { stage: 'Code Review', stageAge: 55, type: 'Story', flag: true,  label: 'platform' },
  { stage: 'In Progress', stageAge: 30, type: 'Bug',   flag: false, label: 'checkout' },
];
for (const o of OUTLIERS) {
  const stageEntered = ANCHOR - o.stageAge * DAY;
  const chain = [
    { status: 'Selected for Development', days: logn(1, 0.5) },
    { status: 'In Progress', days: o.stage === 'In Progress' ? 0 : logn(4, 0.4) },
  ];
  if (o.stage === 'Code Review') chain.push({ status: 'Code Review', days: 0 });
  const priorDays = chain.slice(0, -1).reduce((s, c) => s + c.days, 0);
  const commitMs = stageEntered - priorDays * DAY;
  const created = commitMs - logn(10, 0.4) * DAY;
  const issue = { key: nextKey(), type: o.type, created, resolution: '', resolved: null,
                  labels: [o.label], flagged: o.flag, transitions: [] };
  emitChain(issue, commitMs, chain, null);
  finalize(issue);
}
// one flagged NON-outlier so the blocked cluster isn't only ancient items
{
  const stageEntered = ANCHOR - 6 * DAY;
  const issue = { key: nextKey(), type: 'Bug', created: stageEntered - 2 * DAY,
                  resolution: '', resolved: null, labels: ['customer-request'],
                  flagged: true, transitions: [] };
  emitChain(issue, stageEntered, [{ status: 'Selected for Development', days: 0.3 },
                                  { status: 'In Progress', days: 0 }], null);
  finalize(issue);
}

// 2c) three long-haul completions — the scatter's right-tail stars (a demo with
//     no slog items hides what the 95th-percentile band is FOR)
const SLOGS = [
  { type: 'Story', queue: 45, doneAgo: 25, label: 'platform' },
  { type: 'Story', queue: 30, doneAgo: 70, label: 'payments' },
  { type: 'Enhancement', queue: 55, doneAgo: 12, label: 'reporting' },
];
for (const s of SLOGS) {
  const doneMs = businessSnap(ANCHOR - s.doneAgo * DAY);
  const chain = [
    { status: 'Selected for Development', days: logn(2, 0.4) },
    { status: 'In Progress', days: logn(14, 0.3) },
    { status: 'Code Review', days: logn(6, 0.4) },
    { status: 'In Progress', days: logn(3, 0.3) },   // review bounce — slogs rework
    { status: 'Code Review', days: logn(2, 0.3) },
    { status: 'Testing', days: logn(4, 0.3) },
    { status: 'Ready for Release', days: logn(5, 0.4) },
  ];
  const chainDays = chain.reduce((a, c) => a + c.days, 0);
  const commitMs = doneMs - chainDays * DAY;
  const created = commitMs - s.queue * DAY;
  const issue = { key: nextKey(), type: s.type, created, resolution: 'Done', resolved: null,
                  labels: [s.label], flagged: false, transitions: [] };
  issue.resolved = emitChain(issue, commitMs, chain, 'Done');
  finalize(issue);
}

// 3) Discarded — killed straight out of Backlog (never committed → healthy triage)
for (let i = 0; i < 16; i++) {
  const created = START + rnd() * 260 * DAY;
  const killAt = businessSnap(created + logn(12, 1.0) * DAY);
  if (killAt > CAP) continue;
  const type = weighted([['Bug', 30], ['Story', 35], ['Task', 20], ['Enhancement', 15]]);
  const issue = { key: nextKey(), type, created, resolution: "Won't Do", resolved: killAt,
                  labels: sampleLabels(type), flagged: false, transitions: [] };
  issue.transitions.push({ from: 'Backlog', to: 'Cancelled', at: killAt, author: pick(AUTHORS) });
  issue.status = 'Cancelled';
  finalize(issue);
}

// 4) Abandoned — crossed commitment, then cancelled (the waste signal)
for (let i = 0; i < 7; i++) {
  const created = START + rnd() * 230 * DAY;
  const commitMs = businessSnap(created + logn(5, 0.8) * DAY);
  const chain = [
    { status: 'Selected for Development', days: logn(1, 0.6) },
    { status: 'In Progress', days: logn(6, 0.8) },
  ];
  if (rnd() < 0.4) chain.push({ status: 'Code Review', days: logn(3, 0.7) });
  const type = weighted([['Story', 60], ['Task', 15], ['Bug', 25]]);
  const issue = { key: nextKey(), type, created, resolution: "Won't Do", resolved: null,
                  labels: sampleLabels(type), flagged: false, transitions: [] };
  const end = emitChain(issue, commitMs, chain, 'Cancelled');
  issue.resolved = end;
  if (end <= CAP) finalize(issue); // a cancel landing past the boundary is just dropped
}

// 5) Backlog standing pool (arrivals without departures yet) + the recent
//    bug-arrival spike ("release fallout") feeding the Quality charts.
for (let i = 0; i < 58; i++) {
  const ageDays = Math.min(logn(18, 1.1), 180); // young-skewed, some old strays
  const created = ANCHOR - ageDays * DAY;
  // backlogs hold mostly features — bugs either get triaged into work or killed,
  // so the standing pool skews Story/Task (keeps the "Open now" bug count honest)
  const type = weighted([['Story', 45], ['Task', 15], ['Enhancement', 20], ['Bug', 20]]);
  const issue = { key: nextKey(), type, created, resolution: '', resolved: null,
                  labels: sampleLabels(type), flagged: false, transitions: [] };
  issue.status = 'Backlog';
  finalize(issue);
}
for (let i = 0; i < 9; i++) { // spike: open bugs created in the last ~3 weeks
  const created = ANCHOR - (3 + rnd() * 18) * DAY;
  const issue = { key: nextKey(), type: 'Bug', created, resolution: '', resolved: null,
                  labels: rnd() < 0.6 ? ['customer-request'] : sampleLabels('Bug'),
                  flagged: false, transitions: [] };
  if (rnd() < 0.3) {
    issue.transitions.push({ from: 'Backlog', to: 'Selected for Development',
                             at: businessSnap(created + logn(2, 0.5) * DAY), author: pick(AUTHORS) });
    issue.status = 'Selected for Development';
  } else {
    issue.status = 'Backlog';
  }
  finalize(issue);
}

// --- issue metadata (Summary / Assignee / Priority) ---------------------------
// Assigned AFTER all flow generation is complete so these draws never shift
// the flow-shaping PRNG (transitions, labels, dates are locked in above).
// Selection is purely key-number-based (deterministic, no PRNG calls) so
// regeneration always produces the same assignments for the same issue.
const SUMMARIES = {
  Bug: [
    'Checkout: expired card tokens not retried on first failure',
    'Session timeout clears cart without warning',
    'Mobile: double-tap checkout submits duplicate order',
    'Payment status stuck on Processing after network drop',
    'Onboarding email not sent when signup uses SSO',
    'Reports export hangs on datasets over 10k rows',
    'Address autocomplete drops street number on mobile',
    'Refund confirmation email missing order line items',
    'Dark mode: input borders invisible on payment form',
    'Push notification deep-link opens wrong order detail',
    'Currency rounding error on multi-item checkout totals',
    'Account merge loses saved payment methods',
    'Search results not updated after applying filters',
    'Password reset link expires too quickly',
    'iOS: back-gesture during checkout loses shipping address',
    'Error message truncated on narrow viewports',
    'Draft orders not visible in seller dashboard after save',
    'Notification badge count not reset after read',
  ],
  Story: [
    'Add multi-currency display to checkout and order history',
    'Redesign onboarding wizard with progress indicator',
    'Build revenue trend chart for seller dashboard',
    'Implement real-time order status updates via WebSocket',
    'Add saved payment methods to express checkout',
    'Support Apple Pay and Google Pay in mobile checkout',
    'Launch guest checkout without account creation',
    'Build label printing workflow for fulfilment team',
    'Add bulk order export to seller tools',
    'Introduce tiered pricing rules for B2B customers',
    'Create in-app announcement banner for release notes',
    'Build return and refund request flow for buyers',
    'Add sprint goal visibility to team overview',
    'Implement CSV upload for bulk product catalog updates',
    'Build seller payout dashboard with monthly breakdown',
    'Add role-based access control to admin panel',
    'Introduce A/B test framework for onboarding copy',
    'Build webhook delivery log with replay support',
    'Add two-factor authentication via authenticator app',
    'Create public status page for platform health',
    'Implement smart order batching for same-day delivery',
    'Add inventory low-stock alerts via email and Slack',
    'Build review and rating system for product listings',
  ],
  Task: [
    'Upgrade auth library from v3 to v4',
    'Migrate legacy payment adapter to new SDK',
    'Remove deprecated v1 search endpoints',
    'Add structured logging to checkout service',
    'Rotate API keys for third-party integrations',
    'Set up end-to-end test coverage for order flow',
    'Clean up unused feature flags from Q3',
    'Consolidate duplicate address-validation helpers',
    'Document rate-limiting policy for public API',
    'Archive completed sprints in project board',
    'Bump Node runtime to LTS',
    'Enable Dependabot for security patch PRs',
    'Reduce Docker image size for faster CI',
    'Extract payment-method component into shared library',
    'Audit and tighten Content-Security-Policy headers',
  ],
  Enhancement: [
    'Improve mobile checkout load time by 30%',
    'Add export to PDF for monthly reports',
    'Surface estimated delivery date earlier in cart',
    'Pre-fill shipping address from account on checkout',
    'Add keyboard shortcut navigation to seller dashboard',
    'Show order count badge on fulfilment queue tab',
    'Make error messages actionable with suggested fixes',
    'Add dark mode support to email templates',
    'Persist filter selections across page navigation',
    'Show live character count on product description field',
    'Add copy-link button to share orders with support',
    'Surface most-used reports on seller home screen',
  ],
};
// Critical·High·High·High·Medium(x5)·Low·Low — realistic distribution.
const PRIORITY_POOL = ['Critical', 'High', 'High', 'High',
  'Medium', 'Medium', 'Medium', 'Medium', 'Medium', 'Low', 'Low'];

// --- CSV emission (exact API-transition-export schema, FIXTURES.md §2) --------
// THREE 'Labels' columns, duplicated like a real Jira export: PapaParse renames
// duplicates to Labels_1/Labels_2 and collectMultiValue merges them back into a
// label ARRAY. (A single space-joined cell reads as ONE composite label and
// wrecks the Label breakdown lens — caught in review.)
const HEADER = ['Key', 'Issue Type', 'Status', 'Status Category', 'Status Category Changed',
  'Created', 'Updated', 'Resolved', 'Resolution', 'Summary', 'Assignee', 'Reporter', 'Priority',
  'Labels', 'Labels', 'Labels', 'Project',
  'Custom field (Flagged)',
  'Status Transition.from', 'Status Transition.to', 'Status Transition.date',
  'Status Transition.authorDisplayName'];
const esc = v => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;

const lines = [HEADER.join(',')];
let nIssues = 0, nTrans = 0;
for (const it of issues.sort((a, b) => a.created - b.created)) {
  nIssues++;
  const lab = Array.isArray(it.labels) ? it.labels : [];
  const kn = parseInt(it.key.split('-')[1], 10);
  const pool = SUMMARIES[it.type] || SUMMARIES.Story;
  const summary = pool[kn % pool.length];
  // Assignee = who first picked it up; empty for pure-backlog (no transitions).
  const assignee = it.transitions.length > 0 ? it.transitions[0].author : '';
  // Reporter: deterministic from issue key number (no PRNG draw), same author pool.
  const reporter = AUTHORS[kn % AUTHORS.length];
  const priority = PRIORITY_POOL[(kn * 7) % PRIORITY_POOL.length];
  // Updated: last transition date, or created for pure-backlog items.
  const updatedMs = it.transitions.length > 0
    ? it.transitions[it.transitions.length - 1].at
    : it.created;
  const base = [it.key, it.type, it.status, CAT[it.status], iso(it.scc), iso(it.created),
    iso(updatedMs), it.resolved ? iso(it.resolved) : '', it.resolution,
    summary, assignee, reporter, priority,
    lab[0] || '', lab[1] || '', lab[2] || '', 'NOVA',
    it.flagged ? 'Impediment' : ''];
  if (it.transitions.length === 0) {
    lines.push([...base, '', '', '', ''].map(esc).join(','));
  } else {
    for (const tr of it.transitions.sort((a, b) => a.at - b.at)) {
      nTrans++;
      lines.push([...base, tr.from, tr.to, iso(tr.at), tr.author].map(esc).join(','));
    }
  }
}

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'jira_demo_showcase.csv');
writeFileSync(out, lines.join('\n') + '\n');
console.log(`wrote ${out}: ${nIssues} issues, ${nTrans} transitions, ${lines.length - 1} rows, anchor ${iso(ANCHOR)}`);
