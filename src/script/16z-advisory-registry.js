// ============================================================================
// ADVISORY REGISTRY
// ============================================================================
// ONE ordered table, `ADVISORIES`, that both the notifications tray
// (getActiveAdvisories(), 17-notifications-tray.js) and refresh()
// (11b-refresh.js) iterate, instead of each hand-listing every advisory
// separately (a two-place edit that can — and did — drift). The
// table order is simultaneously the TRAY-REGISTRY order (bell/panel listing)
// and the DOM RENDER order (refresh()'s inline banner stack), so reordering
// an advisory is a one-line move here rather than a synchronized edit in two
// files.
//
// Each entry is `{ id, tier, startsInline?, render, tray }`:
//   • id     — the advisory id string (the key in state.dismissedNotifs / expandedNotifs).
//   • tier   — classifies the advisory: 1 (misleading-input honesty detail) or 2 (config
//     suggestion). It orders the advisory on phone (syncPhoneContentPriority: Tier 1 ahead
//     of the Predictability headline, Tier 2 after the KPIs); it does NOT decide the
//     fresh-load collapse default.
//   • startsInline — decides the fresh-load default: true renders the advisory inline,
//     absent starts it in the notification bell. Only board-disclosure (the board-setup
//     review) declares it. isNotifCollapsed/setNotifCollapsed in 17-notifications-tray.js
//     read `advisoryById(id)?.startsInline`.
//   • render — the existing renderXBanner() function, called unconditionally
//     (each renderer re-checks its own condition and clears its own DOM slot).
//   • tray   — () => ({ label }) | null; returns the tray descriptor when the
//     advisory's condition currently holds, else null.
//
// The declarative `defineAdvisory({...})` entries have the registry own the slot
// lookup, the collapse gate, the memo, and the render, and their
// per-advisory files keep only the pure detectX(...) + constants. `defineAdvisory`
// takes the OPTIONAL `memoInputs` (an unmemoised cheap detector re-runs each call)
// and `afterRender(slot, v)` hook (post-render wiring, e.g. an action button's
// click listener). `board-disclosure` is the one entry that stays bespoke
// `{ render, tray }` — its render isn't a renderPageBanner banner.

// Memoise a detector on the shallow identity of its declared inputs. First call always
// computes; a null result is cached; recompute only when a declared input changes identity.
/** @template T @param {() => T} compute @param {() => unknown[]} inputs @returns {() => T} */
function memoAdvisory(compute, inputs) {
  /** @type {{key: unknown[], value: T}|null} */
  let last = null;
  return function () {
    const key = inputs();
    if (last && key.length === last.key.length && key.every((v, i) => v === (/** @type {{key: unknown[], value: T}} */ (last)).key[i])) return last.value;
    last = { key, value: compute() };
    return last.value;
  };
}
// Derive the DOM bannerId from a kebab-case advisory id: 'header-recognition' -> 'headerRecognitionBanner'.
/** @param {AdvisoryId} id @returns {BannerId} */
function bannerIdFromId(id) { return `${id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())}Banner`; }

// A fully declarative advisory: the registry owns the slot lookup, the collapse gate,
// the memo, and the render. Each advisory declares only detect + memoInputs + label + banner
// (+ optional afterRender for post-render wiring, e.g. an action button's click listener,
// and optional affects(v): only the measures the banner copy itself names as limited).
// memoInputs is OPTIONAL — omit it for a cheap detector that's fine re-running on every call
// (memoAdvisory's inputs() would throw on an undefined declaration, so skip it entirely).
// notifId is ALWAYS `id` (never pass it — a hand-typed notifId could drift from id).
// bannerId defaults to bannerIdFromId(id) and stateKey
// defaults to `${bannerId}Expanded`; pass bannerId/stateKey ONLY to override a DOM id that
// predates this convention (cfd-dysfunction, off-board-statuses) — banner(v) returns
// none of the three, so every conforming entry states just its content.
/** @template {AdvisoryId} Id @template V @param {AdvisoryDefinition<Id, V>} definition @returns {RegisteredAdvisory<Id, V>} */
function defineAdvisory({ id, tier, slotId, detect, memoInputs, label, banner, afterRender, affects, bannerId, stateKey }) {
  const memoDetect = memoInputs ? memoAdvisory(detect, memoInputs) : detect;
  const resolvedBannerId = bannerId || bannerIdFromId(id);
  /** @type {BannerStateKey} */
  const resolvedStateKey = stateKey || `${resolvedBannerId}Expanded`;
  return {
    id, tier, slotId,
    notifId: id,
    bannerId: resolvedBannerId,
    stateKey: resolvedStateKey,
    detect: memoDetect,
    // Exposed ONLY for the memoInputs-completeness contract test
    // (scripts/lib/uploaded-advisories.test.mjs) — not read at runtime. The memoised `detect`
    // hides both the raw detector and the input declaration in a closure, so the test
    // can't otherwise scan which state slices each detector reads vs. declares.
    _rawDetect: detect,
    memoInputs,
    tray: () => { const v = memoDetect(); return v ? { label: label(v) } : null; },
    render: () => {
      const slot = document.getElementById(slotId);
      if (!slot) return;
      const v = memoDetect();
      if (!v || isNotifCollapsed(id)) { setHtml(slot, html``); return; }
      // Resolved ids come AFTER the spread so a stray banner(v) key can never override the
      // centrally-derived DOM ids — structurally enforces that invariant, not by convention.
      renderPageBanner(slot, { ...banner(v), notifId: id, bannerId: resolvedBannerId, stateKey: resolvedStateKey });
      if (afterRender) afterRender(slot, v);
    },
    // Follows activeness, never the collapse state: a limitation holds wherever the reader put its banner.
    limits: () => { const v = memoDetect(); return v && affects ? affects(v) : []; },
  };
}

// merge a live pull's raw error kinds into friendly phrases with summed counts,
// sorted count desc then phrase asc. Each raw kind is mapped by liveKindFriendlyLabel
// (01-live-connect.js — a fixed phrase set, never the raw kind string), so two kinds that
// map to one phrase (e.g. http-500 + http-502 → "server error") collapse into one entry.
// [] when there are no kinds. Shared by the reasons line + the tailored remediation below.
/** @param {LivePartialKinds} kinds */
function livePartialKindsByPhrase(kinds) {
  if (!Array.isArray(kinds) || !kinds.length) return [];
  const byPhrase = new Map();
  for (const { kind, count } of kinds) {
    const phrase = liveKindFriendlyLabel(kind);
    byPhrase.set(phrase, (byPhrase.get(phrase) || 0) + count);
  }
  return [...byPhrase.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// The one-line "reasons" the banner leads with, e.g. `Reasons: not permitted (2), network error (1).`
// null when there are no kinds — the caller falls back to today's count-only copy, never a fabricated kind.
/** @param {LivePartialKinds} kinds @returns {SafeHtml|null} */
function livePartialReasons(kinds) {
  const entries = livePartialKindsByPhrase(kinds);
  if (!entries.length) return null;
  const parts = entries.map(([phrase, n], i) => html`${i ? ', ' : ''}<strong>${phrase}</strong> (${n})`);
  return html`Reasons: ${parts}.`;
}

// The "What to do" line, tailored to the DOMINANT failure kind (highest count). Keyed on the
// same fixed phrase set; advice is grounded in each kind's HTTP/Jira semantics — auth → reconnect,
// forbidden → permissions, rate-limited → wait, network → connection. null when there are no kinds
// OR the top kind is the catch-all "other error" → the caller uses the generic default copy.
/** @type {Readonly<Record<string, string>>} */
const LIVE_PARTIAL_REMEDIATION = {
  'authentication failed': 'Reconnect to Jira — your session or API token has likely expired or been revoked.',
  'not permitted': "Check that your account can read those issues' history (the Development / changelog permission); an admin may need to approve access.",
  'network error': 'Check your network connection, then refresh the board to retry.',
  'server error': 'Jira returned a transient error. Refresh the board to retry; if it persists, try again later.',
  'unexpected response': 'Jira returned an unexpected response. Refresh the board to retry; if it persists, try again later.',
  'too much history': 'Some issues have unusually large change histories. Refresh the board to retry.',
};
/** @param {LivePartialKinds} kinds */
function livePartialRemediation(kinds) {
  const entries = livePartialKindsByPhrase(kinds);
  if (!entries.length) return null;
  if (entries[0][0] === 'rate-limited') return livePartialThrottleRemediation(kinds);
  return LIVE_PARTIAL_REMEDIATION[entries[0][0]] || null;
}

// How long Jira asked to wait, in words: a known Retry-After of seconds, or null when Jira gave none.
/** @param {number|null} seconds */
function liveWaitPhrase(seconds) {
  if (seconds === null) return 'a minute';
  if (seconds <= 90) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return `${Math.ceil(seconds / 60)} minutes`;
}

// A throttled issue's kind text ends with ` retry=N` (Jira's Retry-After in seconds) when Jira gave
// one, then ` offer-token` when an API token gets past the limit. The banner waits out the longest
// retry and offers the token when any throttled issue did. Only the number and the flag are read.
/** @param {LivePartialKinds} kinds */
function livePartialThrottleRemediation(kinds) {
  let retry = null;
  let offerToken = false;
  for (const { kind } of kinds || []) {
    if (liveKindFriendlyLabel(kind) !== 'rate-limited') continue;
    const seconds = Number(/ retry=(\d+)(?: offer-token)?$/.exec(kind)?.[1]);
    if (Number.isSafeInteger(seconds) && (retry === null || seconds > retry)) retry = seconds;
    if (/ offer-token$/.test(kind)) offerToken = true;
  }
  const wait = liveWaitPhrase(retry);
  return offerToken
    ? `Jira is limiting requests. Wait ${wait} and refresh the board to retry, or disconnect and sign in with your email and an API token.`
    : `Jira is limiting requests. Wait ${wait}, then refresh the board to retry.`;
}

// The Map labels editor exists only for a Project with items GitHub gives no Issue Type and a label on them to map.
// The read note and the Filters drawer's Source section both decide on this one condition.
/** @param {GithubTypePlacement} placement */
function githubLabelEditorAvailable(placement) { return placement.untyped > 0 && placement.labels.length > 0; }

// Shared warning icon: one constant, so every Tier-1 honesty banner draws the same symbol.
const WARNING_TRIANGLE_ICON = icon('warning');

const ADVISORIES = [
  /** @type {BoardDisclosureAdvisory} */ ({
    id: 'board-disclosure',
    tier: 1,
    startsInline: true,
    // slotId is slot-generation metadata only — board-disclosure stays bespoke (renderBoardDisclosure
    // renders its own strip into this slot, not a renderPageBanner banner). renderDashboard generates
    // the slot <div>s from every entry with a slotId, so this must be present or the slot vanishes.
    slotId: 'pageBoardDisclosure',
    render: () => {
      if (state.githubRepository || isNotifCollapsed('board-disclosure')) { const slot = document.getElementById('pageBoardDisclosure'); if (slot) setHtml(slot, html``); }
      else renderBoardDisclosure();
    },
    tray: () => {
      if (state.githubRepository || !boardDisclosureActive()) return null;
      // When inference found no Done category (degenerate "all-active" import), the
      // disclosure is escalated — the bell label leads with that, not the neutral summary.
      let label;
      if (computeDegenerateActiveAdvisory()) {
        label = 'No Done category recognised — review your board setup';
      } else {
        label = 'How Flowgauge read your board';
        const offBoard = detectOffBoardStatuses();
        if (offBoard.length > 0) label += ` (${offBoard.length} status${offBoard.length === 1 ? '' : 'es'} not on your board)`;
      }
      return { label };
    },
  }),
  defineAdvisory({
    id: 'header-recognition',
    tier: 1,
    slotId: 'pageHeaderRecognitionBanner',
    // a GitHub Project read is not a file and not a Jira board, so an advisory that
    // describes a CSV's shape or a Jira export is FALSE there. state.liveActive stays false on
    // that source (it must not offer a Jira refresh or eject), so the liveActive gates below do
    // NOT cover it — state.githubProject is the dataset-level discriminator, and it is read
    // INLINE in each gated detect rather than behind a shared `isGithubSource()` helper: the
    // memoInputs-completeness test scans each raw detector's SOURCE TEXT, so a read hidden in a
    // helper would be invisible to it and would silently disable that guard on every gate at
    // once. FOUR detectors are gated (header-recognition, charset, subtask-rollup,
    // export-recency) — the ones that can fire here AND would then say something false.
    // csv-parse-errors, date-parse and multi-project cannot fire on this source at all (no Papa
    // errors, no month-name date cell, no resolvable project key), so they get no gate that
    // could never execute; github-projects.spec.ts pins their silence instead. cfd-dysfunction
    // deliberately stays UNgated even though it fires here: its copy names only Created, Done,
    // WIP and the CFD / Aging charts — no file, no export, no Jira field — and its bands are
    // built from EXACT arrival and departure stamps (createdAt, and the closedAt the adapter
    // writes to Resolved for every closed issue), never from a reconstructed status history.
    // Gating it would suppress a true, actionable signal, which is the opposite of the point.
    detect: () => (state.githubProject || state.githubRepository) ? null : detectUnrecognisedHeaders(state.rows),
    memoInputs: () => [state.rows, state.githubProject, state.githubRepository],
    label: () => 'Column headers weren’t recognised',
    banner: () => ({
      iconSvg: WARNING_TRIANGLE_ICON,
      headline: 'These column headers don’t look like a standard Jira export',
      bodyLines: [
        html`Almost no rows have a readable created date, status category, or issue type, which usually means the column names don’t match what Flowgauge expects.`,
        html`If your Jira isn’t in English, the field names will be in your language and won’t be recognised.`,
      ],
      detailHtml: html`<h5>Why this matters</h5>
          <p>Flowgauge matches Jira’s standard English column names (Created, Status Category, Issue Type, and so on). When the headers are in another language, or the file isn’t a Jira issue export, those columns aren’t found and almost every metric is left empty.</p>
          <h5>What to do</h5>
          <p>Switch your Jira personal language to English, then re-export so the field names come out in English. If this isn’t a Jira export, upload a Jira issue CSV (Export Excel CSV, all fields).</p>`,
      expandLabel: 'Why?',
    }),
  }),
  defineAdvisory({
    id: 'csv-parse-errors',
    tier: 1,
    slotId: 'pageCsvParseErrorsBanner',
    affects: () => ['throughput', 'lead-time', 'forecast'],
    detect: () => detectCsvParseErrors(/** @type {CsvParseError[]} */ (state.csvParseErrors)),
    memoInputs: () => [state.rows],
    label: () => 'CSV file didn’t load cleanly',
    banner: (v) => {
      const where = v.firstRow != null ? ` (first around row ${v.firstRow})` : '';
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'This CSV didn’t load cleanly',
        bodyLines: [
          html`${v.count} row${v.count === 1 ? '' : 's'} in this file couldn’t be read as proper CSV${where}: usually a truncated download, an edit in a spreadsheet that broke a quoted cell, or columns that don’t line up with the header.`,
          html`Affected rows may be dropped or mis-read, so the metrics here could be computed over incomplete or shifted data. Treat the numbers with caution until the file is re-exported.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>These numbers are only as trustworthy as the rows behind them. When a CSV is malformed, rows can silently drop out or shift, and a throughput, lead-time, or forecast figure computed over that set is quietly wrong rather than honestly empty.</p>
          <h5>What to do</h5>
          <p>Re-export straight from Jira (Export, then Export Excel CSV (all fields)) without opening the file in a spreadsheet first, then re-upload. If it keeps happening the download may have been cut off mid-transfer, so try exporting again.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'charset',
    tier: 1,
    slotId: 'pageCharsetBanner',
    // A Project read is decoded JSON over HTTPS, never a file with an encoding to fix;
    // a live Jira read is the same, so a replacement character there is in the issue itself.
    detect: () => (state.liveActive || state.githubProject || state.githubRepository) ? null : detectCharsetMojibake(state.rawRows),
    memoInputs: () => [state.rows, state.githubProject, state.githubRepository],
    label: () => 'File text may be garbled (possibly not UTF-8)',
    banner: () => ({
      iconSvg: WARNING_TRIANGLE_ICON,
      headline: 'This file may not be UTF-8',
      bodyLines: [
        html`Some text in this file came through garbled, which usually means it was saved in a non-UTF-8 encoding (often a re-save through older spreadsheet software).`,
        html`Names, labels and summaries may show the wrong characters. Your numbers are not affected. Dates and counts read normally.`,
      ],
      detailHtml: html`<h5>Why this matters</h5>
          <p>Flowgauge reads files as UTF-8, the encoding Jira always exports. When a file was re-saved in a different encoding (such as Windows-1252 or Latin-1), accented characters can't be read back and appear as replacement marks (�). This affects only how text is displayed and filtered. Every metric is computed from dates and counts, which are not affected.</p>
          <h5>What to do</h5>
          <p>Re-export the data straight from Jira (its export is always UTF-8), or re-save the file as UTF-8, then load it again.</p>`,
      expandLabel: 'Why?',
    }),
  }),
  defineAdvisory({
    id: 'date-parse',
    tier: 1,
    slotId: 'pageDateParseBanner',
    affects: () => ['throughput', 'forecast', 'work-item-age'],
    detect: () => computeAdvisory('header-recognition') ? null : detectUnparseableDates(state.rawRows, state.columns),
    memoInputs: () => [state.rows, state.githubRepository],
    label: () => 'Some dates couldn’t be read',
    banner: (v) => ({
      iconSvg: WARNING_TRIANGLE_ICON,
      headline: 'Some dates couldn’t be read',
      bodyLines: [
        html`${v.failed} date${v.failed === 1 ? '' : 's'} in this export couldn’t be understood, which usually means the month names are in a language Flowgauge doesn’t recognise (for example French janv. or déc.).`,
        html`Items with an unreadable date drop out of every date-based view (throughput, the forecast, and aging) until the dates can be read.`,
      ],
      detailHtml: html`<h5>Why this matters</h5>
          <p>Flowgauge reads the standard Jira date formats, including English month names (Jan, Feb, …) and the German, Spanish, Italian and Portuguese abbreviations. French uses dotted, variable-length abbreviations that can be read as the wrong month, so they are not parsed. Any other unsupported format is left unread rather than guessed.</p>
          <h5>What to do</h5>
          <p>Re-export with a numeric (28/10/2025) or ISO (2025-10-28) date format, or switch your Jira personal language to English before exporting so the month names come out in English.</p>`,
      expandLabel: 'Why?',
    }),
  }),
  defineAdvisory({
    id: 'unreadable-time-in-status',
    tier: 1,
    slotId: 'pageUnreadableTimeInStatusBanner',
    affects: () => ['cycle-time', 'flow-efficiency', 'wait-time', 'work-item-age'],
    detect: () => detectUnreadableTimeInStatus(state.rows),
    memoInputs: () => [state.rows],
    label: (v) => v.count === 1
      ? '1 item has an unreadable time in status'
      : `${v.count} items have an unreadable time in status`,
    banner: (v) => {
      const one = v.count === 1;
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'Some time-in-status data couldn’t be read',
        bodyLines: [
          html`<strong>${v.count}</strong> ${one ? 'item' : 'items'} out of ${v.total} in this export ${one ? 'has' : 'have'} unreadable time-in-status data: a time recorded in one of ${one ? 'its' : 'their'} statuses is longer than ${TIME_IN_STATUS_CEILING_YEARS} years, the longest Flowgauge accepts for one status, or too large to read.`,
          html`A delivered item whose unreadable time is in a To Do status has no Cycle Time, so it is left out of the Cycle Time figures, including the Cycle Time and Service Level Expectation (SLE) tiles and the Cycle Time card.`,
          html`A delivered item whose unreadable time is in an active status has no Active Time, so it is left out of Flow Efficiency and Wait Time.`,
          html`An item in progress whose unreadable time is in a To Do status has no Work Item Age, so the Aging chart shows its calendar age since created, marked as calendar age.`,
          html`Export the CSV from Jira again.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Jira records how long an item spent in each status as a number. Flowgauge accepts at most ${TIME_IN_STATUS_CEILING_YEARS} years for one status. That limit is a choice Flowgauge makes for the teams it is built for, not a claim that a longer time is impossible. A time over the limit, or a number too large to read, is not used, and a figure that would need it, Cycle Time, Active Time or Work Item Age, is left empty for that item rather than guessed. If a new export holds the same time, the item is left out in the same way. The Cycle Time card counts the delivered items it left out for this reason inside its own date range, so its count can be smaller than this one, which covers the whole export whatever is filtered or in view.</p>
          <h5>What to do</h5>
          <p>In Jira, choose Export, then Export Excel CSV (all fields), and load the new file here.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'negative-time-in-status',
    tier: 1,
    slotId: 'pageNegativeTimeInStatusBanner',
    affects: () => ['cycle-time', 'flow-efficiency', 'wait-time', 'work-item-age'],
    detect: () => detectNegativeTimeInStatus(state.rows),
    memoInputs: () => [state.rows],
    label: (v) => v.count === 1
      ? '1 item has a negative time in status'
      : `${v.count} items have a negative time in status`,
    banner: (v) => {
      const one = v.count === 1;
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'Some time-in-status data is negative',
        bodyLines: [
          html`<strong>${v.count}</strong> ${one ? 'item' : 'items'} out of ${v.total} in this export ${one ? 'has' : 'have'} inconsistent time-in-status data: a time recorded in one of ${one ? 'its' : 'their'} statuses is negative, so it cannot be a real duration.`,
          html`A delivered item whose negative time is in a To Do status has no Cycle Time, so it is left out of the Cycle Time figures, including the Cycle Time and Service Level Expectation (SLE) tiles and the Cycle Time card.`,
          html`A delivered item whose negative time is in an active status has no Active Time, so it is left out of Flow Efficiency and Wait Time.`,
          html`An item in progress whose negative time is in a To Do status has no Work Item Age, so the Aging chart shows its calendar age since created, marked as calendar age.`,
          html`Export the CSV from Jira again.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Jira records how long an item spent in each status as a number. A negative number cannot be a length of time, so no real time can be worked out from it, and a figure that would need it, Cycle Time, Active Time or Work Item Age, is left empty for that item rather than guessed. The Cycle Time card counts the delivered items it left out for this reason inside its own date range, so its count can be smaller than this one, which covers the whole export whatever is filtered or in view.</p>
          <h5>What to do</h5>
          <p>In Jira, choose Export, then Export Excel CSV (all fields), and load the new file here.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'contradictory-time-in-status',
    tier: 1,
    slotId: 'pageContradictoryTimeInStatusBanner',
    affects: () => ['cycle-time', 'flow-efficiency', 'wait-time', 'work-item-age'],
    detect: () => detectContradictoryTimeInStatus(state.rows),
    memoInputs: () => [state.rows],
    label: (v) => v.count === 1
      ? '1 item has status times that conflict with its dates'
      : `${v.count} items have status times that conflict with their dates`,
    banner: (v) => {
      const one = v.count === 1;
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'Some time-in-status data conflicts with the item’s own dates',
        bodyLines: [
          html`<strong>${v.count}</strong> ${one ? 'item' : 'items'} out of ${v.total} in this export ${one ? 'has' : 'have'} inconsistent time-in-status data: a time recorded in one of ${one ? 'its' : 'their'} statuses, or ${one ? 'its' : 'their'} recorded status times added together, is more than ${plural(TIME_IN_STATUS_DATE_ALLOWANCE_DAYS, 'day')} longer than the item has existed by its own dates. The recorded status times and the item's dates do not agree as read from this export.`,
          html`A delivered item whose conflicting time is in a To Do status, or whose times conflict only when added together, has no Cycle Time, so it is left out of the Cycle Time figures, including the Cycle Time and Service Level Expectation (SLE) tiles and the Cycle Time card.`,
          html`A delivered item whose conflicting time is in an active status, or whose times conflict only when added together, has no Active Time, so it is left out of Flow Efficiency and Wait Time.`,
          html`An item in progress whose conflicting time is in a To Do status, or whose times conflict only when added together, has no Work Item Age, so the Aging chart shows its calendar age since created, marked as calendar age.`,
          html`Check the dates and status history in Jira, then export again.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Jira records how long an item spent in each status as a number, and only for a status the item has already left. So no one of those times, and no total of them, can be longer than the item has existed. Flowgauge compares each time, and then the item's times added together, with the time from the item's Created date to the latest date its row carries: Updated, Resolved or Status Category Changed. Export dates are rounded to the minute and can cross a clock change, so up to ${plural(TIME_IN_STATUS_DATE_ALLOWANCE_DAYS, 'day')} over is accepted. Further over than that, the recorded status times and the item's dates do not agree as read from this export, and the export cannot say which side is wrong. The times are not used, and a figure that would need them, Cycle Time, Active Time or Work Item Age, is left empty for that item rather than guessed. Lead Time is still worked out from the item's Created date and its completion date, so it may also be wrong if either of those two dates is wrong. This is a consistency check, not a proof that the other times are right, and an item with no Created date or no Updated date is not assessed by this check. If a new export holds the same times and dates, the item is left out in the same way. The Cycle Time card counts the delivered items it left out for this reason inside its own date range, so its count can be smaller than this one, which covers the whole export whatever is filtered or in view.</p>
          <h5>What to do</h5>
          <p>Open the item in Jira and check its Created and Updated dates and its status history. Then choose Export, then Export Excel CSV (all fields), and load the new file here.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'completed-before-created',
    tier: 1,
    slotId: 'pageCompletedBeforeCreatedBanner',
    affects: (v) => v.projectKeys?.length ? ['lead-time', 'throughput', 'forecast'] : ['lead-time'],
    detect: () => detectCompletedBeforeCreated(getCompleted(state.rows), state.rows),
    memoInputs: () => [state.rows, state.statusCategoriesById, state.completionRule],
    label: (v) => {
      const reversedLabel = v.count === 1
        ? '1 delivered item was completed before it was created'
        : `${v.count} delivered items were completed before they were created`;
      if (v.projectKeys?.length) {
        const projectLabel = `${v.projectKeys.length} Project ${v.projectKeys.length === 1 ? 'item has' : 'items have'} no reliable completion date`;
        return v.count ? `${projectLabel}. ${reversedLabel}` : projectLabel;
      }
      return reversedLabel;
    },
    banner: (v) => {
      const one = v.count === 1;
      if (v.projectKeys?.length) return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'Some Project items have no reliable completion date',
        bodyLines: [
          html`Affected Project items: ${v.projectKeys.join(', ')}.`,
          html`These items have no completion date or Lead Time and are excluded from Lead Time figures, Throughput and forecasts.`,
          ...(v.count ? [html`${v.count} other delivered Project ${one ? 'item has' : 'items have'} a completion date earlier than ${one ? 'its' : 'their'} Created date. ${one ? 'It still counts' : 'They still count'} in Throughput, and ${one ? 'its' : 'their'} Lead Time is unavailable.`] : []),
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Completion date unavailable: the card’s inferred Done opening predates its repository issue. No later recorded Done transition or usable completed-issue close date is available. Check its Project history and close date in GitHub, then reload the Project.</p>`,
        expandLabel: 'Why?',
      };
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'Some items were completed before they were created',
        bodyLines: [
          html`<strong>${v.count}</strong> delivered ${one ? 'item' : 'items'} out of ${v.delivered} in this export ${one ? 'has' : 'have'} a completion date earlier than ${one ? 'its' : 'their'} Created date, so no Lead Time can be worked out for ${one ? 'it' : 'them'}.`,
          html`${one ? 'It is' : 'They are'} left out of the Lead Time figures, including the Lead Time tiles and the Lead Time card, and ${one ? 'its' : 'their'} Lead Time is blank in the metrics export.`,
          html`Check those dates in the source, then reload the data.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Lead Time runs from an item's Created date to its completion: the resolution date, else the date its status category changed, or the first Done in its status history. Here the two dates disagree, and Flowgauge cannot tell which one is wrong, so no Lead Time is worked out rather than a wrong one guessed. The item still counts in Throughput. This count covers the whole export, whatever is filtered or in view.</p>
          <h5>What to do</h5>
          <p>Check the Created date and the resolution date or status history at the source, correct them and reload the data. If both dates are right, the item keeps no Lead Time.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'timezone-shift',
    tier: 1,
    slotId: 'pageTimezoneShiftBanner',
    affects: () => ['throughput', 'forecast'],
    // Suppressed exactly like `date-parse` above: when the headers weren't
    // recognised, header-recognition owns the whole "we couldn't read this file" story and
    // nothing is day-bucketed, so a claim about day edges being off is noise on a board
    // that computed nothing.
    detect: () => computeAdvisory('header-recognition') ? null : detectTimezoneShift(state.rawRows),
    memoInputs: () => [state.rawRows, state.githubRepository],
    label: () => 'Some dates land on a different day in your timezone',
    // RETAINED on a GitHub Project read, retold for it: a UTC instant still falls into a
    // local day bucket, so the caveat is as true there as on a file — only the story about where
    // the timestamps came from, and the fix, differ. Nothing here may mention a Jira export's
    // timezone setting or re-exporting: this source has no file to re-export.
    banner: (v) => ({
      iconSvg: WARNING_TRIANGLE_ICON,
      headline: 'Some dates land on a different day in your timezone',
      bodyLines: state.githubRepository
        ? [ html`${v.shifted} of ${v.offsetCells} timestamps in this repository read fall on a different calendar day in your local timezone.`,
          html`Day-based throughput, forecast and date filters can shift at day boundaries. Lead Time measures elapsed time and is unchanged.` ]
        : state.githubProject
        ? [
          html`${v.shifted} of ${v.offsetCells} timestamps in this Project are recorded as UTC instants that fall on a different calendar day in your local timezone.`,
          html`Day-based views that read those dates (throughput by day, the forecast pool, cumulative flow, and date filters) can be off by one day at the edges. Lead Time and Cycle Time are unaffected; the day-bucketed charts shift.`,
        ]
        : [
          state.liveActive
            ? html`${v.shifted} of ${v.offsetCells} timestamps on this board carry a timezone offset that puts them on a different calendar day in your local timezone.`
            : html`${v.shifted} of ${v.offsetCells} timestamps in this export carry a timezone offset that puts them on a different calendar day in your local timezone.`,
          html`Day-based views that read those dates (throughput by day, the forecast pool, cumulative flow, and date filters) can be off by one day at the edges. Lead, cycle and wait times are unaffected, because they measure elapsed time rather than calendar days.`,
        ],
      detailHtml: state.githubRepository
        ? html`<h5>What to do</h5><p>GitHub timestamps are exact instants. To match its day buckets, set your machine timezone to the one you use in GitHub and reload. Otherwise read day edges as approximate.</p>`
        : state.githubProject
        ? html`<h5>Why this matters</h5><p>GitHub records each timestamp as an exact instant in UTC. Flowgauge buckets days in your local timezone, so an issue opened or closed late in the UTC evening can fall on the next day for you. Only items near a day boundary move.</p><h5>What to do</h5><p>To match the day buckets you see on the board itself, set your machine's timezone to the one you read the board in and reload. Otherwise read the day edges as approximate. Each item's own Lead Time and Cycle Time are unchanged either way, though a date-window filter can include or exclude an item at the edge, which changes the sample a percentile is computed from.</p>`
        : html`<h5>Why this matters</h5><p>${state.liveActive ? 'Jira' : 'Your export'} records each timestamp as an exact instant with a timezone offset (for example +0300). Flowgauge buckets days in your local timezone, so an instant recorded late in the evening where the data came from can fall on the next day for you. Only items near a day boundary move.</p><h5>What to do</h5><p>To match the day buckets your Jira shows, set your machine's timezone to the one the data was recorded in and reload. Otherwise read the day edges as approximate. Each item's own lead, cycle and wait duration is unchanged either way, though a date-window filter can include or exclude an item at the edge, which changes the sample a percentile is computed from.</p>`,
      expandLabel: 'Why?',
    }),
  }),
  defineAdvisory({
    id: 'partial-transition',
    tier: 1,
    slotId: 'pagePartialTransitionBanner',
    affects: () => ['cycle-time', 'wait-time', 'flow-efficiency'],
    detect: () => detectPartialTransition(state.columns),
    memoInputs: () => [state.columns],
    label: () => 'Status-transition export is missing a column',
    banner: (v) => {
      const missingList = v.missing.map((m, i) => html`${i ? ', ' : ''}<strong>${m}</strong>`);
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'This looks like a Status-transition export with a column missing',
        bodyLines: [
          html`It has some <strong>Status Transition</strong> columns but not all three, so it was read as a one-row-per-issue snapshot — which can <strong>inflate the issue count</strong> (each status change counted as its own issue) and skip the flow timeline.`,
          html`Missing: ${missingList}.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>A Status-transition export has one row per status change, grouped into issues by their key. Flowgauge only does that grouping when all three sub-fields — <strong>from</strong>, <strong>to</strong>, and <strong>date</strong> — are present. With one missing, it can't reconstruct the timeline, falls back to treating every row as a separate issue, and the issue count and throughput read too high.</p>
          <h5>What to do</h5>
          <p>Re-export from the Jira Cloud for Sheets / Excel add-in with <strong>all three</strong> Status&nbsp;Transition sub-fields selected (from, to, and date), then re-upload. Cycle, Wait, Active and Flow Efficiency will become available too.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'missing-data',
    tier: 1,
    // NOTE: slotId is 'pageQualityBanner', NOT 'pageMissingDataBanner' — an intentional
    // pre-existing naming anomaly (the template div predates this advisory's current name).
    slotId: 'pageQualityBanner',
    // Each fallback names the measures its source limitation affects (14-missing-data-banner.js).
    affects: (v) => [...new Set(v.fallbacks.flatMap(f => f.affects))],
    detect: computeMissingDataAdvisory,
    // Rows change with the source format; category edits and GitHub source identity can change
    // independently, so they also invalidate this memo.
    memoInputs: () => [state.rows, state.statusCategoriesById, state.githubProject, state.githubRepository],
    label: () => 'Some metrics are limited for this data',
    banner: (v) => {
      const { findings, fallbacks } = v;
      const missingNames = findings.map(f => f.missing).filter(Boolean).join(', ');
      const affectedList = findings.map(f => f.affected).filter(Boolean).join('; ');
      const fixHtml = findings.map(f => html`<p>${f.fix}</p>`);
      const showExpand = findings.length > 0;

      /** @type {SafeHtml[]} */
      const bodyLines = [];
      if (missingNames) bodyLines.push(html`Missing: <strong>${missingNames}</strong>`);
      if (affectedList) bodyLines.push(html`Affected metrics: ${affectedList}`);
      if (fallbacks.length) bodyLines.push(html`${fallbacks.map((f, i) => html`${i ? ' ' : ''}${f.message}`)}`);

      // when the numeric-slash date order was GUESSED (ambiguous/conflicting), offer an
      // in-app toggle that RE-PARSES the dataset M/d⇄d/M — the primary fix, ahead of re-export.
      // ambiguous/conflicting only arises on the CSV path (the live/ISO pull yields 'none'), so
      // this is inherently CSV-only — no currentCsvText gate needed (setSlashDateOverride
      // re-checks it at click time as defense).
      // Buttons are wired via afterRender below (NOT inline onclick — the Tauri CSP is
      // script-src 'self'). The pressed button reflects the CURRENT reading (state.slashDateOrder).
      const showDateToggle = state.slashDateDetection === 'ambiguous' || state.slashDateDetection === 'conflicting';
      let dateToggleHtml = html``;
      if (showDateToggle) {
        const order = state.slashDateOrder;
        /** @param {string} id @param {string} val @param {string} label */
        const btn = (id, val, label) =>
          html`<button class="btn btn-ghost pb-action" id="${id}" type="button" aria-pressed="${order === val ? 'true' : 'false'}">${label}</button>`;
        dateToggleHtml = html`<span class="pb-dateorder" role="group" aria-label="Read numeric dates as">${btn('dateOrderMdyBtn', 'mdy', 'Month-first')}${btn('dateOrderDmyBtn', 'dmy', 'Day-first')}</span>`;
      }

      // Info icon (circle with i) — distinguishes the "limited, not broken"
      // framing from a true error/warning.
      return {
        variantClass: 'info',
        iconSvg: icon('info'),
        headline: 'Some metrics are limited for this data',
        bodyLines,
        detailHtml: showExpand ? html`<h5>How do I fix this?</h5>${fixHtml}` : null,
        expandLabel: 'How do I fix this?',
        primaryActions: dateToggleHtml,
      };
    },
    afterRender: (slot) => {
      const showDateToggle = state.slashDateDetection === 'ambiguous' || state.slashDateDetection === 'conflicting';
      if (!showDateToggle) return;
      slot.querySelector('#dateOrderMdyBtn')?.addEventListener('click', () => setSlashDateOverride('mdy'));
      slot.querySelector('#dateOrderDmyBtn')?.addEventListener('click', () => setSlashDateOverride('dmy'));
    },
  }),
  // GITHUB PROJECT: the ONE standing statement of what a Project read measures, in
  // place of the Jira-worded missing-data banner above (gated out for this source). Every Status
  // history edge case the read met is one counted sentence, stated only when its count is
  // non-zero, with the remedy where one exists. Deliberately ABOVE github-missing-fields: this is
  // the general framing of what the source is, that one is the specific list of gaps within it.
  defineAdvisory({
    id: 'github-read-disclosure',
    tier: 1,
    slotId: 'pageGithubReadDisclosureBanner',
    detect: computeGithubReadDisclosure,
    // state.githubProject is not parse-atomic with state.rows, the Done-move counts read
    // the Status mapping, which a stage-editor re-map replaces without replacing the rows, and
    // the label placement reads the label mapping in force.
    memoInputs: () => [state.githubProject, state.rows, state.statusCategoriesById, state.githubLabelTypes, state.githubRepository, state.githubLoad.stagedRead?.revision],
    label: (v) => v.repository && v.combined ? 'What these repository reads measure'
      : v.repository ? 'What this repository read measures' : 'What this Project read measures',
    banner: (v) => {
      if (v.repository) {
        /** @type {SafeHtml[]} */
        const bodyLines = [
          html`This inventory contains every issue filed in ${v.combined ? 'these repositories' : 'this repository'}, not the membership of a board. Arrivals and backlog mean filed issues. Delivery means an issue closed as completed, with the existing cancellation and parent-item exclusions.`,
          html`${GITHUB_REPOSITORY_NO_STAGES}`,
        ];
        if (v.combined) bodyLines.push(html`${GITHUB_REPOSITORIES_READ_LIMITS}`);
        for (const member of v.members) {
          const prefix = v.combined ? html`${member.nameWithOwner}: ` : html``;
          const merged = member.mergedPullRequests;
          const limit = member.qualityLimit;
          if (limit) bodyLines.push(html`${prefix}${(member.permissionsStopped ? GITHUB_REPOSITORY_PERMISSIONS_STOPPED + ' ' : '') + githubRepositoryQualityLimitNote(limit)}`);
          if (merged.kind === 'read') {
            bodyLines.push(html`${prefix}GitHub reports no closing issue visible to this sign-in for ${merged.unlinkedCount} of ${merged.readCount} merged pull requests checked.`);
            bodyLines.push(html`${prefix}${merged.readCount} of ${merged.totalCount} merged pull requests checked, newest-created first.`);
            if (merged.capped && !limit?.stages.includes('merged-pulls')) bodyLines.push(html`${prefix}The ten-page read limit was reached. Inspect older pull requests on GitHub.`);
          } else if (merged.kind === 'unavailable') {
            const cause = merged.reason === 'budget' ? 'The combined read stopped before this inventory could be completed. See the named optional-check limit.'
              : merged.reason === 'read-failed' ? 'The pull request list or its closing issue references could not be read. Retry later.'
                : 'GitHub refused the pull request list or its closing issue references. Check repository access and Issues/Pull requests read permissions, then reload the repository.';
            bodyLines.push(html`${prefix}Merged pull requests without a closing issue: Unavailable. ${cause}`);
          } else {
            bodyLines.push(html`${prefix}${githubStagedReadPhase() === 'reading' ? 'Merged pull requests without a closing issue: still reading.'
              : 'Merged pull requests without a closing issue: Unavailable. ' + githubMergedNotReadSentence(v.combined ? 'repositories' : 'repository')}`);
          }
          if (member.unreadableClosingPrs) bodyLines.push(html`${prefix}${member.unreadableClosingPrs} issue${member.unreadableClosingPrs === 1 ? ' has' : 's have'} unreadable closing pull request references. Restore GitHub installation access and reload the repository.`);
          if (member.closingPrsCapped) bodyLines.push(html`${prefix}${member.closingPrsCapped} issue${member.closingPrsCapped === 1 ? ' has' : 's have'} more than ten closing pull requests. Inspect capped references on GitHub; quality signals are unavailable while the inventory is incomplete.`);
          if (member.unreadableRevertRefs) bodyLines.push(html`${prefix}${member.unreadableRevertRefs} merged pull request${member.unreadableRevertRefs === 1 ? ' has' : 's have'} unreadable revert references. ${limit?.stages.includes('pull-details') ? 'See the named optional-check limit.' : v.combined ? 'Reload the repositories later.' : 'Restore GitHub installation access and reload the repository.'}`);
          if (member.revertRefsCapped) bodyLines.push(html`${prefix}${member.revertRefsCapped} merged pull request${member.revertRefsCapped === 1 ? ' has' : 's have'} more than fifty references. Inspect them on GitHub; reverts are unavailable while the inventory is incomplete.`);
          if (v.combined) {
            const ciUnreadableAction = limit?.stages.includes('ci') ? 'See the named optional-check limit.' : (member.ciPermissionReason === null ? null : ({
              'checks-permission': 'Ask the account owner to approve Checks: read on GitHub, re-authorise and reload the repositories.',
              'statuses-permission': 'Ask the account owner to approve Commit statuses: read on GitHub, re-authorise and reload the repositories.',
              'actions-permission': 'Ask the account owner to approve Actions: read on GitHub, re-authorise and reload the repositories.',
              'unreadable-checks-permission': 'Re-authorise on GitHub and reload the repositories.',
            })[member.ciPermissionReason]) || 'Reload the repositories later.';
            if (member.ciUnreadable) bodyLines.push(html`${prefix}CI evidence is unreadable for ${member.ciUnreadable} merged pull request${member.ciUnreadable === 1 ? '' : 's'}. ${ciUnreadableAction}`);
            if (member.ciCapped) bodyLines.push(html`${prefix}CI evidence is capped for ${member.ciCapped} merged pull request${member.ciCapped === 1 ? '' : 's'}. ${limit?.stages.includes('ci') ? 'See the named optional-check limit.' : 'Inspect their checks on GitHub.'}`);
            if (member.ciIncomplete) bodyLines.push(html`${prefix}CI evidence is unfinished for ${member.ciIncomplete} merged pull request${member.ciIncomplete === 1 ? '' : 's'}. Reload the repositories later.`);
            if (member.ciUnplaceable) bodyLines.push(html`${prefix}CI evidence cannot be judged for ${member.ciUnplaceable} merged pull request${member.ciUnplaceable === 1 ? '' : 's'} because a workflow re-run after the merge cannot be matched to the attempt that stood at the merge. No action needed.`);
            if (member.ciBudgetExhausted) bodyLines.push(html`${prefix}CI evidence is unavailable for ${member.ciBudgetExhausted} merged pull request${member.ciBudgetExhausted === 1 ? '' : 's'} because a GitHub request limit was reached. Reload the repositories${member.ciBudgetReset ? ' after ' + new Date(member.ciBudgetReset).toLocaleString() : ' later'}.`);
          }
          if (member.ciNotRead) bodyLines.push(html`${prefix}${githubStagedReadPhase() === 'reading'
            ? html`CI results are still reading for ${member.ciNotRead} merged pull request${member.ciNotRead === 1 ? '' : 's'}.`
            : html`CI results were not read for ${member.ciNotRead} merged pull request${member.ciNotRead === 1 ? '' : 's'}. Load the ${v.combined ? 'repositories' : 'repository'} again to read them.`}`);
        }
        bodyLines.push(html`Links are current and may have changed. Commit-message closures may not appear as pull request links.`);
        bodyLines.push(html`Pull requests are evidence, not delivered work, so they do not enter Throughput or Lead Time.`);
        for (const item of v.notDelivered) bodyLines.push(html`Not delivered: <strong>${item.count}</strong> issue${item.count === 1 ? '' : 's'} (${item.cause}).`);
        if (v.unaccountedClosed) bodyLines.push(html`${v.unaccountedClosed} closed issue${v.unaccountedClosed === 1 ? ' has' : 's have'} no recognized delivery or cancellation outcome. ${v.unaccountedClosed === 1 ? 'It remains' : 'They remain'} in the inventory but ${v.unaccountedClosed === 1 ? 'is' : 'are'} excluded from delivery measures. Check ${v.unaccountedClosed === 1 ? 'its' : 'their'} close reason in GitHub.`);
        const { untyped, placedByLabel, unrecognised, conflicting } = v.placement;
        bodyLines.push(html`Native issue types: ${v.cards - untyped}. Labels typed ${placedByLabel} of ${untyped} issues without a native type; ${unrecognised} unrecognized and ${conflicting} conflicting label types remain untyped.`);
        bodyLines.push(html`Label-to-type mapping is unavailable without a Project. Native issue types and the existing label defaults still apply.`);
        return { variantClass: 'info', iconSvg: icon('info'), headline: v.combined ? 'What these repository reads measure' : 'What this repository read measures', bodyLines };
      }
      /** @param {number} count @param {string} one @param {string} [many] */
      const n = (count, one, many = one) => html`<strong>${count}</strong> ${count === 1 ? one : many}`;
      // A sentence of several counted clauses keeps only its non-zero clauses, and is dropped
      // when none is left: a standing "0 items" would be noise.
      /** @param {[number, string, string?][]} parts @returns {SafeHtml|null} */
      const clauses = (parts) => {
        const kept = parts.filter(([count]) => count > 0);
        return kept.length ? html`${kept.map(([count, one, many], i) => html`${i ? '; ' : ''}${n(count, one, many)}`)}` : null;
      };
      const bodyLines = [
        html`<strong>Cycle Time</strong>, <strong>Wait Time</strong>, <strong>Active Time</strong>, <strong>Flow Efficiency</strong> and <strong>Time in Status</strong> come from each card’s ${v.continuation ? 'continued Status history' : 'Status history on this Project'} (${v.withHistory} of ${v.cards} card${v.cards === 1 ? '' : 's'} ${v.withHistory === 1 ? 'has' : 'have'} a recorded Status history the metrics use).`,
        html`Delivered is the first move into a Done stage${v.closedWithoutDoneMove > 0 ? html`; ${n(v.closedWithoutDoneMove,
          'closed issue never moved there and uses its close date instead', 'closed issues never moved there and use their close date instead')}` : ''}.`,
      ];
      if (v.continuation) {
        const c = v.continuation;
        bodyLines.unshift(html`This read uses owner-supplied original history from ${c.sourceTitle} (${c.sourceOwner} #${c.sourceNumber}), continued on ${c.targetTitle} (${c.targetOwner} #${c.targetNumber}). Boundary: ${c.boundaryAt}.`,
          html`${c.originalMoves} original moves and ${c.laterMoves} later moves are retained. Replacement setup moves at or before the boundary are excluded. Flowgauge cannot authenticate the private original; the owner confirms its completeness and that the original stops changing at the boundary. Saved original history can include cards absent from this read; those cards are excluded from current figures.`);
        bodyLines.push(html`A complete empty original history records no moves to recover. The existing added-at, missing-history and retired-Status limitations still apply; continuation does not invent a work start or a Done move.`);
      }
      /** @type {(SafeHtml|[number, string, string?][])[]} */
      const lines = [
        [[v.openInDone, 'delivered on the board but still open in the repository: close the issue or move the card']],
        [
          [v.addedClosedDelivered, 'was added to the board after it was closed as completed without a wontfix or invalid label: delivered at its close date, with no Cycle Time', 'were added to the board after they were closed as completed without a wontfix or invalid label: delivered at their close date, with no Cycle Time'],
          [v.addedClosedDiscarded, 'was added to the board after it was closed without delivery: counts as discarded', 'were added to the board after they were closed without delivery: count as discarded'],
          [v.addedClosedUnaccounted, 'was added to the board after it was closed with no recognized delivery or not-delivered outcome: counts in neither delivered nor not delivered', 'were added to the board after they were closed with no recognized delivery or not-delivered outcome: count in neither delivered nor not delivered'],
        ],
        [
          [v.closeDisagreement, 'closed more than a day from its Done move', 'closed more than a day from their Done move'],
          [v.prMergeDisagreement, 'closing pull request merged more than a day from its card’s Done move', 'closing pull requests merged more than a day from their card’s Done move'],
          [v.closingPrsCapped, 'with more than ten closing pull requests was checked against the first ten', 'with more than ten closing pull requests were checked against the first ten'],
          [v.unreadableClosingPrs, 'whose closing pull requests this sign-in cannot read'],
        ],
        [
          [v.addTimeStatusOnly, 'has held one Status since it joined', 'have held one Status since they joined'],
          [v.neverPlaced, 'never had a Status and carries no flow', 'never had a Status and carry no flow'],
        ],
        v.statusUnrecorded > 0 ? html`GitHub has no record of when ${n(v.statusUnrecorded, 'card reached its current Status. It counts by its issue', 'cards reached their current Status. They count by their issue')}: one closed as completed without a wontfix or invalid label is delivered at its close date and counts in Throughput and Lead Time, one closed as not planned or duplicate, or with a wontfix or invalid label, counts as discarded, any other closed one counts in neither, an open one in progress counts in work in progress, and an open one in a Done stage counts only once its issue closes. ${v.statusUnrecorded === 1 ? 'It is' : 'They are'} left out of Cycle Time, Wait Time, Active Time, Flow Efficiency, Time in Status, Work Item Age, the WIP trend and the cumulative flow diagram, which need a dated history; nothing is backfilled` : [],
        [
          [v.rejoined, 'rejoined the Project'],
          [v.statusCleared, 'had its Status cleared and set again', 'had their Status cleared and set again'],
          [v.renamedTail, 'last moved to a Status name no longer on the board'],
        ],
        // Uncounted, so it stands as its own line rather than a clause.
        v.rejoined > 0 ? html`Time a card spent off the Project is held in no Status; between commitment and delivery it counts as waiting in Cycle Time, Work Item Age and Flow Efficiency` : [],
        [[v.rejoinedWithoutRemoval, 'rejoined with no recorded removal: time before rejoining counts only up to the last recorded move']],
        [[v.foreignProjectEvents, 'Status move recorded against another Project, or a Project this sign-in cannot read, was left out', 'Status moves recorded against other Projects, or a Project this sign-in cannot read, were left out']],
        [[v.automatedMoves, 'move was made by workflow automation', 'moves were made by workflow automation']],
      ];
      for (const parts of lines) {
        const line = Array.isArray(parts) ? clauses(parts) : parts;
        if (line) bodyLines.push(html`${line}.`);
      }
      bodyLines.push(html`Issues not on this Project, or removed from it before this read, are not read and not counted.`);
      // The cards in NEITHER cohort, counted from the rows via the shared resolvers.
      const unaccounted = githubUnaccountedClosedCount();
      if (unaccounted > 0) {
        bodyLines.push(html`<strong>${unaccounted} closed item${unaccounted === 1 ? '' : 's'}</strong> count${unaccounted === 1 ? 's' : ''} towards neither delivered nor not delivered: no recognized delivery or not-delivered outcome, or no usable delivery date.`);
      }
      for (const item of v.notDelivered) {
        bodyLines.push(html`Not delivered: ${n(item.count, 'item', 'items')} (${item.cause}).`);
      }
      if (v.notDelivered.length) {
        bodyLines.push(html`Check the issue's close reason and labels in GitHub, then load the Project again if they are wrong.`);
      }
      // The cards the adapter dropped, each named with the reason it was dropped. The counts
      // were otherwise only ever rendered into the empty state, which a SUCCESSFUL load hides,
      // so a loaded Project said nothing about its own redacted cards. The escaping html does here is
      // belt-and-braces, not a live injection fix — githubValidateStoredProject re-derives both
      // the label key and the reason from the first-party GITHUB_EXCLUSION_CLASSES, so neither
      // can carry restored data.
      const dropped = (state.githubProject?.exclusions || []).filter(e => e.count > 0);
      if (dropped.length) {
        const total = dropped.reduce((sum, e) => sum + e.count, 0);
        bodyLines.push(html`<strong>${total} card${total === 1 ? '' : 's'}</strong> on this board ${total === 1 ? 'is' : 'are'} not counted in any figure on this page:`);
        for (const e of dropped) {
          bodyLines.push(html`<strong>${/** @type {string} */ (GITHUB_EXCLUSION_LABELS.get(e.kind))}</strong> — ${e.count}: ${e.reason}.`);
        }
      }
      // What labels did for the items GitHub gives no Issue Type; stated whenever some item has none.
      const { untyped, placedByLabel } = v.placement;
      if (untyped > 0) {
        const unplaced = untyped - placedByLabel;
        bodyLines.push(unplaced === 0
          ? html`Labels typed all ${n(untyped, 'item that has', 'items that have')} no Issue Type in GitHub; change that under Map labels.`
          : html`Labels typed <strong>${placedByLabel}</strong> of the <strong>${untyped}</strong> ${untyped === 1 ? 'item that has' : 'items that have'} no Issue Type in GitHub; the ${n(unplaced, 'they could not place is', 'they could not place are')} listed below.`);
      }
      // "Working normally" would talk past a disclosure the reader is about to see, so a read
      // with gaps points at the missing-fields banner below instead. It must NOT say which
      // metric a gap costs: some cost none of the four named here (a missing Updated costs only
      // the judgement of how recent the data is), and that banner states each cost per field.
      bodyLines.push(v.shownFields.length
        ? html`Lead Time, Throughput, WIP and the by-status view also work on this source, but some fields could not be read; the gaps listed below say what each one costs.`
        : html`Lead Time, Throughput, WIP and the by-status view also work normally.`);
      // The label editor, a draft until Apply. Every label, stored type and suggestion is raw
      // GitHub or restored text, so each is escaped wherever it lands, attribute or text.
      const { labels, typeNames } = v.placement;
      const editorHtml = !githubLabelEditorAvailable(v.placement)
        ? html`<p>These items carry no labels. Set an Issue Type in GitHub, or add a label that names one (for example type:bug), then load the Project again.</p>`
        : html`<p>Labels classify items without a native Issue Type. Enter a different type name to override a label, or leave it blank to ignore it. An unchanged default value creates no override. ${state.githubProject?.explicitLabelPrecedence === false ? 'This Snapshot keeps its saved label rules: different types from labels conflict.' : 'A type: or kind/ label that names a type takes precedence over bare bug and enhancement labels unless those starter labels have saved mappings. Clearing an explicit label’s type ignores it.'} Other conflicting types leave the item untyped. A native Issue Type always wins. Choices are kept for this Project on this device and travel with a Snapshot.</p>
        <table class="github-label-types">
          <thead><tr><th scope="col">Label</th><th scope="col">Items</th><th scope="col">Type</th></tr></thead>
          <tbody>${labels.map(l => html`<tr><td>${l.label}</td><td>${l.count}</td><td><input type="text" list="githubTypeNames" data-label="${l.key}" data-default="${githubLabelTypeOf(l.label, null)}" value="${l.type}" aria-label="Type for label ${l.label}"></td></tr>`)}</tbody>
        </table>
        <datalist id="githubTypeNames">${typeNames.map(t => html`<option value="${t}"></option>`)}</datalist>
        <div class="github-label-types__actions"><button type="button" id="githubLabelTypesApply" class="btn btn-primary">Apply</button></div>`;
      // Info tone, like the missing-data banner: this source is limited, not broken.
      return {
        variantClass: 'info',
        iconSvg: icon('info'),
        headline: 'What this Project read measures',
        bodyLines,
        detailHtml: untyped > 0
          ? html`<h5>Map labels to types</h5>${editorHtml}`
          : null,
        expandLabel: 'Map labels',
      };
    },
    afterRender: slot => { if (!state.githubRepository) githubWireLabelTypeEditor(slot); },
  }),
  defineAdvisory({
    id: 'github-missing-fields',
    tier: 1,
    slotId: 'pageGithubMissingFieldsBanner',
    detect: computeGithubMissingFieldsAdvisory,
    // state.githubProject is NOT parse-atomic with state.rows — a stored Project restores
    // it alongside rows the rows key would already have busted on, but an eject clears it on
    // its own — so it is declared here rather than inherited from the rows key. The Issue Type
    // count reads the label mapping in force.
    memoInputs: () => [state.rows, state.githubProject, state.githubLabelTypes],
    label: (v) => `${v.fields.length} field${v.fields.length === 1 ? '' : 's'} couldn’t be read for this Project`,
    banner: (v) => ({
      iconSvg: WARNING_TRIANGLE_ICON,
      headline: 'Flowgauge couldn’t read some fields for this Project',
      // Field, how many items it is missing from, and what that absence costs — every line
      // straight from the load's own record, so a gap can't read as a zero. Issue Type is
      // counted from the rows, split by why labels could not place the items, with its remedy.
      bodyLines: v.fields.map(m => {
        const head = html`<strong>${m.field}</strong> — ${m.count} item${m.count === 1 ? '' : 's'}: `;
        if (m.field !== 'Issue Type') return html`${head}${/** @type {string} */ (m.reason)}`;
        const why = /** @satisfies {[number, string][]} */ ([
          [v.placement.unrecognised, 'no recognised label'],
          [v.placement.conflicting, 'labels that name two different types'],
        ]).filter(([count]) => count > 0).map(([count, what]) => `${count} ${count === 1 ? 'carries' : 'carry'} ${what}`).join(', ');
        return html`${head}No Issue Type is set in GitHub and their labels do not name exactly one type, so the breakdown by type cannot place them (${why}). Set Issue Types in GitHub, or map labels under What this Project read measures.`;
      }),
      detailHtml: html`<h5>What to do</h5>
          <p>Open the Project on GitHub and check its field configuration: a field with no value on an item, or one the board doesn't define at all, arrives here as unavailable. Check too that this sign-in can see every repository the Project draws from — an item you can't open is an item Flowgauge can't read either. Load the Project again once the values are in place.</p>`,
      expandLabel: 'What to do',
    }),
  }),
  defineAdvisory({
    id: 'multi-project',
    tier: 1,
    slotId: 'pageMultiProjectBanner',
    affects: () => ['throughput', 'cycle-time'],
    detect: () => computeAdvisory('partial-transition') ? null : detectMultiProject(state.rows),
    memoInputs: () => [state.rows],
    label: (v) => state.liveActive ? `Board blends ${v.count} projects into one view` : `Export blends ${v.count} projects into one view`,
    banner: (v) => {
      const { count, projects } = v;
      const shown = projects.slice(0, 4).map((p, i) => html`${i ? ', ' : ''}<strong>${p.key}</strong> (${p.count})`);
      const more = projects.length > 4 ? `, +${projects.length - 4} more` : '';
      return {
        variantClass: 'info',
        iconSvg: icon('layers'),
        headline: state.liveActive ? `This board blends ${count} projects into one view` : `This export blends ${count} projects into one view`,
        bodyLines: [
          html`Items from ${count} projects are mixed together: ${shown}${more}.`,
          html`Projects usually have different workflows and definitions of done, so pooled flow metrics (cycle time, throughput, the cumulative flow diagram) can misrepresent any single team.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Flow metrics assume one workflow. ${state.liveActive ? html`When several projects share a board, an item that's "Done" in one project and "In Review" in another` : html`When several projects share an export, an item that's "Done" in one board and "In Review" in another`} are pooled into the same cycle-time distribution and the same in-progress band — so the numbers describe an average of teams that don't actually share a process.</p>
          <h5>What to do</h5>
          <p>Open <strong>Filters &amp; Settings</strong> and use the <strong>Project</strong> filter to focus on one project for a faithful read, or ${state.liveActive ? 'use Change board to load a single-project board' : 're-export a single board'}. Comparing projects is fine — just read them one at a time.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'scrum-board',
    tier: 1,
    slotId: 'pageScrumBoardBanner',
    affects: () => ['throughput', 'cycle-time', 'forecast'],
    detect: () => detectScrumBoard(state.rows),
    memoInputs: () => [state.rows],
    label: () => 'Reading a Scrum board through a flow lens',
    banner: (v) => {
      const pct = Math.round(v.frac * 100);
      return {
        variantClass: 'info',
        iconSvg: icon('sync'),
        headline: 'This looks like a Scrum board',
        bodyLines: [
          html`${pct}% of items carry Sprint data, so this is likely a Scrum project rather than a continuous Kanban flow.`,
          html`Throughput, cycle time, and the forecast still apply and are useful, but they read your board as one continuous flow rather than sprint by sprint.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Flow metrics measure how work moves through a workflow over calendar time, independent of sprint boundaries. That is a valid and common way to read a Scrum board, but it is not the same as a sprint burndown or velocity report, so the numbers will not line up one-to-one with your sprint ceremonies.</p>
          <h5>What to do</h5>
          <p>Nothing needs fixing. Use the flow read for delivery pace and predictability, and keep your sprint reports for sprint planning.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'subtask-rollup',
    tier: 1,
    slotId: 'pageSubtaskRollupBanner',
    affects: () => ['throughput'],
    // Gated on a GitHub Project read: this describes Jira's sub-task hierarchy, which a
    // Project has none of, and the detector reads the Jira type names and Parent columns.
    detect: () => (state.githubProject || state.githubRepository) ? null : detectSubtaskRollup(state.rawRows, {
      excludeOn: state.childSplitExclusion !== 'none',
      isSnapshot: state.inputFormat === 'snapshot',
    }),
    // Keyed on rows (replaced per dataset) AND state.childSplitExclusion, because the
    // gap depends on the toggle: flipping "Exclude sub-tasks" must re-detect
    // without a new upload.
    memoInputs: () => [state.rows, state.childSplitExclusion, state.githubProject, state.githubRepository],
    label: (v) => {
      const { namedSubtasks, d2Renamed, excludeOn } = v;
      if (!excludeOn && namedSubtasks > 0) {
        // Exclusion off → the toggle re-fixes only the NAMED sub-tasks; the d2
        // (unrecognised) ones are counted regardless. In the combined case name that
        // subset so the bell can't imply the toggle alone clears all of them.
        const counted = namedSubtasks + d2Renamed;
        let label = `${counted} ${counted === 1 ? 'sub-task' : 'sub-tasks'} counted as separate deliveries`;
        if (d2Renamed > 0) label += ` (${d2Renamed} from an unrecognised type)`;
        return label;
      }
      return `${v.d2Renamed} unrecognised sub-task${v.d2Renamed === 1 ? '' : 's'} counted as deliveries`;
    },
    banner: (v) => {
      const { namedSubtasks, d2Renamed, d2Types, excludeOn, total } = v;
      /** @type {SafeHtml[]} */
      const bodyLines = [];
      let headline;

      if (!excludeOn && namedSubtasks > 0) {
        // namedSubtasks counts what the toggle removes: the named sub-task types only.
        headline = 'Sub-tasks are counted as separate deliveries';
        bodyLines.push(
          html`<strong>${namedSubtasks}</strong> of ${total} items ${namedSubtasks === 1 ? 'is a sub-task' : 'are sub-tasks'} currently counted as separate delivered items. A sub-task is a piece of a larger story, task or bug, so counting it can inflate throughput against story-level work.`,
        );
        bodyLines.push(html`Turn “Exclude sub-tasks” back on (Filters &amp; Settings) to count delivery-level work only.`);
      } else {
        headline = 'Some sub-tasks aren’t being recognised';
      }

      if (d2Renamed > 0) {
        const typeList = html`${d2Types.slice(0, 3).join(', ')}${d2Types.length > 3 ? ', …' : ''}`;
        bodyLines.push(
          html`<strong>${d2Renamed}</strong> ${d2Renamed === 1 ? 'item is a child' : 'items are children'} of a story, task or bug but ${d2Renamed === 1 ? 'uses' : 'use'} an issue type Flowgauge doesn’t recognise as a sub-task (${typeList}). ${d2Renamed === 1 ? 'It is' : 'They are'} counted as separate delivered items, which can inflate throughput. This usually means a renamed or non-English sub-task type.`,
        );
      }

      // Warning tone (amber .page-banner): delivery counts may be overstated — a
      // metric-honesty caveat, not a friendly note.
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline,
        bodyLines,
        detailHtml: html`<h5>Why this matters</h5>
          <p>Sub-tasks break a story, task or bug into smaller pieces — they are how the work gets done, not separate deliveries. Counting each sub-task as its own delivered item double-counts a single unit of customer-visible work and inflates throughput against story-level commitments. Flowgauge identifies sub-tasks by their issue-type name, so a renamed or non-English sub-task type can slip through and be counted.</p>
          <h5>What to do</h5>
          <p>Keep “Exclude sub-tasks” on (in Filters &amp; Settings) to count delivery-level work only. If a renamed sub-task type is being counted, your throughput is overstated by that many items — rename the type to a standard sub-task type in Jira, or read the figure with that in mind.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'container-exclusion',
    tier: 2,
    slotId: 'pageContainerExclusionBanner',
    affects: () => ['throughput', 'lead-time'],
    detect: () => {
      const count = state.rows.filter(isContainerRow).length;
      if (count === 0) return null;
      return { count, total: state.rows.length, excludeOn: state.excludeContainers, github: state.githubProject != null || state.githubRepository != null };
    },
    // The toggle flips the notice between disclosure and warning without a new upload.
    memoInputs: () => [state.rows, state.excludeContainers, state.githubProject, state.githubRepository],
    label: (v) => `${v.count} parent item${v.count === 1 ? '' : 's'} ${v.excludeOn ? 'left out of' : 'included in'} delivery figures`,
    banner: (v) => {
      const { count, total, excludeOn, github } = v;
      const rule = github
        ? 'An issue is a parent item when its native Issue Type is Epic, when its labels classify it as Epic under the label mapping rules, or when it has sub-issues.'
        : 'Issues of type Epic or Initiative are parent items.';
      const items = html`<strong>${count}</strong> of ${total} items ${count === 1 ? 'is a parent item' : 'are parent items'}`;
      const why = html`<h5>Why this matters</h5>
          <p>A parent item groups work rather than delivering it: it is done when its children are done. Counting it next to those children counts the same work twice and adds its long lifespan to lead time.</p>`;
      if (excludeOn) {
        return {
          variantClass: 'info',
          iconSvg: icon('info'),
          headline: 'Parent items are left out of delivery figures',
          bodyLines: [
            html`${items}, left out of every delivery figure. ${rule}`,
            html`To count them, turn off “Exclude parent items” in Filters &amp; Settings.`,
          ],
          detailHtml: html`${why}
          <h5>What to do</h5>
          <p>Nothing needs fixing. Turn off “Exclude parent items” in Filters &amp; Settings only if your team delivers at the parent level.</p>`,
          expandLabel: 'Why?',
        };
      }
      // Warning tone: counting grouping items can overstate throughput and stretch lead time.
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: 'Parent items are included in delivery figures',
        bodyLines: [
          html`${items}, and “Exclude parent items” is off, so finished ones count as deliveries and ${state.githubRepository ? 'open ones remain filed issues' : 'open ones as work in progress'}. ${rule}`,
          html`Turn “Exclude parent items” back on in Filters &amp; Settings to count delivery-level work only.`,
        ],
        detailHtml: html`${why}
          <h5>What to do</h5>
          <p>Keep “Exclude parent items” on in Filters &amp; Settings unless your team delivers at the parent level.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'workflow-config',
    tier: 2,
    slotId: 'pageWorkflowBanner',
    affects: () => ['wip', 'throughput', 'cycle-time'],
    // Unmemoised (cheap): re-runs computeSuspiciousStatusCategories on every call.
    detect: () => { if (state.githubRepository) return null; const f = computeSuspiciousStatusCategories(); return f.length > 0 ? f : null; },
    label: (v) => `${v.length} workflow status${v.length === 1 ? '' : 'es'} may be mis-categorised for flow`,
    banner: (v) => {
      const doneInflight = v.filter(f => f.kind === 'done-but-inflight');
      const todoCommitted = v.filter(f => f.kind === 'todo-but-committed');
      const nameList = (/** @type {SuspiciousStatusCategory[]} */ arr) => arr.map((f, i) => html`${i ? ', ' : ''}<strong>${f.name}</strong>`);
      const n = v.length;

      // "How to fix" is honest about which import the override editor can actually
      // reach live. TRANSITION imports and NAME-KEYED snapshots (no TiS export, so
      // statusCategoriesById is keyed by status NAME) both let effectiveStatusCategory
      // honour the override directly — re-categorising moves every metric immediately.
      // Only a NUMERIC-ID TiS snapshot is editor-limited: effectiveStatusCategory can't
      // link a current status to its time-in-status ID (the §9 linkage gap), so
      // re-mapping here sharpens the timeline-derived cycle view but does NOT move live
      // WIP/throughput — the dependable fix there is to correct the board in Jira and
      // re-export. This is the SAME predicate (isTisSnapshotCatLimited, 05-filtering.js)
      // that gates the override panel's "cat limit" note — one source, so the copy here
      // and the note there can't drift. Saying "numbers update immediately" on that one
      // case would be a false success signal when the banner clears.
      // RETAINED on a GitHub Project read, retold for it: the Status mapping is editable
      // there and does matter, so gating this would hide a real mis-mapping. The mapping decides
      // work in progress and, through each card's Status history, the first move into Done that
      // delivers it; a card closed without that move is delivered at its close date.
      const isGithubProject = state.githubProject != null;
      const tisSnapshotCatLimited = isTisSnapshotCatLimited();
      const howToFix = isGithubProject
        ? html`Open <strong>Workflow status categories</strong> and move each flagged column to the category that matches how work really flows. Work in progress and the aging view update immediately, and each column drops off this notice as you re-map it.`
        : tisSnapshotCatLimited
          ? html`Open <strong>Workflow status categories</strong> to review each flagged status. For a snapshot CSV like this one, live WIP and throughput follow Jira's own <strong>Status Category</strong> column — so the dependable fix is to correct the status in your Jira board and re-export. Re-mapping it here sharpens the cycle-time view and clears this notice.`
          : html`Open <strong>Workflow status categories</strong> and move each flagged status to the category that matches how work really flows. Numbers update immediately, and each status drops off this notice as you re-categorise it. If one is genuinely fine as-is, leave it.`;

      // Default .page-banner chrome (--text icon), not the missing-data banner's .info
      // accent icon, because this is "your config looks wrong", not "this CSV is just thin".
      /** @type {SafeHtml[]} */
      const bodyLines = [];
      if (doneInflight.length) bodyLines.push(html`Filed under <strong>Done</strong> but named like in-flight work: ${nameList(doneInflight)}.`);
      if (todoCommitted.length) bodyLines.push(html`Filed under <strong>To Do</strong> but named like work already started: ${nameList(todoCommitted)}.`);
      bodyLines.push(isGithubProject
        ? html`Your Status mapping decides what counts as work in progress. It also decides which stage counts as delivered: the first move into a Done stage stops the clock.`
        : html`These categories drive WIP, throughput and cycle time — worth a quick check.`);

      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: `${n} workflow status${n === 1 ? '' : 'es'} may be mis-categorised for flow`,
        bodyLines,
        detailHtml: html`<h5>Why this matters</h5>
          <p>${isGithubProject
    ? html`Each of your Project's Status columns is mapped to <strong>To Do</strong>, <strong>In Progress</strong> or <strong>Done</strong>. A queue mapped to <strong>Done</strong> delivers a card the moment it first moves there, cutting its Cycle Time short and hiding it from work in progress, while a started column left under <strong>To Do</strong> is invisible to work in progress and starts the Cycle Time clock late.`
    : html`Jira's coarse <strong>To Do / In Progress / Done</strong> categories drive every flow metric, and boards often file a step in the wrong bucket. A queue sitting under <strong>Done</strong> counts as finished work — inflating throughput and hiding it from WIP — while a started step left under <strong>To Do</strong> is invisible to WIP and starts the cycle-time clock late.`}</p>
          <h5>How to fix</h5>
          <p>${howToFix}</p>`,
        expandLabel: 'Why?',
        primaryActions: html`<button class="btn btn-primary pb-action" id="workflowConfigReview" type="button">Review status categories</button>`,
      };
    },
    afterRender: (slot) => slot.querySelector('#workflowConfigReview')?.addEventListener('click', openStageEditorModal),
  }),
  defineAdvisory({
    id: 'off-board-statuses',
    tier: 1,
    slotId: 'pageOffBoardBanner',
    affects: () => ['wip', 'cycle-time'],
    // bannerId/stateKey predate the id->camelCase convention (id derives 'offBoardStatusesBanner';
    // the DOM id has always been 'offBoardBanner') — kept as explicit overrides so the DOM id
    // wired into the shell HTML/CSS/JS doesn't move.
    bannerId: 'offBoardBanner',
    stateKey: 'offBoardBannerExpanded',
    // Off-board renders standalone ONLY when not folded into the disclosure (i.e. post-confirm).
    // Unmemoised (cheap): re-runs detectOffBoardStatuses on every call.
    detect: () => {
      if (boardDisclosureActive()) return null;
      const o = detectOffBoardStatuses();
      return o.length > 0 ? o : null;
    },
    label: (v) => `${v.length} status${v.length === 1 ? '' : 'es'} not on your board`,
    banner: (v) => {
      const n = v.length;
      const items = v.reduce((s, o) => s + o.count, 0);
      const nameList = v.map((o, i) => html`${i ? ', ' : ''}<strong>${o.name}</strong>`);

      const bodyLines = [
        html`These appear on your issues but aren't columns on your board, so each was placed in a stage automatically: ${nameList}.`,
        html`${plural(items, 'item')} currently ${items === 1 ? 'sits' : 'sit'} in them. Auto-placement is a best guess, so it's worth checking each one landed in the right stage.`,
      ];

      // Default .page-banner chrome (neutral icon) — like the workflow-config nudge,
      // this is "your board config needs a look", not "this data is thin". A board /
      // columns icon (grid with one square detached) distinguishes it from the
      // workflow triangle and the CFD rising line.
      return {
        iconSvg: icon('off-board'),
        headline: `${n} status${n === 1 ? '' : 'es'} hold${n === 1 ? 's' : ''} work but ${n === 1 ? "isn't" : "aren't"} on your board`,
        bodyLines,
        detailHtml: html`<h5>Why this matters</h5>
          <p>Your board's columns define the workflow Flowgauge uses for work in progress, cycle time and the cumulative flow diagram. A status that isn't a column (usually one that was renamed or removed) has no column position, so Flowgauge infers where it belongs from your issue history. A wrong guess mis-places those items in the flow.</p>
          <h5>What to do</h5>
          <p>Open the <strong>workflow stage editor</strong> and confirm each listed status sits in the right stage (To Do, In Progress or Done). To make it stick on the board itself, add the status as a column in Jira and re-load.</p>`,
        expandLabel: 'Why?',
        primaryActions: html`<button class="btn btn-primary pb-action" id="offBoardReview" type="button">Review in stage editor</button>`,
      };
    },
    afterRender: (slot) => slot.querySelector('#offBoardReview')?.addEventListener('click', openStageEditorModal),
  }),
  defineAdvisory({
    id: 'cfd-dysfunction',
    tier: 1,
    slotId: 'pageCfdBanner',
    // bannerId/stateKey predate the id->camelCase convention (id derives 'cfdDysfunctionBanner';
    // the DOM id has always been 'cfdAdvisoryBanner') — kept as explicit overrides so the DOM id
    // wired into the shell HTML/CSS/JS doesn't move.
    bannerId: 'cfdAdvisoryBanner',
    stateKey: 'cfdAdvisoryBannerExpanded',
    detect: () => {
      if (state.githubRepository) return null;
      const raw = cfdDailyBuckets(state.rows.filter(r => !isStatusUnrecorded(r)), null);
      // Keep the detector's {wip, resolved, created} contract: resolved pools recorded
      // departures, including reopened resolutions and other closed outcomes.
      const buckets = raw ? raw.map(b => ({ date: b.date, created: b.created, resolved: b.done + b.withdrawn, wip: b.wip })) : raw;
      return detectCfdDysfunction(buckets);
    },
    // Composite key: cfdDailyBuckets reads effectiveStatusCategory for its band
    // reconstruction + departure pool, which a no-TiS snapshot stage-editor edit
    // changes by re-deriving statusCategoriesById WITHOUT replacing state.rows — so a
    // rows-only key would serve a stale advisory after a re-categorisation. Keying on
    // both (vs. a cats-only key) is belt-and-braces: it also survives a code path / test
    // helper that swaps rows without re-deriving cats.
    memoInputs: () => [state.rows, state.statusCategoriesById, state.githubRepository],
    label: (v) => v.signals.some(s => s.kind === 'wip-creep') ? 'Recorded flow balance is climbing' : 'Recorded departures have slowed',
    banner: (v) => {
      const { signals, windowDays } = v;
      const creep = signals.find(s => s.kind === 'wip-creep');
      const stall = signals.find(s => s.kind === 'delivery-stall');
      const weeks = Math.round(windowDays / 7);

      const headline = creep ? 'Recorded flow balance is climbing' : 'Recorded departures have slowed';
      /** @type {SafeHtml[]} */
      const bodyLines = [];
      if (creep) {
        bodyLines.push(html`Recorded flow balance rose from about <strong>${creep.startWip}</strong> to <strong>${creep.endWip}</strong> items and held for ${plural(creep.days, 'day')}, over roughly the last ${plural(weeks, 'week')}.`);
        if (stall) bodyLines.push(html`Only <strong>${stall.delivered}</strong> recorded departures occurred in that window.`);
      } else {
        bodyLines.push(html`Recorded flow balance is <strong>${(/** @type {CfdStallSignal} */ (stall)).endWip}</strong> items, with only <strong>${(/** @type {CfdStallSignal} */ (stall)).delivered}</strong> recorded departures in the last ${plural(weeks, 'week')}.`);
      }
      bodyLines.push(html`Recorded flow balance means created items minus recorded dated departures. This balance includes backlog. Old resolution dates can exclude reopened work, and other closed outcomes can also leave the balance. Check the current board before treating it as unfinished work.`);

      // Warning tone (default amber .page-banner, like the workflow-config nudge) — this
      // flags a likely problem in the flow, not just a thin CSV. A trend/activity icon
      // (rising line) distinguishes it from the workflow triangle.
      return {
        iconSvg: icon('trend-up'),
        headline,
        bodyLines,
        detailHtml: html`<h5>Why this matters</h5>
          <p>A rising recorded flow balance means arrivals are outpacing recorded departures. A flat departure line means few dated departures were recorded. This can point to accumulating work, but the balance includes backlog and can differ from current unfinished work when old resolutions exclude reopened items or other closed outcomes leave the balance.</p>
          <h5>What to do</h5>
          <p>Check the current board, then open <strong>Cumulative Flow</strong> for detailed history and <strong>Aging Work in Progress</strong> to find unfinished work needing attention. Finishing in-flight items before starting new ones can reduce that work.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'bulk-migration',
    tier: 1,
    slotId: 'pageBulkMigrationBanner',
    affects: () => ['throughput', 'lead-time', 'cycle-time', 'forecast'],
    detect: () => {
      // getCompleted guarantees a truthy completion date per row; detectBulkMigration
      // defensively drops any non-finite value, so no pre-filter is needed here.
      const ms = getCompleted(state.rows).map(r => +(/** @type {Date} */ (getCompletionDate(r))));
      const hit = detectBulkMigration(ms);
      return hit ? { ...hit, framing: state.inputFormat === 'transitions' ? 'event' : 'cluster' } : null;
    },
    // Composite key: getCompleted → isCompleted reads BOTH effectiveStatusCategory
    // (for the statusCategory/both completion rules) AND state.completionRule, so the
    // completed cohort — and thus the spike — can change without state.rows being
    // replaced. A no-TiS snapshot stage-editor edit re-derives statusCategoriesById
    // in place, and the completion-rule picker flips state.completionRule; a rows-only
    // key misses both.
    memoInputs: () => [state.rows, state.statusCategoriesById, state.completionRule],
    label: (v) => v.framing === 'cluster'
      ? `${v.peakCount} completions share one date (possible bulk migration)`
      : `${v.peakCount} items completed on one day (possible bulk migration)`,
    banner: (v) => {
      const { peakDayMs, peakCount, total, frac, framing } = v;
      // Format the peak day in the LOCAL zone to match the local-day bucketing — every
      // other visible surface (throughput, CFD, the date filter) buckets by local midnight too.
      const dayLabel = new Date(peakDayMs).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      const pct = Math.round(frac * 100);
      const isCluster = framing === 'cluster';
      // A stacked-layers icon (a batch) sets this apart from the cfd trend line and the
      // workflow warning triangle. Shared by both arms below — the tone never differs.
      const batchIcon = icon('layers-two');

      // RETAINED on a GitHub Project read, retold for it: many items sharing one Done
      // move is still a cluster worth flagging. The claim is attributed to the card's first move
      // into a Done stage, never to a Jira Resolution date or Status Category Changed,
      // neither of which exists here.
      if (state.githubProject) {
        return {
          variantClass: 'info',
          iconSvg: batchIcon,
          headline: `${pct}% of completed items share one Done move date`,
          bodyLines: [
            html`<strong>${peakCount}</strong> of ${total} completed items were delivered on the same day (${dayLabel}). Moving a batch of cards into Done in one go — a clean-up sweep, or a board migration — puts that date on all of them, rather than real delivery on that day.`,
            html`Throughput, Lead Time, Cycle Time and the forecast all read the delivery date, so they may be distorted around ${dayLabel}.`,
          ],
          detailHtml: html`<h5>Why this matters</h5>
          <p>Delivery here is each card's first move into a Done stage, or its closed date when it never moved there. When a batch of already-finished cards is moved or closed at once, they all register as completing that day, even though the real work finished much earlier. Any metric that reads completion dates then shows an artificial spike.</p>
          <h5>What to do</h5>
          <p>Use the date filter, or a per-chart date window, to set that day aside, or move the forecast's sampling window to the period after it, so the charts reflect the team's real pace instead of the sweep.</p>`,
          expandLabel: 'Why?',
        };
      }

      // Copy branches on framing. The 'event' copy makes the timeline claim ("reached
      // Done on one day"); the 'cluster' copy claims only the data fact (many items share one
      // completion date) because a snapshot's completion is the bulk-stampable Resolution/SCC
      // field — see the header. Both render the SAME banner (id/slot) — the formats are
      // mutually exclusive, so only one ever fires per dataset.
      const headline = isCluster
        ? `${pct}% of completed items share one completion date`
        : `${peakCount} items reached Done on ${dayLabel}`;
      const bodyLines = isCluster
        ? [
          html`<strong>${peakCount}</strong> of ${total} completed items carry the same completion date (${dayLabel}). On a CSV export that date comes from the Resolution or Status Category Changed field, which a bulk update or board reconfiguration stamps across many issues at once, rather than real delivery on that day.`,
          html`Throughput, lead and cycle time, and the forecast all read that date, so they may be distorted around ${dayLabel}.`,
        ]
        : [
          html`That's <strong>${pct}%</strong> of all ${total} completed items finishing on a single day, which usually means a bulk migration or a board reconfiguration rather than real delivery.`,
          html`Throughput, lead and cycle time, and the forecast all read completion dates, so they may be distorted around ${dayLabel}.`,
        ];
      const detailHtml = isCluster
        ? html`<h5>Why this matters</h5>
          <p>Completion here is each item's Resolution or Status Category Changed date. When a large batch of items is bulk-updated or migrated, Jira stamps that field with one date across all of them, even though the real work finished much earlier. Any metric that reads completion dates then shows an artificial spike on that date.</p>
          <h5>What to do</h5>
          <p>Use the date filter, or a per-chart date window, to set that day aside, or move the forecast's sampling window to the period after it, so the charts reflect the team's real pace instead of the migration.</p>`
        : html`<h5>Why this matters</h5>
          <p>Completion here is the moment each item first entered a Done status in its history. When a large batch of already-finished items is moved into a Done column at once (a board reconfiguration or a migration), they all register as completing that day, even though the real work finished much earlier. Any metric that reads completion dates then shows an artificial spike.</p>
          <h5>What to do</h5>
          <p>Use the date filter, or a per-chart date window, to set that day aside, or move the forecast's sampling window to the period after it, so the charts reflect the team's real pace instead of the migration.</p>`;

      // Informational (blue .info, like the missing-data banner) — this is a data-quality
      // caveat, not a flow problem the team caused.
      return {
        variantClass: 'info',
        iconSvg: batchIcon,
        headline,
        bodyLines,
        detailHtml,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'export-recency',
    tier: 1,
    slotId: 'pageExportRecencyBanner',
    affects: () => ['wip', 'work-item-age', 'forecast'],
    // A live pull is current by definition (see the header in 16e) -> never stale. A GitHub
    // Project read is current at READ time for the same reason: issue activity age is
    // not export age, however quiet the board has been, and there is no file to re-export.
    detect: () => (state.liveActive || state.githubProject || state.githubRepository) ? null : detectExportRecency(dataRightEdgeMs(state.rows), Date.now()),
    // This advisory's verdict depends on the wall clock (detect reads Date.now()),
    // unlike every pure-data sibling. A rows-only key freezes the classification at first
    // compute, so a tab held open past STALE_DAYS never starts flagging. The day-bucket input
    // makes the memo recompute at most once per day without re-running on every render.
    memoInputs: () => [state.rows, state.githubProject, Math.floor(Date.now() / MS_PER_DAY), state.githubRepository],
    // future variant carries a NEGATIVE ageDays — label it as future-dated, not "-N days old".
    // Uses v.aheadDays (truncated toward zero), not Math.abs(v.ageDays) (floor
    // rounds away from zero for a negative age and would over-report the magnitude).
    label: (v) => v.future
      ? `Export is dated about ${v.aheadDays} day${v.aheadDays === 1 ? '' : 's'} in the future`
      : `Export is about ${v.ageDays} days old`,
    banner: (v) => {
      const { ageDays, edgeMs, future, aheadDays } = v;
      const dayLabel = fmtFullDate(new Date(edgeMs));
      // Same clock icon + info tone for both variants (a data-quality caveat, not a flow problem
      // the team caused). Only the copy differs: stale = "frozen in the past"; future = "dated
      // ahead of today", which signals a clock-skewed export or a misread date rather than age.
      const iconSvg = icon('clock');

      if (future) {
        return {
          variantClass: 'info',
          iconSvg,
          headline: `This export is dated in the future`,
          bodyLines: [
            html`The most recent activity in this file is dated <strong>${dayLabel}</strong> — about ${aheadDays} day${aheadDays === 1 ? '' : 's'} ahead of today.`,
            html`That usually means the computer that exported the file had its clock set wrong, or a date was read in the wrong order, so any now-relative numbers (work in progress, aging, the forecast) may be off.`,
          ],
          detailHtml: html`<h5>Why this matters</h5>
          <p>Flowgauge dates work from the timestamps in the file. If those run ahead of today, item aging and anything measured “as of now” are computed against a future date, so they cannot be trusted.</p>
          <h5>What to do</h5>
          <p>Check the clock on the machine that exported the file, confirm the date format read correctly (day-first vs month-first), and re-export. History-based metrics (throughput, lead and cycle time, and the distributions) are less affected.</p>`,
          expandLabel: 'Why?',
        };
      }

      // Info tone (blue .info, like bulk-migration): a data-quality caveat, not a flow
      // problem the team caused. A clock icon sets it apart from the layers/triangle icons.
      return {
        variantClass: 'info',
        iconSvg,
        headline: `This export is about ${ageDays} days old`,
        bodyLines: [
          html`The most recent activity in this file is from <strong>${dayLabel}</strong>, so anything describing the board right now reflects that date, not today.`,
          html`Work in progress, item aging, open bugs, and the forecast’s recent pace are all read as of the export date.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>Flowgauge reads a file, not a live board, so it can only describe the board as it was when the export was taken. Counts of what is in progress or aging keep changing on a real board, but a file is frozen at the moment of export.</p>
          <h5>What to do</h5>
          <p>Re-export from Jira for an up-to-date view, or read the now-relative numbers as a snapshot from ${dayLabel}. History-based metrics (throughput, lead and cycle time, and the distributions) are not affected by age.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'left-censored',
    tier: 1,
    slotId: 'pageLeftCensoredBanner',
    affects: () => ['lead-time', 'cycle-time'],
    // A live Jira read pulls each issue's whole changelog: there is no export window to widen.
    detect: () => !state.liveActive && state.inputFormat === 'transitions'
      ? detectLeftCensored(state.rows, name => state.statusCategoriesById[name])
      : null,
    // Composite key: the detector reads state.statusCategoriesById (the category
    // lookup that sets each item's commitment point), so it must be declared. In today's routing a
    // transitions re-categorisation re-bakes via commitWorkflowEdit in 04a-csv-workflow.js,
    // which replaces state.rows — so a rows-only key already busts and never served a stale count.
    // Declaring the read is belt-and-braces (matches cfd/bulk-migration): it survives any future
    // path or test helper that changes categories without replacing rows. Pinned by the
    // memoInputs-completeness test.
    memoInputs: () => [state.rows, state.statusCategoriesById],
    label: (v) => `${v.censored} item${v.censored === 1 ? '' : 's'} started before this history`,
    banner: (v) => {
      const { censored, total } = v;
      const pct = Math.round(v.frac * 100);
      return {
        variantClass: 'info',
        iconSvg: icon('history'),
        headline: `${censored} item${censored === 1 ? '' : 's'} ${censored === 1 ? 'was' : 'were'} already in progress when this history begins`,
        bodyLines: [
          html`About <strong>${pct}%</strong> of items (${censored} of ${total}) have no recorded start in this export. Their first change is already past the To Do stage, so they were underway before the earliest date here.`,
          html`Lead and cycle time for those items are measured from the start of the captured history, not their real start, which reads them shorter than they actually were.`,
        ],
        detailHtml: html`<h5>Why this matters</h5>
          <p>This usually means the export covers a limited window (for example the last 90 days) rather than the full history. Items that were already in progress at the window’s edge look like they started there, biasing lead and cycle time downward and understating how long work has really been open.</p>
          <h5>What to do</h5>
          <p>Re-export with a longer date range (or no date limit) so each item’s real start is captured, or read the earliest lead and cycle times as a lower bound rather than the true figure.</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
  defineAdvisory({
    id: 'live-partial',
    tier: 1,
    slotId: 'pageLivePartialBanner',
    affects: () => ['throughput', 'wip', 'cycle-time', 'forecast'],
    // Unmemoised (cheap): re-runs computeLivePartialAdvisory on every call. No afterRender —
    // this banner has no action button.
    detect: computeLivePartialAdvisory,
    label: (v) => `${v.failed} issue${v.failed === 1 ? '' : 's'} couldn’t be loaded from Jira`,
    banner: (v) => {
      const n = v.failed;
      // which failure kinds made the pull partial. Each {kind,count} is mapped
      // through liveKindFriendlyLabel (01-live-connect.js — a fixed phrase set, never
      // the raw kind) and merged so two raw kinds mapping to the same phrase (e.g.
      // http-500 + http-502 → "server error") sum into one line, not a duplicate.
      const reasons = livePartialReasons(v.kinds);
      const bodyLines = [html`Every metric here is computed over the issues that DID load, so throughput, WIP, cycle time and the forecast read slightly LOW. The usual cause is a permission gap on issue history or a transient API error.`];
      if (reasons) bodyLines.unshift(reasons);
      // "What to do" tailored to the dominant failure kind (auth → reconnect, etc.);
      // falls back to the generic retry copy when there are no kinds or the top kind is "other".
      const remediation = livePartialRemediation(v.kinds);
      return {
        iconSvg: WARNING_TRIANGLE_ICON,
        headline: `${n} issue${n === 1 ? '' : 's'} couldn’t be loaded — the board is shown without ${n === 1 ? 'it' : 'them'}`,
        bodyLines,
        detailHtml: html`<h5>Why this matters</h5>
          <p>Flow metrics are counts and durations over your issues; dropping some makes the picture incomplete rather than wrong — the numbers are a floor, not the full board.</p>
          <h5>What to do</h5>
          <p>${remediation || html`Refresh the board to retry the failed issues. If it persists, check that your account can read those issues' history (the Development / changelog permission).`}</p>`,
        expandLabel: 'Why?',
      };
    },
  }),
];

// Render every advisory banner in table order.
function renderAdvisoryBanners() {
  for (const a of ADVISORIES) a.render();
}

/** @param {AdvisoryId} id */
function advisoryById(id) { return ADVISORIES.find(a => a.id === id); }
// Memoised detector result for one advisory (the public accessor).
/** @param {AdvisoryId} id @returns {unknown} */
function computeAdvisory(id) { const a = advisoryById(id); return a && a.detect ? a.detect() : null; }
// Render one advisory's banner in place: the CI batch paint uses it to refresh only the read disclosure.
/** @param {AdvisoryId} id */
function renderAdvisoryBanner(id) { const a = advisoryById(id); if (a) a.render(); }
