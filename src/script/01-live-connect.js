// ============================================================================
// LIVE-CONNECT (desktop only)
// ============================================================================
// Dormant capability probe (`docs/desktop-shell.md`; desktop runtime seam in
// `docs/ARCHITECTURE.md`). True ONLY inside the Tauri
// desktop shell; in any browser build window.__TAURI__ is undefined so this is
// always false and every live-connect branch hung off it stays unreachable.
// Requires app.withGlobalTauri=true in tauri.conf.json — there is no bundler here
// to import @tauri-apps/api. HARD INVARIANT: IS_DESKTOP may gate ONLY shell-level
// concerns — (a) platform-only UI surfaces (the live-connect panel, the snapshots
// button, the native changelog fetch); (b) the web-only measurement it short-circuits
// (02b-analytics);
// (c) pure user-facing COPY strings (the web privacy claims are textually FALSE in
// the native app — the 11-rendering footer note and the 25-init privacy-copy swap);
// (d) desktop-only CONTROLS carrying no data or computation path (the 25-init "open
// notices" button, which only invokes a Rust command to open a bundled text file in
// the OS default viewer) and store-rule DOM removals (25-init's footer-support strip,
// App Store 3.1.1). It must NEVER appear in parse / normalize / metrics / chart /
// render code — the desktop delta is a bounded input adapter feeding the SAME
// computeFlowFromTransitions engine, so both builds compute identical numbers from
// identical input. That prohibition is the whole point; (a)-(d) are shell, not maths.
// tests/desktop-privacy-copy.spec.ts guards the copy + control carve-out.
// Resolve the Tauri invoke fn across runtime shapes. Tauri v2 (this app ships
// `tauri = "2"` + withGlobalTauri) exposes it at window.__TAURI__.core.invoke; the
// bare window.__TAURI__.invoke is the v1 shape. Accept EITHER so the probe and the
// live pull work on the real v2 binary (where bare .invoke does NOT exist — that
// bug would silently disable the whole feature on its only platform) and under a
// stubbed test runtime.
/** @returns {TauriInvoke|null} */
function tauriInvoke() {
  const t = window.__TAURI__;
  return (t && ((t.core && t.core.invoke) || t.invoke)) || null;
}
// Sends a diagnostic timing report to the native log: no bridge sends nothing, and a refusal only
// warns, because a report never blocks or fails a load.
/** @param {'github_load_report'|'usage_open_report'} command @param {object} report */
async function reportLoadTiming(command, report) {
  const invoke = tauriInvoke();
  if (!invoke) return;
  try {
    await invoke(command, { report });
  } catch (e) {
    console.warn(`${command} was not logged`, e);
  }
}
// The outcome a GitHub load reports when it did not commit: a cancel is never a load, and a load a
// newer one replaced is superseded, whatever else it settled as.
/** @param {() => boolean} isCurrent @param {string} settled */
function githubLoadOutcome(isCurrent, settled) {
  return state.liveCancelRequested ? 'cancelled' : !isCurrent() ? 'superseded' : settled;
}
const IS_DESKTOP = !!tauriInvoke();
// Eject-chip copy for a showing live board: the eject is Change board, not Disconnect.
// The two Jira board actions keep one name wherever they are offered: the header chip menu and the Filters drawer's Source section.
const LIVE_BOARD_ACTION_LABELS = { refresh: 'Refresh board', change: 'Change project / board…' };
const LIVE_EJECT_COPY = { title: 'Eject this board — pick a different project or board', label: 'Eject board — pick a different project or board' };

// The ONE seam that turns (site, boardId, project) into a board shape — used by every
// caller that needs a TRUE board config (initial load, refresh, reload-rehydrate) so none
// of them can drift onto a stashed/frozen shape by accident. boardId == null means
// there's no board to configure (a project-scoped fallback pull) — return `fallback`
// unchanged. Otherwise fetch + convert, degrading to `fallback` on any failure but the shared
// Jira allowance (thrown, for the caller to show) or an unusable result (no columns, or no
// column resolved any status) — a transient config blip must never downgrade a caller's
// best-known shape, only a first load degrades to null (→ inference).
/**
 * @param {TauriInvoke} invoke @param {string} site @param {number|null|undefined} boardId @param {string} project
 * @param {LiveBoardShape|null} fallback @param {() => boolean} isCurrent
 */
async function liveFetchBoardShape(invoke, site, boardId, project, fallback, isCurrent) {
  if (boardId == null) return fallback;
  try {
    // Tauri maps camelCase JS keys → snake_case Rust params (boardId → board_id).
    const raw = await invoke('jira_board_config', { site, boardId: Number(boardId), project });
    if (!isCurrent()) return fallback;
    const shape = jiraBoardConfigToShape(raw);
    // Degrade unless the config actually resolved a usable workflow: no columns, or NO
    // column resolved any status (e.g. a board whose columns reference statuses from other
    // projects), means there's nothing real to seed.
    if (!shape.columns.length || shape.columns.every(c => !c.statusNames.length)) return fallback;
    return shape;
  } catch (e) {
    if (!isCurrent()) return fallback;
    // The shared allowance refuses the pull that would follow too, so the caller shows it instead.
    if (/** @type {LiveFailure|null|undefined} */ (e)?.kind === 'shared-pool-exhausted') throw e;
    console.warn('Board config unavailable — keeping prior shape:', e);
    return fallback;
  }
}

// ----------------------------------------------------------------------------
// Connect UI + live-pull orchestrator (DESKTOP ONLY — gated by IS_DESKTOP)
// ----------------------------------------------------------------------------
// renderLiveConnectPanel() injects the connect card into the storefront ONLY on
// desktop (if (!IS_DESKTOP) return) — so the web build never has
// [data-live-connect]/#liveConnectPanel in the DOM (the desktop-seam.spec
// web-invariant). The flow is BOARD-FIRST (the API knows the true board, so the
// board is the unit of selection — it supersedes the free-text project key):
//   1. connect (site + email + token) → jira_connect validates creds
//   2. choose a board → jira_boards lists them; pick one
//   3. load → jira_board_config seeds the TRUE workflow + jira_fetch pulls issues
// The ingest tail (liveIngestOutcome) reuses parseCSVFromText's success sequence
// (normalizeRows → beginNewDataset → renderDashboard) so the live and CSV
// paths converge at the SAME chokepoint. If boards can't be listed (restricted
// scope), a project-key fallback runs the inference path so live connect is never a
// regression. The Basic token is entered in page JavaScript, passed once to `jira_connect`, then the form is cleared.
// It is never copied to app state, `localStorage`, or logs; Rust may remember a validated connection, manual or Connect with Jira, in the native credential store.
// Only the connected SITE is remembered (liveConnect.site) so the board/project loads can address the right tenant.

// Connect-surface status — the default target. A thin alias over liveSetStatus so the two
// can't drift (one body); the connect callers read clearer without threading a target.
/** @param {string} msg @param {boolean} [isError] */
function liveConnectSetStatus(msg, isError) {
  liveSetStatus(LIVE_PROGRESS_TARGETS.connect, msg, isError);
}

// The status line of the source holding a saved copy: an error sentence about deleting it.
/** @param {LiveSavedPullKey} key @param {string} message */
function liveSavedPullSetStatus(key, message) {
  if (key === 'jira') liveConnectSetStatus(message, true);
  else githubSetStatus(message, true);
}

// Every Jira rejection reaches the page as a `{kind, ...}` object (Rust's JiraFailure). Each
// command's wording table maps the kind to a one-line, user-facing message (status/endpoint codes
// only — never the token or a response body, enforced Rust-side), decoded by liveFailureText.
const LIVE_OAUTH_RENEWAL_REJECTED = 'Jira rejected the sign-in. Connect again with Connect with Jira. Any displayed Jira data will not refresh.';
const LIVE_OAUTH_RENEWAL_NETWORK = 'Could not renew the Jira connection. Check your connection, then retry your Jira action.';
const LIVE_OAUTH_RENEWAL_UNAVAILABLE = 'Could not renew the Jira connection. Try your Jira action again.';
const LIVE_STORAGE_BLOCK_ERROR = 'Flowgauge couldn’t protect the saved Jira sign-in on this machine. Check the app-data folder permissions and free space, then try again.';
const LIVE_STORAGE_UNCONFIGURED_ERROR = 'Flowgauge’s local credential storage did not initialize. Restart the desktop app; if this continues, contact support.';
const LIVE_AUTH_FAILED_ERROR = 'Sign-in failed — check your email and API token.';
const LIVE_FORBIDDEN_ERROR = 'Your account can’t read that project (or an admin must approve the connection).';
const LIVE_INVALID_SITE_ERROR = 'That doesn’t look like a Jira site (expected your-team.atlassian.net).';
const LIVE_OAUTH_TOKEN_SWAP_ERROR = 'Sign-in couldn’t be completed (the token exchange failed). Check your connection and try again.';
const LIVE_JIRA_UNREACHABLE_ERROR = 'Couldn’t reach Jira. Check your site address and connection, then try again.';

// A seconds count a rate-limit failure carries: a non-negative safe integer, else absent (null).
/** @param {unknown} value */
function liveFailureSeconds(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : null;
}

// Every app signed in with Connect with Jira draws on one shared allowance; `reset` is the seconds
// until it refills. An API token does not draw on it. `nextStep` is the surface's way past it.
/** @param {LiveFailure} failure @param {string} nextStep */
function liveSharedPoolSentence(failure, nextStep) {
  const reset = liveFailureSeconds(failure.reset);
  // A reset too far off to form a date reads as unknown, never as "Invalid Date".
  const at = reset === null ? null : new Date(Date.now() + reset * 1000);
  const until = at === null || Number.isNaN(at.getTime()) ? 'for now' : `until ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  return `Flowgauge’s shared Jira allowance is used up ${until}. ${nextStep}`;
}

// Jira kept refusing after the retries; `retry` is its last Retry-After in seconds, and
// `offer_token` says an API token would get past the limit, by the surface's `tokenRoute`.
/** @param {LiveFailure} failure @param {string} tokenRoute */
function liveThrottledSentence(failure, tokenRoute) {
  const wait = liveWaitPhrase(liveFailureSeconds(failure.retry));
  return failure.offer_token === true
    ? `Jira is limiting requests. Wait ${wait} and try again, or ${tokenRoute}.`
    : `Jira is limiting requests. Wait ${wait}, then try again.`;
}

// Connected: the way past either limit is to disconnect and come back with an API token.
const liveSharedPoolText = (/** @type {LiveFailure} */ failure) => liveSharedPoolSentence(failure, 'To keep going now, disconnect and sign in with your email and an API token, which doesn’t use the shared allowance.');
const liveThrottledText = (/** @type {LiveFailure} */ failure) => liveThrottledSentence(failure, 'disconnect and sign in with your email and an API token');

// The wording of a board read's rejection (jira_boards, jira_projects, jira_board_config,
// jira_fields, jira_fetch), by its failure kind. Kinds not listed, including the transport, client
// and pull-shape kinds, get the floor.
const JIRA_READ_FAILURES = {
  kinds: new Map(/** @type {LiveWordingEntries} */ ([
    ['shared-pool-exhausted', liveSharedPoolText],
    ['throttled', liveThrottledText],
    ['storage-block-failed', LIVE_STORAGE_BLOCK_ERROR],
    ['oauth-renewal-network', LIVE_OAUTH_RENEWAL_NETWORK],
    ['oauth-renewal-unavailable', LIVE_OAUTH_RENEWAL_UNAVAILABLE],
    ['oauth-renewal-auth-failed', LIVE_OAUTH_RENEWAL_REJECTED],
    ['auth-failed', LIVE_AUTH_FAILED_ERROR],
    ['forbidden', LIVE_FORBIDDEN_ERROR],
    ['not-connected', 'Not connected — enter your details and connect first.'],
    ['invalid-site', LIVE_INVALID_SITE_ERROR],
  ])),
  floor: LIVE_JIRA_UNREACHABLE_ERROR,
};

// The wording of a jira_connect rejection, by its failure kind (`{kind, ...}` from Rust). Kinds
// not listed, including the transport and client kinds, get the floor shared with JIRA_READ_FAILURES.
const JIRA_CONNECT_FAILURES = {
  kinds: new Map(/** @type {LiveWordingEntries} */ ([
    ['shared-pool-exhausted', liveSharedPoolText],
    ['throttled', liveThrottledText],
    ['storage-block-failed', LIVE_STORAGE_BLOCK_ERROR],
    ['storage-unconfigured', LIVE_STORAGE_UNCONFIGURED_ERROR],
    ['invalid-credential', 'Check the email and API token you entered, then try again.'],
    ['auth-failed', LIVE_AUTH_FAILED_ERROR],
    ['forbidden', LIVE_FORBIDDEN_ERROR],
    ['invalid-site', LIVE_INVALID_SITE_ERROR],
  ])),
  floor: LIVE_JIRA_UNREACHABLE_ERROR,
};

// The wording of a jira_oauth_begin or jira_oauth_select_site rejection, by its failure kind.
// `cancelled` is the user's own Cancel, not a failure: the caller checks that kind to render it
// neutrally. Kinds not listed get the floor.
const JIRA_OAUTH_FAILURES = {
  kinds: new Map(/** @type {LiveWordingEntries} */ ([
    ['cancelled', 'Sign-in cancelled.'],
    // Not connected yet, and the token form is on screen beside Connect with Jira.
    ['shared-pool-exhausted', (/** @type {LiveFailure} */ failure) => liveSharedPoolSentence(failure, 'To connect now, sign in with your email and an API token below, which doesn’t use the shared allowance.')],
    ['throttled', (/** @type {LiveFailure} */ failure) => liveThrottledSentence(failure, 'sign in with your email and an API token below')],
    ['storage-block-failed', LIVE_STORAGE_BLOCK_ERROR],
    ['storage-unconfigured', LIVE_STORAGE_UNCONFIGURED_ERROR],
    ['port-in-use', 'Another Jira sign-in is already in progress (or port 8117 is busy). Close the other attempt and try again.'],
    ['browser-open-failed', 'Couldn’t open your browser to sign in. Open Jira in a browser yourself, or connect with email + API token instead.'],
    ['oauth-not-configured', 'This copy of Flowgauge was built without Atlassian sign-in. Connect with email + API token instead.'],
    ['callback-timeout', 'Sign-in timed out before it finished in the browser. Start it again and complete the Jira sign-in promptly.'],
    ['consent-denied', 'Jira didn’t grant access (the sign-in was cancelled, or your Atlassian account has no Jira site it can grant). Start the sign-in again, or ask an admin for access.'],
    ['authorize-failed', 'Atlassian reported a problem with the sign-in request, so it couldn’t complete. Please try again, or connect with email + API token.'],
    ['no-accessible-sites', 'Your Atlassian account can’t access any Jira site. Ask an admin for access, then try again.'],
    ['no-access-token', 'Sign-in didn’t return a valid token. Please try again.'],
    ['token-swap-rate-limited-relay', 'Flowgauge’s sign-in relay is rate-limiting attempts. Wait one minute, then try again.'],
    ['token-swap-rate-limited-atlassian', 'Atlassian is rate-limiting sign-in. Wait for the limit to reset, then try again.'],
    ['token-swap-rate-limited-unknown', 'Sign-in is being rate-limited. Wait, then try again.'],
    ['token-swap-network', LIVE_OAUTH_TOKEN_SWAP_ERROR],
    ['token-swap-failed', LIVE_OAUTH_TOKEN_SWAP_ERROR],
    ['token-swap-badjson', LIVE_OAUTH_TOKEN_SWAP_ERROR],
    ['invalid-site-index', 'Couldn’t read your Jira site details. Try again, or connect with email + API token.'],
  ])),
  floor: 'Sign-in with Jira didn’t complete. Please try again, or connect with email + API token.',
};

// Map a per-issue changelog failure kind (from result.errorKinds, Rust-side —
// see src-tauri/src/jira/pull.rs) to a fixed, user-facing phrase. PRIVACY: only this
// mapped static phrase may reach the DOM — never the raw kind string, an issue
// key, a token, or a response body (the `else` branch is the honesty floor).
/** @param {string} kind */
function liveKindFriendlyLabel(kind) {
  const code = String(kind || '').toLowerCase();
  if (code.includes('auth-failed')) return 'authentication failed';
  if (code.includes('forbidden')) return 'not permitted';
  if (code.includes('throttled')) return 'rate-limited';
  if (code.includes('network-error')) return 'network error';
  if (code.includes('bad-json')) return 'unexpected response';
  if (code.includes('changelog-overflow')) return 'too much history';
  // The per-issue changelog page arrived malformed. Its bulk twin (changelog-bulk-shape) is
  // deliberately NOT mapped: a bulk failure falls back to the per-issue drain and never reaches
  // errorKinds, so a label for it would claim coverage of a state the user can't be shown.
  if (code.includes('changelog-page-shape')) return 'unreadable history page';
  if (code.includes('changelog-bad-timestamp')) return 'unreadable history timestamp';
  if (code.includes('http-')) return 'server error';
  return 'other error';
}

// The Flagged custom-field id is tenant-specific, so we resolve it BY NAME from /field at connect
// (jiraResolveFlagFieldId) and pass it to every jira_fetch — keeping the current-flag bool (→ the
// "Currently blocked" count) correct on any board, not just ones where it's customfield_10021.
// Defaults to the common id so a /field failure degrades to today's behaviour, not worse. One source
// of truth for that default — JIRA_FLAG_FIELD_ID — so a future bump can't update one copy and miss this.
const LIVE_FLAG_FIELD_DEFAULT = JIRA_FLAG_FIELD_ID;

// Connected-tenant state (NOT secrets). The site is needed by the board/project
// loads after connect; the board list backs the chooser + filter. The token is
// never held here — retained credentials stay in the Rust process session only.
const liveConnect = {
  wired: false,
  site: '',
  boards: /** @type {JiraBoard[]} */ ([]),
  boardsPartial: false,   // true when jira_boards truncated the list (BOARD_CAP / backstop) — surfaced by liveShowBoardChooser
  projects: /** @type {JiraProject[]} */ ([]),   // projects listed post-connect (the project-first chooser); the unit both connect methods share
  projectsPartial: false,   // true when jira_projects truncated the list — surfaced by liveShowProjectChooser
  sites: /** @type {{name: string, host: string}[]} */ ([]),   // sites offered by jira_oauth_begin's 'chooseSite' branch (>1 accessible site); each {name, host} — NO cloudid on the wire, the ARRAY INDEX is the site's identity for jira_oauth_select_site
  method: 'basic',   // 'basic' | 'oauth' — set at connect; gates the OAuth boards-off path in liveSelectProject
  flagField: LIVE_FLAG_FIELD_DEFAULT,
  lastPull: /** @type {JiraLiveRequest|null} */ (null),   // {project, boardShape, boardLabel} of the last live pull — replayed by liveRefreshBoard. Set on EVERY pull (board + fallback) by JIRA_SOURCE.read, before the fetch; cleared on Disconnect. Unreachable after a CSV/snapshot load (the chip hides), so no extra clear needed there.
  sourcePick: 'liveConnectPanel',
  // The warning last shown or dismissed as the dock's reason card, and the problem behind it (issue
  // plus cleanup state); a dismissed one stays dismissed while the same problem holds, until the
  // status stops warning or a refresh or a board change clears it.
  dockWarning: '',
  dockWarningKey: '',
  githubTimer: /** @type {number|null} */ (null),   // the one countdown timer (the sign-in code's lifetime)
  githubSizeCheck: /** @type {GithubSizeCheck|null} */ (null),   // the repository size check in flight ({cancel}); its identity fences the answer, and Cancel only discards it
  githubEstimate: /** @type {{generation: number, repositories: readonly UsageRepositoryChoice[], request: GithubRepositoryRequest}|null} */ (null),    // the load the estimate panel waits on ({generation, repositories, request}), or null
};

// ── Live-pull progress + cancel ──────────────────────────────────────────────
// A long pull (a 2000-issue board is multiple minutes — one paced changelog call per
// issue) shows live progress with a way to stop: jira_fetch
// streams per-issue progress over a Tauri ipc::Channel and honours a cancel signal.

// The phase jira_fetch ticks under when a parity mismatch re-fetches the whole listing per issue
// (jira/pull.rs PHASE_CHANGELOG_RERESOLVE): the bar visibly restarts from zero, so the JS names why.
const LIVE_PHASE_RERESOLVE = 'changelog-reresolve';

// The live pull paints progress into ONE of two surfaces, chosen by an EXPLICIT target
// threaded from the caller (NOT a mutable module flag — a missed reset would silently
// mis-route a later pull's progress). 'connect' = the in-#emptyState connect surface (first
// connect); 'refresh' = the top-level #liveRefreshDock that floats over the live board so a
// Refresh never tears the dashboard down. The painters read element ids off the target, so
// the connect path stays byte-for-byte its old self (its target is the default).
const LIVE_PROGRESS_TARGETS = {
  connect: { wrap: 'liveConnectProgress', bar: 'liveProgressBar', fill: 'liveProgressFill', count: 'liveProgressCount', cancel: 'liveProgressCancel', status: 'liveConnectStatus', useToken: 'liveConnectUseToken', refocus: ['liveBoardSelect', 'liveProjectSelect', 'liveConnectProject', 'liveProjectDisconnect', 'liveConnectSite'], dock: false },
  refresh: { wrap: 'liveRefreshProgress', bar: 'liveRefreshBar', fill: 'liveRefreshFill', count: 'liveRefreshCount', cancel: 'liveRefreshCancel', status: 'liveRefreshStatus', useToken: 'liveRefreshUseToken', refocus: [], dock: true },
};

// A board read's failure on a Jira surface: its sentence, plus the switch to an API token where
// one gets past the refusal (the shared allowance, or a limit Rust marks `offer_token`). Every
// other status write hides the switch again (liveSetStatus).
/** @param {LiveSurface} surface @param {unknown} failure */
function liveShowJiraReadFailure(surface, failure) {
  const sentence = liveShowError(surface, JIRA_READ_FAILURES, failure);
  if (liveRateLimitRefusal(failure)) {
    /** @type {HTMLElement} */ (document.getElementById(/** @type {string} */ (surface.useToken))).hidden = false;
  }
  return sentence;
}

// A listing refused where an API token is the way past (the shared allowance, or a limit Rust marks
// `offer_token`) says so with the switch: falling back to a project key or an inferred pull would
// only meet the same limit. An ordinary throttle keeps the listing's fallback as its retry route.
/** @param {unknown} failure */
function liveRateLimitRefusal(failure) {
  return /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'shared-pool-exhausted'
    || (/** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'throttled' && /** @type {LiveFailure} */ (failure).offer_token === true);
}

// "Disconnect and use an API token": end the Jira sign-in and land on the token form's first field.
function liveSwitchToApiToken() {
  pickConnectSource('liveConnectPanel');
  liveDisconnect();
  document.getElementById('liveConnectSite')?.focus();
}

// Build the progress Channel DEFENSIVELY. The real desktop runtime always exposes
// window.__TAURI__.core.Channel, but a test stub may not — returning null there keeps
// the existing live-connect specs (whose stubs predate the Channel) green WITHOUT
// touching them, and on desktop the constructor always exists so this is never null.
// jira_fetch requires the channel arg; passing a null `onProgress` only ever reaches a
// stub that ignores it (the null path can't hit the real Rust command).
/**
 * @template T
 * @returns {LiveChannel<T>|null}
 */
function makeLiveProgressChannel() {
  const core = window.__TAURI__ && window.__TAURI__.core;
  const Ctor = core && core.Channel;
  return Ctor ? new Ctor() : null;
}

function liveGoToConnectWithJira() {
  liveReturnToEmpty();
  pickConnectSource('liveConnectPanel');
  document.getElementById('liveConnectOAuth')?.focus();
}

// The connect panel notice's sentence and button label for a status that carries credentials.
/** @param {LiveCredentialState} status */
function liveCredentialNotice(status) {
  const credential = status.credentials;
  let message = '';
  let action = '';
  if (credential.restorePending) {
    message = 'Checking your saved Jira sign-in…';
    action = 'Disconnect';
  } else if (credential.cleanupPending) {
    if (status.connected && !credential.issue) {
      message = 'Connected for this session. Clearing any saved Jira sign-in…';
      action = 'Disconnect';
    } else if (credential.issue === 'interrupted') {
      message = status.connected
        ? 'Clearing the saved Jira sign-in was stopped by another sign-in attempt. This connection still works for this session. Disconnect and retry clearing it.'
        : 'Clearing the saved Jira sign-in was stopped by another sign-in attempt. Retry clearing it.';
    } else if (credential.issue === 'restore-block-failed' && !status.connected) {
      message = 'Disconnected for this session. Flowgauge could not protect the saved sign-in against restart. Keep the app open, check local file permissions and free space, then retry clearing it.';
    } else if (credential.issue === 'corrupt' && !status.connected) {
      message = 'The saved Jira sign-in could not be read. Retry clearing it, then connect again.';
    } else if (credential.issue === 'unconfirmed' || credential.issue === 'filesystem') {
      message = status.connected
        ? 'This connection works for this session and will not be remembered. Flowgauge could not finish clearing the saved sign-in. Check local file permissions and free space, then disconnect and retry clearing it.'
        : 'Could not confirm whether the saved Jira sign-in was cleared. Check local file permissions and free space, then retry clearing it.';
    } else {
      message = status.connected
        ? 'This connection works for this session and will not be remembered. Could not confirm whether a saved sign-in remains. Unlock or enable secure storage, then disconnect and retry clearing it.'
        : 'Disconnected. A saved Jira sign-in may still be on this machine. Resolve any system prompt, then retry clearing it.';
    }
    if (!action) action = status.connected ? 'Disconnect and retry clearing saved sign-in' : 'Retry clearing saved sign-in';
  } else if (credential.savePending) {
    message = 'This connection works for this session. Secure storage has not yet confirmed remembering it.';
    action = 'Disconnect';
  } else if (credential.issue) {
    if (credential.issue === 'interrupted') message = status.connected
      ? 'The pending save was stopped by another sign-in attempt. This connection works for this session; reconnect to remember it.'
      : 'The saved Jira sign-in check was stopped by another sign-in attempt. Complete sign-in or restart Flowgauge to check it again.';
    else if (credential.issue === 'auth-failed') {
      message = status.method === 'oauth' ? LIVE_OAUTH_RENEWAL_REJECTED : 'Jira rejected the saved sign-in. Connect again: use Connect with Jira, or enter your email address and an updated API token.';
      if (status.method === 'oauth') action = 'Connect with Jira';
      else if (status.method === 'basic') action = 'Forget saved sign-in';
    }
    else if (credential.issue === 'forbidden') {
      message = status.method === 'basic'
        ? 'Jira refused this saved sign-in access to this site. Flowgauge will try it again at each start. Forgetting removes it from this machine only, not from your Atlassian account.'
        : 'Jira refused this saved sign-in access to this site. Check account access with your Jira admin; Flowgauge will try it again at each start. Forgetting removes it from this machine only: the permission you gave at Atlassian stays until you revoke Flowgauge on your Atlassian account’s connected apps page.';
      action = 'Forget saved sign-in';
    }
    else if (credential.issue === 'network') {
      if (status.connected && status.method === 'oauth') message = LIVE_OAUTH_RENEWAL_NETWORK;
      else {
        message = 'The saved Jira sign-in could not be checked with Jira. It is still saved: restore your connection, then press Try again.';
        if (!status.connected) action = 'Try again';
      }
    }
    else if (credential.issue === 'unavailable' && status.connected && status.method === 'oauth' && credential.remembered) message = LIVE_OAUTH_RENEWAL_UNAVAILABLE;
    else if (credential.issue === 'readback' && status.connected) message = 'This connection works for this session, but secure storage could not verify the saved Jira sign-in. It will not be remembered. Unlock or enable secure storage, then reconnect.';
    else if (credential.issue === 'too-large' && status.connected) message = 'This Jira sign-in is too large for this machine’s secure store, so it will not be remembered. This connection works for this session.';
    else if (credential.issue === 'not-issued' && status.connected) message = 'Atlassian did not issue what Flowgauge needs to remember this sign-in. This connection works for this session. To be remembered, disconnect and use Connect with Jira again.';
    else if ((credential.issue === 'unconfirmed' || credential.issue === 'filesystem') && status.connected) message = 'This connection works for this session, but Flowgauge could not confirm whether it was remembered. Check local file permissions and free space, then disconnect and reconnect.';
    else if (credential.issue === 'filesystem') message = 'Could not confirm whether the saved Jira sign-in was cleared. Check local file permissions and free space, then retry clearing it.';
    else message = status.connected
      ? 'Secure storage could not save this Jira sign-in. This connection works for this session. Unlock or enable secure storage, then reconnect.'
      : 'Secure storage could not restore your Jira sign-in. Unlock or enable it, then connect again.';
    if (credential.issue === 'filesystem' && !status.connected) action = 'Retry clearing saved sign-in';
    else if (status.connected) action = 'Disconnect';
  } else if (!status.connected && status.confirmedDisconnect && !credential.remembered) {
    message = 'Disconnected. No saved Jira sign-in remains for this app on this machine.';
  }
  return { message, action };
}

// The sentence a connected status shows as a card over the Jira board: a storage failure that
// leaves the session working and settled. Renewal and rejection issues have their own cards or none.
/** @param {LiveCredentialState|null} status */
function liveCredentialStorageWarning(status) {
  const credential = status && status.credentials;
  if (!credential || status.connected !== true || !credential.issue || credential.restorePending || credential.savePending) return '';
  if (!credential.cleanupPending && ['network', 'forbidden', 'auth-failed'].includes(credential.issue)) return '';
  const { message } = liveCredentialNotice(status);
  return message === LIVE_OAUTH_RENEWAL_UNAVAILABLE ? '' : message;
}

// One connect-panel notice, shared by Jira and GitHub: a banner (the warning treatment when `failed`) and,
// when there is an `action`, its button on its own line. `danger` styles an action that clears a saved sign-in.
/**
 * @param {HTMLElement} notice @param {{failed: boolean, message: string, action?: string, danger: boolean, onAction: () => void}} options
 * @returns {HTMLDivElement}
 */
function liveCredentialBanner(notice, { failed, message, action, danger, onAction }) {
  const banner = document.createElement('div');
  banner.className = failed ? 'page-banner live-credential-failed' : 'page-banner info';
  const iconHolder = document.createElement('div');
  iconHolder.className = 'pb-icon';
  setHtml(iconHolder, failed ? icon('warning') : icon('info'));
  const body = document.createElement('div');
  body.className = 'pb-body';
  const text = document.createElement('span');
  text.textContent = message;
  body.appendChild(text);
  banner.append(iconHolder, body);
  notice.appendChild(banner);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-ghost';
    if (danger) button.classList.add('btn-danger');
    button.textContent = action;
    button.addEventListener('click', onAction);
    body.appendChild(button);
  }
  return banner;
}

function liveRenderCredentialStatus() {
  const notice = document.getElementById('liveCredentialNotice');
  if (!notice) return;
  notice.replaceChildren();
  const status = state.liveCredentialStatus;
  const { message, action } = status && status.credentials ? liveCredentialNotice(status) : { message: '', action: '' };
  if (status && message) {
    liveCredentialBanner(notice, {
      failed: !!status.credentials.issue, message, action, danger: action !== 'Connect with Jira' && action !== 'Try again',
      onAction: () => {
        if (action === 'Try again') liveTryAgainSavedSignIn();
        else if (action === 'Connect with Jira') liveGoToConnectWithJira();
        else if (state.liveCredentialStatus?.connected) liveDisconnect();
        else liveDisconnectCredentialsOnly();
      },
    });
  }
  liveRenderSavedPullOffer('jira');
}

// Who a saved Jira copy belongs to: the signed-in account on its site, null while no account can be named.
// A status without an account id compares the site alone.
/** @param {LiveCredentialState|null} status @returns {{account: string, accountKey: string}|null} */
function liveJiraAccount(status) {
  if (!status || status.connected !== true || typeof status.site !== 'string') return null;
  const { id = '', name = '' } = status.account || {};
  return { account: name ? `${name} on ${status.site}` : status.site, accountKey: `${status.site}|${id}` };
}

/** @param {Partial<JiraSessionStatus>|null|undefined} status @param {boolean} fromDisconnect */
function liveApplyCredentialStatus(status, fromDisconnect) {
  if (!status || !status.credentials) return;
  const previous = state.liveCredentialStatus;
  const revokedOAuth = previous?.connected && previous.method === 'oauth'
    && status.connected !== true && status.credentials.issue === 'auth-failed';
  if (revokedOAuth) {
    const jiraOwnsLoad = state.liveLoading && !state.githubLoad.busy;
    if (jiraOwnsLoad) {
      liveRetireLoad();
      const invoke = tauriInvoke();
      try { if (invoke) Promise.resolve(invoke('jira_cancel')).catch(() => {}); } catch (e) {}
      liveHideProgress(LIVE_PROGRESS_TARGETS.connect);
    }
    liveResetConnection();
    if (state.liveActive) liveDockToRevokedState(); else liveHideDock();
    state.liveActive = false;
    renderLiveBoardControl();
  }
  const confirmedDisconnect = status.connected !== true && !status.credentials.cleanupPending && !status.credentials.issue
    && (fromDisconnect || previous?.credentials?.cleanupPending || previous?.confirmedDisconnect);
  state.liveCredentialStatus = { connected: status.connected === true, site: status.connected === true && typeof status.site === 'string' ? status.site : null, method: status.method || null, account: status.connected === true && status.account ? status.account : null, credentials: status.credentials, confirmedDisconnect: !!confirmedDisconnect };
  renderBoardSwitcher();
  renderBoardSync();
  const account = liveJiraAccount(state.liveCredentialStatus);
  if (account) {
    liveWithdrawSavedPullOfOtherAccount(['jira']);
    deleteBoardCopiesOfOtherAccount(['jira'], account.accountKey).catch(e => liveSavedPullSetStatus('jira',
      `Could not delete the copy another account saved on this device (${savedPullErrorName(e)}). It stays hidden while you are signed in; Disconnect deletes it.`));
  }
  const notice = document.getElementById('liveCredentialNotice');
  const focusInNotice = !!notice && notice.contains(document.activeElement);
  liveRenderCredentialStatus();
  liveRenderPreloadConnection();
  if (focusInNotice) (notice.querySelector('button') || document.getElementById('liveConnectOAuth'))?.focus();
  liveSyncBoardWarning();
}

function liveRenderPreloadConnection() {
  const signIn = document.getElementById('liveConnectSignIn');
  const row = document.getElementById('liveConnectedRow');
  const site = document.getElementById('liveConnectedSite');
  const saved = document.getElementById('liveCredentialSaved');
  const announcement = document.getElementById('liveCredentialSavedAnnouncement');
  const disconnect = document.getElementById('liveProjectDisconnect');
  if (!signIn || !row || !site || !saved || !announcement || !disconnect) return;
  const connectedSite = state.liveCredentialStatus?.site || liveConnect.site;
  const connected = !!connectedSite && state.liveCredentialStatus?.connected !== false;
  const credential = state.liveCredentialStatus?.credentials;
  const savedSignIn = connected && credential?.remembered
    && !credential.issue && !credential.restorePending && !credential.savePending && !credential.cleanupPending;
  const focusedSignIn = connected && signIn.contains(document.activeElement);
  signIn.hidden = connected;
  row.hidden = !connected;
  site.textContent = connected ? `Connected to ${connectedSite}` : '';
  saved.hidden = !savedSignIn;
  const announcementText = savedSignIn ? 'Sign-in saved securely.' : '';
  if (announcement.textContent !== announcementText) announcement.textContent = announcementText;
  if (!savedSignIn) /** @type {HTMLDetailsElement} */ (saved.querySelector('details')).open = false;
  if (focusedSignIn) disconnect.focus();
}

/**
 * @template T
 * @param {boolean} advance @param {boolean} [fromDisconnect]
 * @param {((status: Partial<JiraSessionStatus>|null|undefined) => T)|null} [onAccepted]
 */
function liveCredentialRequest(advance, fromDisconnect = false, onAccepted = null) {
  const generation = advance ? ++state.liveCredentialGeneration : state.liveCredentialGeneration;
  /** @type {LiveChannel<JiraSessionStatus>|null} */
  const onStatus = makeLiveProgressChannel();
  let initial = false;
  let buffered = /** @type {JiraSessionStatus|null} */ (null);
  let restorationAccepted = false;
  const current = () => generation === state.liveCredentialGeneration;
  const applyAccepted = (/** @type {Partial<JiraSessionStatus>|null|undefined} */ status) => {
    liveApplyCredentialStatus(status, fromDisconnect);
    if (onAccepted && !restorationAccepted && !status?.credentials?.restorePending) {
      restorationAccepted = true;
      return onAccepted(status);
    }
  };
  const reportAcceptedError = () => {
    if (onAccepted && current()) liveConnectSetStatus(JIRA_RESTORE_ERROR, true);
  };
  if (onStatus) onStatus.onmessage = (status) => {
    if (!current()) return;
    if (!initial) {
      if (onAccepted && status?.credentials?.restorePending) {
        if (!buffered) liveApplyCredentialStatus(status, fromDisconnect);
      } else buffered = status;
    }
    else {
      try { Promise.resolve(applyAccepted(status)).catch(reportAcceptedError); }
      catch (e) { reportAcceptedError(); }
    }
  };
  return {
    onStatus,
    current,
    /** @param {Partial<JiraSessionStatus>|null|undefined} status */
    accept(status) {
      if (!current()) return;
      initial = true;
      const accepted = buffered || status;
      buffered = null;
      return applyAccepted(accepted);
    },
  };
}

/** @satisfies {LiveSource<JiraLiveRequest, Partial<JiraPullResult>, JiraFetchProgress, JiraLocalRead, JiraRestoreRecord>} */
const JIRA_SOURCE = {
  signInGeneration: () => state.liveCredentialGeneration,
  restoreKey: /** @type {const} */ ('jira'),
  /** @param {JiraFetchProgress|null} tick */
  progress(tick) {
    if (tick && (tick.phase === 'changelog' || tick.phase === LIVE_PHASE_RERESOLVE)) {
      const total = Math.max(0, (tick && tick.total) || 0);
      const done = Math.min(Math.max(0, (tick && tick.done) || 0), total || Infinity);
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      return {
        pct,
        text: total > 0 ? `Loading issue history… ${done} of ${total}` : 'Loading issue history…',
        notice: tick.phase === LIVE_PHASE_RERESOLVE ? 'History check found a mismatch, so every issue is being re-fetched directly. This pull will take longer.' : undefined,
      };
    }
    const found = Math.max(0, (tick && tick.done) || 0);
    return { pct: null, text: found > 0 ? `Listing issues… (${found} found)` : 'Listing issues…' };
  },
  cancelRead() {
    const invoke = tauriInvoke();
    return invoke ? invoke('jira_cancel') : undefined;
  },
  copy: {
    reading: (/** @type {JiraLiveRequest} */ { project }) => `Fetching ${project}…`,
    cancelled: 'Pull cancelled.',
    discarded: 'Pull discarded: a different dataset was loaded.',
  },
  ejectCopy: LIVE_EJECT_COPY,
  /** @param {JiraLiveRequest} request @param {(tick: JiraFetchProgress) => void} onTick */
  async read(request, onTick) {
    const { project, boardId, boardShape, boardLabel } = request;
    // Remember what this pull was so the header chip's "Refresh board" can replay it without
    // the picker. Stashed at the TOP (before the fetch) so it captures the params regardless of
    // outcome; the chip — and thus Refresh — only appears once a pull renders, so it's never stale.
    // boardId drives the board-SCOPED fetch (null → the project-scoped fallback); carried so Refresh
    // and the reload-restore replay the same scope.
    liveConnect.lastPull = { project, boardId: boardId ?? null, boardShape: boardShape || null, boardLabel: boardLabel || null };
    // Stream per-issue progress over the Channel; jira_fetch sends counts only (no issue
    // data, no token). onProgress is null only under a Channel-less test stub.
    /** @type {LiveChannel<JiraFetchProgress>|null} */
    const onProgress = makeLiveProgressChannel();
    if (onProgress) onProgress.onmessage = onTick;
    return await /** @type {TauriInvoke} */ (tauriInvoke())('jira_fetch', { site: liveConnect.site, project, boardId: boardId ?? null, flagField: liveConnect.flagField, onProgress }) || /** @type {Partial<JiraPullResult>} */ ({});
  },
  // Cause tags for this dataset. Never throws (an unreadable store is reported on state,
  // not thrown).
  /** @param {JiraLiveRequest} request */
  async localRead(request) {
    const { project, boardId } = request;
    const causeTagsKey = liveDatasetKey(liveConnect.site, project, boardId);
    return { causeTagsKey, causeTags: await loadCauseTags(causeTagsKey) };
  },
  // Reshape issues → the commitDataset argument (which feeds the SHARED normalizeRows chokepoint
  // and attaches blocked-time). boardShape is the reshaped board config (live board path) or null
  // (project fallback → inference). Setting state.liveBoardConfig is what routes the seam:
  // non-null seeds the TRUE board; null infers.
  /** @param {Partial<JiraPullResult>} result @param {JiraLiveRequest} request @param {boolean} inPlace @param {JiraLocalRead} local */
  map(result, request, inPlace, local) {
    const { causeTagsKey, causeTags } = local;
    const { project, boardShape, boardLabel } = request;
    const issues = result.issues || [];
    if (!Array.isArray(issues) || !issues.every(issue => {
      if (!issue || typeof issue !== 'object' || Array.isArray(issue)) return false;
      const fields = issue.fields;
      if (fields != null && (typeof fields !== 'object' || Array.isArray(fields))) return false;
      const parent = fields?.parent;
      if (parent != null && (typeof parent !== 'object' || Array.isArray(parent)
        || (parent.key != null && typeof parent.key !== 'string'))) return false;
      return [issue.key, .../** @type {const} */ (['summary', 'issuetype', 'status', 'statusCategory', 'resolution', 'priority', 'assignee', 'reporter', 'project'])
        .map(key => fields?.[key])].every(value => value == null || typeof value === 'string');
    })) {
      return { refusal: 'Could not load Jira data: an issue or text field has an unsupported format. Try loading again.'
        + (state.rows.length ? ' Your current dataset is unchanged.' : '') };
    }
    if (issues.length === 0) {
      // Distinguish "genuinely empty" from "the LISTING succeeded but every per-issue changelog
      // fetch FAILED" (e.g. no permission to read issue history). In the latter the Rust returns
      // issues:[] with partial=true + the failed keys, so reporting "No issues found" would be a
      // lie — name the failure instead (the no-misleading-degrade contract).
      const failed = (result.partial && (result.errors || []).length) ? /** @type {string[]} */ (result.errors).length : 0;
      if (failed > 0) {
        const plural = `${failed} issue${failed === 1 ? '' : 's'} in ${project}`;
        const kinds = Array.isArray(result.errorKinds) ? result.errorKinds : [];
        // Only a connection failure on every issue is not a permission problem; any other kind keeps the permission wording.
        if (kinds.length > 0 && kinds.every(entry => liveUnreachableKind(entry?.kind))) {
          return { refusal: `Couldn’t reach Jira to read the history of any of the ${plural}. Check your connection, then try again.` };
        }
        return { refusal: `Couldn’t load any of the ${plural} — you may not have permission to read issue history.` };
      }
      return { refusal: `No issues found in ${project}.` };
    }
    const rows = /** @type {JiraLiveRow[]} */ ([]);
    issues.forEach(issue => { jiraIssueToCsvRow(issue).forEach(r => rows.push(r)); });
    // Blocked-time is attached AFTER normalize (row.flow now exists), joined by issue KEY
    // (buildTransitionRows reorders).
    const now = Date.now();
    const histByKey = /** @type {Record<string, readonly JiraChangelogHistory[]>} */ ({});
    const fieldsByKey = /** @type {Record<string, JiraLiveFields>} */ ({});   // the flat fields again, for the issuelinks the row builder does not carry
    issues.forEach(issue => {
      histByKey[issue.key] = (issue.changelog && issue.changelog.histories) || [];
      fieldsByKey[issue.key] = issue.fields || {};
    });
    const partial = !!(result.partial && (result.errors || []).length);
    const name = `live: ${boardLabel || project}`;
    return {
      dataset: {
        rawRows: rows,
        columns: JIRA_LIVE_COLUMNS.slice(),
        liveBoardConfig: boardShape || null,   // routes normalizeRows' board seed (non-null → TRUE board; null → inference)
        githubProject: null,   // a Jira board is not a GitHub Project — never leave that source context behind
        // Marks the showing dataset as live, so the persistent "Change board / Disconnect" chip
        // appears on the first paint. Set on BOTH the board and project-fallback live paths.
        liveActive: true,
        csvParseErrors: [],   // live data carries no Papa errors
        currentCsvText: null,   // live data is session-only — never persisted
        currentCsvName: boardLabel ? `${boardLabel} (live)` : `${project} (live)`,
        blockedFor: (/** @type {NormalizedIssue} */ r) => {
          // issueEnd clamps an open (still-flagged) interval at the item's TERMINAL date so a flag that
          // was never cleared can't run to `now`. Gate on terminal-ness (done OR abandoned/discarded),
          // NOT flow.resolved alone: an abandoned/discarded item has flow.resolved=false yet IS finished,
          // and would otherwise clamp at now and grow every day the stale board is viewed. getCompletionDate
          // gives the done/abandon date for terminal items; for a genuine WIP item we pass null so its open
          // block correctly runs to now — note getCompletionDate(r) is NOT null for WIP (a WIP row carries
          // a statusCategoryChanged), so the terminal gate is what keeps WIP clamping at now.
          const issueEnd = (isCompleted(r) || isAbandoned(r) || isDiscarded(r)) ? getCompletionDate(r) : null;
          // r.created anchors the create-already-flagged synthesis (a flag set at creation has no ON
          // changelog event — its first flag event is the clear, or none at all if never cleared, which
          // r.flagged recovers). liveConnect.flagField is the resolved Flagged id so the historical blocked-time
          // filter matches the same field as the current-flag bool.
          const blocked = jiraFlagsToBlockedIntervals(histByKey[r.key] || [], issueEnd, now, r.created, liveConnect.flagField, r.flagged);
          // Pull-time dependencies ride the blocked blob so every carrier of row.flow.blocked (the
          // dataset stash, snapshots) persists them with no extra plumbing.
          blocked.links = jiraLinksToDependencies((fieldsByKey[r.key] || {}).links);
          return blocked;
        },
        causeTags: { key: causeTagsKey, tags: causeTags.tags, readIssue: causeTags.readIssue },
      },
      name,
      statsSuffix: partial ? ` · partial (${/** @type {string[]} */ (result.errors).length} failed)` : '',
      unreadable: inPlace ? 'Couldn’t read the refreshed board — kept the current one.' : `Couldn’t read the ${project} board data.`,
      unusable: `No usable issues in ${project} after parsing.`,
      // A partial pull (some issues' changelogs failed → dropped) renders the SURVIVORS (documented
      // decision), but a faint status suffix under-discloses a materially incomplete dataset. Raise a
      // tray advisory (the established mechanism) too. beginNewDataset clears state.livePartial
      // for EVERY dataset; set it AFTER, before renderDashboard, so the inline banner renders this pass.
      committed() {
        state.livePartial = partial ? { failed: /** @type {string[]} */ (result.errors).length, kinds: Array.isArray(result.errorKinds) ? result.errorKinds : null } : null;
        if (partial) console.warn('Live pull partial — issues that failed to load:', result.errors);
        // The offline copy of this board: saved unless a connection failure cut the answer short (a pull
        // that lost its connection is not the board as Jira holds it) or no account can be named.
        const account = liveJiraAccount(state.liveCredentialStatus);
        if (account && !JIRA_SOURCE.savedPull.answerUnreachable(result)) {
          saveBoardCopy({ key: 'jira', identity: liveDatasetKey(liveConnect.site, request.project, request.boardId), ...account, name,
            partial: state.livePartial, restore: JIRA_SOURCE.restoreRecord(), repositories: [] });
        }
      },
    };
  },
  // The copy of the last pull kept on this device, shown when a pull cannot reach Jira.
  savedPull: {
    key: /** @type {const} */ ('jira'),
    /** @param {JiraLiveRequest} request */
    identity: request => liveDatasetKey(liveConnect.site, request.project, request.boardId),
    // The board a remembered restore record names, null when the record cannot name one.
    /** @param {Partial<JiraRestoreRecord>|null} record */
    restoredIdentity: record => typeof record?.site === 'string' && typeof record.lastPull?.project === 'string' && record.lastPull.project
      && (record.lastPull.boardId == null || Number.isSafeInteger(record.lastPull.boardId))
      ? liveDatasetKey(record.site, record.lastPull.project, record.lastPull.boardId) : null,
    // An answer some of whose issue histories met a connection failure is not the board as Jira holds it.
    /** @param {Partial<JiraPullResult>} answer */
    answerUnreachable: answer => answer.partial === true && Array.isArray(answer.errorKinds)
      && answer.errorKinds.some(entry => liveUnreachableKind(entry?.kind)),
    currentAccountKey: () => liveJiraAccount(state.liveCredentialStatus)?.accountKey ?? null,
  },
  // Persist the board + project lists too (NOT secrets — id/name/key, same class as the
  // boardShape we already store) so a reload or restart that re-pulls the board can restore the choosers
  // for a later "Change project / board" WITHOUT re-listing; without them liveConnect.boards/
  // liveConnect.projects are [] post-reload and Change wrongly falls back to the project-key entry.
  restoreRecord() {
    if (!(liveConnect.site && liveConnect.lastPull)) return null;
    // Only the fields the pickers read: Jira's own objects also carry links, avatars and, for a person-owned board, an account.
    const boards = liveConnect.boards.map(({ id, name, type, location }) => ({ id, name, type, location: location && { projectKey: location.projectKey, projectName: location.projectName } }));
    const projects = liveConnect.projects.map(project => ({ id: project.id, key: project.key, name: project.name }));
    return { site: liveConnect.site, flagField: liveConnect.flagField, lastPull: liveConnect.lastPull, boards, projects };
  },
  /** @param {Partial<JiraRestoreRecord>|null} record @param {() => boolean} isCurrent */
  async restoreRequest(record, isCurrent) {
    if (!(record && record.site === liveConnect.site && record.lastPull
      && typeof record.lastPull.project === 'string' && record.lastPull.project
      && (record.lastPull.boardId == null || Number.isSafeInteger(record.lastPull.boardId)))) return null;
    liveConnect.flagField = typeof record.flagField === 'string' && record.flagField ? record.flagField : LIVE_FLAG_FIELD_DEFAULT;
    // Restore the board + project lists so a later "Change project / board" re-opens the right
    // chooser (not the project-key fallback) even though this path re-pulls the board and
    // returns before re-listing either.
    const listed = (/** @type {unknown} */ list) => Array.isArray(list) ? list.filter(item => item && typeof item === 'object') : [];
    liveConnect.boards = listed(record.boards);
    liveConnect.projects = listed(record.projects);
    const { project, boardId, boardShape, boardLabel } = record.lastPull;
    const board = boardId == null ? null : /** @type {number} */ (boardId);
    // Re-read the board config on rehydrate too — same staleness risk as Refresh.
    // Falls back to the persisted shape (best-known-good) on failure, never to inference.
    const freshShape = await liveFetchBoardShape(/** @type {TauriInvoke} */ (tauriInvoke()), liveConnect.site, board, project, boardShape || null, isCurrent);
    return { project, boardId: board, boardShape: freshShape, boardLabel: typeof boardLabel === 'string' && boardLabel ? boardLabel : null };
  },
  backToChooser() {
    // Clear the refresh target and keep the connection available for choosing another board.
    state.liveActive = false;
    liveConnect.lastPull = null;
    // Multiple projects → back to the project picker (project-first). A single-project Basic
    // connect with boards → its board chooser (fewer clicks). A single-project inference/OAuth
    // connect (no boards) → the manual project-key entry, never a dead end.
    if (liveConnect.projects.length > 1) liveShowProjectChooser();
    else if (liveConnect.boards.length) liveShowBoardChooser();
    else liveShowProjectFallback('Enter a project key to pull a different project.', false);
  },
};

// [8] Live-partial advisory. PURE detector half (like the other advisory detectors): state.livePartial
// is set on a partial live pull (some issues' changelogs failed → dropped) and cleared for every
// other dataset in beginNewDataset. Drives the fully-declarative defineAdvisory entry (16z) —
// its label/banner copy lives there now; only the pure detector stays here.
function computeLivePartialAdvisory() {
  return (state.livePartial && state.livePartial.failed > 0) ? state.livePartial : null;
}

// The shared post-connect success path — Basic (liveConnectDoConnect) and OAuth
// (liveConnectDoOAuth) both converge HERE once their own auth step succeeds, so the
// connected-state renderer lives in ONE place: remember the connected site, resolve the
// Flagged field id by NAME, list the user's PROJECTS (the unit both methods share),
// and reveal the picker (auto-select a lone project; project-key fallback when none list).
/** @param {TauriInvoke} invoke @param {string} site @param {() => boolean} isCurrent */
async function liveAfterConnect(invoke, site, isCurrent) {
  if (!isCurrent()) return;
  liveConnect.site = site;
  liveRenderPreloadConnection();
  // Resolve the Flagged field id by NAME (best-effort, once per connected site); a failure or a
  // tenant without a Flagged field degrades to the common default rather than blocking connect.
  try {
    const fields = await invoke('jira_fields', { site });
    if (!isCurrent()) return;
    liveConnect.flagField = jiraResolveFlagFieldId(fields) || LIVE_FLAG_FIELD_DEFAULT;
  } catch (e) {
    if (!isCurrent()) return;
    // The shared allowance refuses every read after this one too, so connect stops here.
    if (/** @type {LiveFailure|null|undefined} */ (e)?.kind === 'shared-pool-exhausted') { liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, e); return; }
    liveConnect.flagField = LIVE_FLAG_FIELD_DEFAULT;
  }
  // Project-first (docs/SPEC-jira-data-capture.md §11): /project/search is the ONE core-platform
  // selector that works over BOTH Basic and OAuth 3LO (the agile board API is 3LO-broken),
  // so the project — not the board — is the shared unit both connect methods pick.
  liveConnectSetStatus('Loading your projects…');
  let projects = /** @type {JiraProject[]} */ ([]);
  let throttled = null;   // an ordinary rate limit: the project-key fallback is its retry route
  try {
    const res = await invoke('jira_projects', { site }) || /** @type {Partial<JiraListing<JiraProject>>} */ ({});
    if (!isCurrent()) return;
    projects = Array.isArray(res.values) ? res.values : [];
    liveConnect.projectsPartial = res.partial === true;
  } catch (e) {
    if (!isCurrent()) return;
    if (liveRateLimitRefusal(e)) { liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, e); return; }
    projects = []; liveConnect.projectsPartial = false;   // listing restricted → manual entry below
    if (/** @type {LiveFailure|null|undefined} */ (e)?.kind === 'throttled') throttled = e;
  }
  if (!isCurrent()) return;
  liveConnect.projects = projects;
  if (projects.length === 0) {
    liveShowProjectFallback(throttled ? null : 'We couldn’t list any projects for this account. Enter a project key to pull by project (the workflow will be inferred from issue history).', false);
    if (throttled) liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, throttled);
  } else if (projects.length === 1) {
    // Auto-select: the pull runs HERE, inside the connect handler's try, so a post-connect data
    // failure would otherwise surface via the connect-error mapper (JIRA_OAUTH_FAILURES's floor
    // wrongly tells a connected user to re-authenticate). Catch it as a pull error, same as the
    // button path (liveLoadSelectedProject).
    try {
      await liveSelectProject(projects[0], isCurrent);   // one project → no needless pick
    } catch (err) {
      if (isCurrent()) liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, err);
    }
  } else {
    liveShowProjectChooser();
  }
}

// The shared post-project-pick step: called by auto-select (from liveAfterConnect, already
// inside a load guard) AND by liveLoadSelectedProject (which wraps the guard) — so like
// liveAfterConnect's old un-guarded jira_boards call, it does NOT set the guard itself. This is
// where the two connect methods diverge and where the OAuth boards-off gate lives (the ONE
// method check — never scattered elsewhere).
/** @param {JiraProject} project @param {() => boolean} isCurrent */
async function liveSelectProject(project, isCurrent) {
  if (!isCurrent()) return;
  const invoke = tauriInvoke();
  if (!IS_DESKTOP || !invoke) return;
  const key = String((project && project.key) || '').toUpperCase();
  if (!key) { liveConnectSetStatus('That project has no key — pick another, or enter a project key.', true); liveShowProjectFallback(null, true); return; }
  // OAuth: the agile board API is unusable over 3LO → skip boards, load by project
  // (inferred workflow). This single gate is what re-enables OAuth boards if Atlassian ever fixes it.
  if (liveConnect.method === 'oauth') {
    await liveIngestAndRender(JIRA_SOURCE, { project: key, boardId: null, boardShape: null, boardLabel: null }, LIVE_PROGRESS_TARGETS.connect, isCurrent, /* fresh */ true);
    return;
  }
  // Basic: list this project's boards; a board where they exist, else infer by project (never a dead end).
  liveConnectSetStatus(`Loading boards for ${key}…`);
  let boards = /** @type {JiraBoard[]} */ ([]);
  try {
    const res = await invoke('jira_boards', { site: liveConnect.site, project: key }) || /** @type {Partial<JiraListing<JiraBoard>>} */ ({});
    if (!isCurrent()) return;
    boards = Array.isArray(res.values) ? res.values : [];
    liveConnect.boardsPartial = res.partial === true;
  } catch (e) {
    if (!isCurrent()) return;
    if (liveRateLimitRefusal(e)) { liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, e); return; }
    if (/** @type {LiveFailure|null|undefined} */ (e)?.kind === 'throttled') { liveShowProjectFallback(null, false); liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, e); return; }
    boards = []; liveConnect.boardsPartial = false;
  }
  if (!isCurrent()) return;
  liveConnect.boards = boards;
  if (boards.length === 0) {
    await liveIngestAndRender(JIRA_SOURCE, { project: key, boardId: null, boardShape: null, boardLabel: null }, LIVE_PROGRESS_TARGETS.connect, isCurrent, /* fresh */ true);   // no boards under this project → infer
  } else {
    liveShowBoardChooser();
  }
}

// Step 1: validate creds, then list the user's boards (step 2). On a board-list
// failure/empty, reveal the project-key fallback so connect is never a dead end.
// Clear any prior board-chooser state before a (re)connect, so a failed re-connect to a
// DIFFERENT tenant can't leave the old tenant's boards clickable against the new site (which
// would query the wrong tenant with mismatched ids). Runs pre-connect, so it can't fold into
// liveAfterConnect; both connect handlers call it.
function liveResetChooserState() {
  liveConnect.boards = [];
  liveConnect.projects = [];
  liveConnect.sites = [];
  const prevChooser = document.getElementById('liveBoardChooser');
  const prevFallback = document.getElementById('liveProjectFallback');
  const prevProjectChooser = document.getElementById('liveProjectChooser');
  const prevSiteChooser = document.getElementById('liveSiteChooser');
  if (prevChooser) prevChooser.hidden = true;
  if (prevFallback) prevFallback.hidden = true;
  if (prevProjectChooser) prevProjectChooser.hidden = true;
  if (prevSiteChooser) prevSiteChooser.hidden = true;
}

async function liveConnectDoConnect() {
  const invoke = tauriInvoke();
  if (!IS_DESKTOP || !invoke) return;
  await withLiveLoadGuard(async () => {   // don't race an in-flight load/rehydrate over shared state
    const val = (/** @type {string} */ id) => (/** @type {HTMLInputElement|null} */ (document.getElementById(id))?.value || '').trim();
    const site = val('liveConnectSite').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const email = val('liveConnectEmail');
    const tokenInput = /** @type {HTMLInputElement|null} */ (document.getElementById('liveConnectToken'));
    let token = (tokenInput?.value || '').trim();
    const submitBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveConnectSubmit'));
    if (!site || !email || !token) {
      liveConnectSetStatus('Enter your Jira site, email, and API token.', true);
      return;
    }
    const credentialRequest = liveCredentialRequest(true);
    const isCurrent = liveCurrentLoad(JIRA_SOURCE);
    liveResetChooserState();
    liveConnect.method = 'basic';
    if (submitBtn) submitBtn.disabled = true;
    try {
      liveConnectSetStatus('Connecting…');
      const info = await invoke('jira_connect', { site, email, token, onStatus: credentialRequest.onStatus }) || /** @type {Partial<JiraConnectInfo>} */ ({});
      token = '';
      if (tokenInput) tokenInput.value = '';
      if (!isCurrent()) return;
      credentialRequest.accept({ connected: true, site, method: 'basic', credentials: info.credentials });
      await liveAfterConnect(invoke, site, isCurrent);
    } catch (err) {
      if (!isCurrent()) return;
      if (credentialRequest.current()) {
        try { credentialRequest.accept(await invoke('jira_session_status', { onStatus: credentialRequest.onStatus })); } catch (e) {}
      }
      if (isCurrent()) liveConnectSetStatus(liveFailureText(JIRA_CONNECT_FAILURES, err), true);
    } finally {
      token = '';
      if (tokenInput) tokenInput.value = '';   // token never lingers after its native invocation
      if (isCurrent() && submitBtn) submitBtn.disabled = false;
    }
  });
}

// Step 1 (OAuth): open the system browser for Atlassian 3LO (jira_oauth_begin), then converge
// on the SAME post-connect path as Basic. jira_oauth_begin returns a `kind`-tagged result:
// {kind:'connected', displayName} for a lone accessible site (unchanged single-site behaviour),
// or {kind:'chooseSite', sites} when the grant spans more than one site — that branch hands off
// to the site picker (liveShowSiteChooser) and returns WITHOUT connecting yet. Either way, OAuth
// has no site form field, so the pinned host is read back from jira_session_status the way
// rehydrateLiveSession does — every authed board/field command needs that exact site.
async function liveConnectDoOAuth() {
  const invoke = tauriInvoke();
  if (!IS_DESKTOP || !invoke) return;
  await withLiveLoadGuard(async () => {   // don't race an in-flight load/rehydrate over shared state
    const credentialRequest = liveCredentialRequest(true);
    const isCurrent = liveCurrentLoad(JIRA_SOURCE);
    liveResetChooserState();
    liveConnect.method = 'oauth';
    const oauthBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveConnectOAuth'));
    const submitBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveConnectSubmit'));   // the guard would make it silently inert
    const cancelBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveConnectOAuthCancel'));
    if (oauthBtn) oauthBtn.disabled = true;
    if (submitBtn) submitBtn.disabled = true;
    if (cancelBtn) cancelBtn.hidden = false;
    let cancelled = false;
    try {
      liveConnectSetStatus('Waiting for you to finish signing in in your browser…');
      const res = await invoke('jira_oauth_begin', { onStatus: credentialRequest.onStatus }) || /** @type {Partial<Extract<JiraOAuthBegin, {kind: 'connected'}>>} */ ({});
      if (!isCurrent()) return;
      if (cancelBtn) cancelBtn.hidden = true;   // the sign-in is no longer pending, so there is nothing to cancel
      if (res.kind === 'chooseSite') {
        const status = await invoke('jira_session_status', { onStatus: credentialRequest.onStatus });
        if (!isCurrent()) return;
        credentialRequest.accept(status);
        liveConnect.sites = res.sites || [];
        liveShowSiteChooser();
        return;   // release the guard and await the user's pick — don't proceed to connect yet
      }
      // OAuth pins the site Rust-side, so read it back (as rehydrateLiveSession does) before the
      // board loads — an authed command against a blank site would fail.
      let site = '';
      try {
        const st = await invoke('jira_session_status', { onStatus: credentialRequest.onStatus });
        if (!isCurrent()) return;
        credentialRequest.accept(st);
        site = (st && st.site) || '';
      } catch (e) {}
      if (!site) {
        liveConnectSetStatus('Signed in, but couldn’t read your Jira site — try connecting again.', true);
        return;
      }
      liveConnectSetStatus('Connected' + (res.displayName ? ' as ' + res.displayName : '') + '. Loading your projects…');
      await liveAfterConnect(invoke, site, isCurrent);
    } catch (err) {
      if (!isCurrent()) return;
      if (credentialRequest.current()) {
        try { credentialRequest.accept(await invoke('jira_session_status', { onStatus: credentialRequest.onStatus })); } catch (e) {}
      }
      if (!isCurrent()) return;
      cancelled = /** @type {LiveFailure|null|undefined} */ (err)?.kind === 'cancelled';
      liveConnectSetStatus(liveFailureText(JIRA_OAUTH_FAILURES, err), !cancelled);
    } finally {
      if (isCurrent()) {
        if (oauthBtn) oauthBtn.disabled = false;
        if (submitBtn) submitBtn.disabled = false;
        if (cancelBtn) { cancelBtn.hidden = true; cancelBtn.disabled = false; }
        if (cancelled && oauthBtn) oauthBtn.focus();   // the pressed Cancel is now hidden: land the user back on Connect with Jira
      }
    }
  });
}

// Cancel a pending Jira sign-in: ask Rust to stop waiting for the browser. The pending
// jira_oauth_begin then rejects with `{kind: 'cancelled'}`, and liveConnectDoOAuth's catch/finally restores
// the connect form and releases the load guard, so the begin promise stays the source of truth
// and a failed cancel call is swallowed (the sign-in simply carries on pending).
async function liveCancelOAuth() {
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveConnectOAuthCancel'));
  if (btn) btn.disabled = true;   // a second press is inert
  const invoke = tauriInvoke();
  try { if (invoke) await invoke('jira_oauth_cancel'); } catch (e) {}
}

// Site picker (OAuth only, mirror of the project chooser below): shown when jira_oauth_begin's
// 'chooseSite' branch fires (the grant spans more than one accessible Jira site). Each option's
// value is the ARRAY INDEX — sites carry no cloudid on the wire, so the index IS the site's
// identity for jira_oauth_select_site.
function liveShowSiteChooser() {
  const chooser = document.getElementById('liveSiteChooser');
  if (!chooser) return;
  chooser.hidden = false;
  liveRenderSiteOptions();
  liveConnectSetStatus(`${liveConnect.sites.length} site${liveConnect.sites.length === 1 ? '' : 's'} found — choose one to sign in to.`);
  const sel = document.getElementById('liveSiteSelect');
  if (sel) sel.focus();
}

// Rebuild the site <select> from liveConnect.sites. html`` escapes BOTH name and host (tenant-supplied
// strings — XSS perimeter); the option's value is the plain array index, never tenant data.
function liveRenderSiteOptions() {
  const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('liveSiteSelect'));
  if (!sel) return;
  setHtml(sel, html`${liveConnect.sites.map((s, i) => {
    const label = `${(s && s.name) || ''} — ${(s && s.host) || ''}`;
    return html`<option value="${i}">${label}</option>`;
  })}`);
  if (liveConnect.sites.length && sel.selectedIndex < 0) sel.selectedIndex = 0;
}

// Load the picked site (mirror of liveLoadSelectedProject): pin it server-side by index, then
// converge on the SAME post-connect path as the single-site OAuth flow (read back the pinned
// host from jira_session_status, then liveAfterConnect).
async function liveLoadSelectedSite() {
  const invoke = tauriInvoke();
  if (!IS_DESKTOP || !invoke) return;
  await withLiveLoadGuard(async () => {   // guard re-entrant dblclick/clicks
    const credentialRequest = liveCredentialRequest(true);
    const isCurrent = liveCurrentLoad(JIRA_SOURCE);
    const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('liveSiteSelect'));
    const loadBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveSiteChooserLoad'));
    const index = sel ? Number(sel.value) : NaN;
    if (!Number.isInteger(index) || index < 0) {
      liveConnectSetStatus('Choose a site to sign in to.', true);
      return;
    }
    if (loadBtn) loadBtn.disabled = true;
    try {
      const info = await invoke('jira_oauth_select_site', { index, onStatus: credentialRequest.onStatus }) || /** @type {Partial<JiraConnectInfo>} */ ({});
      if (!isCurrent()) return;
      /** @type {Partial<JiraSessionStatus>} */
      let snapshot ={ connected: true, method: 'oauth', credentials: info.credentials };
      let site = '';
      try {
        const status = await invoke('jira_session_status', { onStatus: credentialRequest.onStatus });
        snapshot = status;
        site = (status && status.site) || '';
      } catch (e) {
        if (!isCurrent() || !credentialRequest.current()) return;
        credentialRequest.accept(snapshot);
        liveConnectSetStatus('Signed in, but couldn’t read your Jira site — try again.', true);
        return;
      }
      if (!isCurrent() || !credentialRequest.current()) return;
      credentialRequest.accept(snapshot);
      if (!site) {
        liveConnectSetStatus('Signed in, but couldn’t read your Jira site — try again.', true);
        return;
      }
      // The site is pinned now — tear its picker down before the project/board step so only one
      // chooser is ever visible (liveAfterConnect's project/board choosers don't know about it).
      const siteChooser = document.getElementById('liveSiteChooser');
      if (siteChooser) siteChooser.hidden = true;
      liveConnectSetStatus('Connected' + (info.displayName ? ' as ' + info.displayName : '') + '. Loading your projects…');
      await liveAfterConnect(invoke, site, isCurrent);
    } catch (err) {
      if (!isCurrent()) return;
      if (credentialRequest.current()) {
        try { credentialRequest.accept(await invoke('jira_session_status', { onStatus: credentialRequest.onStatus })); } catch (e) {}
      }
      if (isCurrent()) liveConnectSetStatus(liveFailureText(JIRA_OAUTH_FAILURES, err), true);
    } finally {
      if (isCurrent() && loadBtn) loadBtn.disabled = false;
    }
  });
}

// Project picker (mirror of the board chooser below): reveal #liveProjectChooser, render its
// options, and announce the count (+ partial-list note). Shown when >1 project lists; a lone
// project auto-selects and a zero-project account gets the project-key fallback instead.
function liveShowProjectChooser() {
  const chooser = document.getElementById('liveProjectChooser');
  const fallback = document.getElementById('liveProjectFallback');
  const boardChooser = document.getElementById('liveBoardChooser');
  if (fallback) fallback.hidden = true;
  if (boardChooser) boardChooser.hidden = true;
  if (!chooser) return;
  chooser.hidden = false;
  liveRenderProjectOptions('');
  const countMsg = `${liveConnect.projects.length} project${liveConnect.projects.length === 1 ? '' : 's'} found — choose one to load.`;
  liveConnectSetStatus(liveConnect.projectsPartial ? `${countMsg} This is a partial list — type to filter to the project you want.` : countMsg);
  const filter = /** @type {HTMLInputElement|null} */ (document.getElementById('liveProjectFilter'));
  if (filter) { filter.value = ''; filter.focus(); }
}

// Rebuild the project <select> from liveConnect.projects, filtered (client-side) by a substring over
// key / name. Pre-selects the project of the remembered board on this site when it matches, else the first
// match, so "Load project" always has a target. html`` escapes
// BOTH the value (the key) and the label — project keys/names are tenant data (XSS perimeter).
/** @param {string} filterText */
function liveRenderProjectOptions(filterText) {
  const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('liveProjectSelect'));
  if (!sel) return;
  const q = (filterText || '').trim().toLowerCase();
  const matches = liveConnect.projects.filter(p => {
    if (!q) return true;
    return [p.key, p.name].some(s => String(s || '').toLowerCase().includes(q));
  });
  setHtml(sel, html`${matches.map(p => {
    const key = String(p.key || '');
    const label = p.name ? `${key} — ${p.name}` : key;
    return html`<option value="${key}">${label}</option>`;
  })}`);
  const record = liveReadRestore(JIRA_SOURCE.restoreKey);
  const project = record?.site === liveConnect.site ? record.lastPull?.project : null;
  const remembered = typeof project === 'string' ? matches.findIndex(p => p.key === project) : -1;
  if (remembered >= 0) sel.selectedIndex = remembered;
  else if (matches.length && sel.selectedIndex < 0) sel.selectedIndex = 0;
}

// Load the picked project (mirror of liveLoadSelectedBoard): resolve the selection, then hand
// off to the shared liveSelectProject (which lists boards for Basic or pulls directly for OAuth).
async function liveLoadSelectedProject() {
  const invoke = tauriInvoke();
  if (!IS_DESKTOP || !invoke) return;
  await withLiveLoadGuard(async () => {   // guard re-entrant dblclick/clicks
    const isCurrent = liveCurrentLoad(JIRA_SOURCE);
    const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('liveProjectSelect'));
    const loadBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveProjectChooserLoad'));
    const project = liveConnect.projects.find(p => String(p.key) === String(sel && sel.value));
    if (!project) {
      // Distinguish "nothing selected" from "filter hid everything" (mirror liveLoadSelectedBoard).
      const noMatches = sel && sel.options.length === 0;
      liveConnectSetStatus(noMatches ? 'No projects match your filter — clear it to choose a project.' : 'Choose a project to load.', true);
      return;
    }
    if (loadBtn) loadBtn.disabled = true;
    try {
      await liveSelectProject(project, isCurrent);   // may reach liveIngestAndRender (OAuth / no-boards) — catch its rethrow
    } catch (err) {
      if (isCurrent()) liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, err);
    } finally {
      if (isCurrent() && loadBtn) loadBtn.disabled = false;
    }
  });
}

function liveShowBoardChooser() {
  const chooser = document.getElementById('liveBoardChooser');
  const fallback = document.getElementById('liveProjectFallback');
  const projectChooser = document.getElementById('liveProjectChooser');
  if (fallback) fallback.hidden = true;
  if (projectChooser) projectChooser.hidden = true;   // moving past the project pick → the picker steps aside
  if (!chooser) return;
  chooser.hidden = false;
  liveRenderBoardOptions('');
  const countMsg = `${liveConnect.boards.length} board${liveConnect.boards.length === 1 ? '' : 's'} found — choose one to load.`;
  liveConnectSetStatus(liveConnect.boardsPartial ? `${countMsg} This is a partial list — type to filter to the board you want.` : countMsg);
  const filter = /** @type {HTMLInputElement|null} */ (document.getElementById('liveBoardFilter'));
  if (filter) { filter.value = ''; filter.focus(); }
}

// Rebuild the board <select> from liveConnect.boards, filtered (client-side) by a substring
// over name / project / type. Pre-selects the first match so "Load board" always has
// a target (one-board boards auto-select).
/** @param {string} filterText */
function liveRenderBoardOptions(filterText) {
  const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('liveBoardSelect'));
  if (!sel) return;
  const q = (filterText || '').trim().toLowerCase();
  const matches = liveConnect.boards.filter(b => {
    if (!q) return true;
    const loc = b.location || {};
    return [b.name, loc.projectKey, loc.projectName, b.type].some(s => String(s || '').toLowerCase().includes(q));
  });
  setHtml(sel, html`${matches.map(b => {
    const loc = b.location || {};
    const proj = loc.projectKey || loc.projectName || '';
    const label = `${b.name || 'Board'}${proj ? ` — ${proj}` : ''}${b.type ? ` (${b.type})` : ''}`;
    return html`<option value="${String(b.id)}">${label}</option>`;
  })}`);
  const record = liveReadRestore(JIRA_SOURCE.restoreKey);
  const boardId = record?.site === liveConnect.site ? record.lastPull?.boardId : null;
  const remembered = Number.isSafeInteger(boardId) ? matches.findIndex(b => b.id === boardId) : -1;
  if (remembered >= 0) sel.selectedIndex = remembered;
  else if (matches.length && sel.selectedIndex < 0) sel.selectedIndex = 0;
}

// Step 3 (board path): read the chosen board, derive its project, fetch its config
// (TRUE workflow) + issues, seed + render. A board not tied to a single project, or a
// board-config fetch that fails, degrades to the project fallback / inference rather
// than breaking the pull.
async function liveLoadSelectedBoard() {
  const invoke = tauriInvoke();
  if (!IS_DESKTOP || !invoke) return;
  await withLiveLoadGuard(async () => {   // guard re-entrant dblclick/clicks
    const isCurrent = liveCurrentLoad(JIRA_SOURCE);
    const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('liveBoardSelect'));
    const loadBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveBoardLoad'));
    const board = liveConnect.boards.find(b => String(b.id) === String(sel && sel.value));
    if (!board) {
      // Distinguish "nothing selected" from "filter hid everything" so the user knows
      // to clear the filter rather than hunt for a selection that can't exist.
      const noMatches = sel && sel.options.length === 0;
      liveConnectSetStatus(noMatches ? 'No boards match your filter — clear it to choose a board.' : 'Choose a board to load.', true);
      return;
    }
    const project = String((board.location && board.location.projectKey) || '').toUpperCase();
    if (!project) {
      liveConnectSetStatus(`“${board.name}” isn’t tied to a single project. Enter its project key to pull it.`, true);
      liveShowProjectFallback(null, true);   // keep the chooser visible alongside the fallback
      return;
    }
    if (loadBtn) loadBtn.disabled = true;
    try {
      liveConnectSetStatus(`Reading board “${board.name}”…`);
      // A first load has no prior shape to fall back to — an unreadable/unusable config
      // degrades to null (inference, changelog-ordered) rather than a wall of empty phantom stages.
      const boardShape = await liveFetchBoardShape(invoke, liveConnect.site, board.id, project, null, isCurrent);
      if (!isCurrent()) return;
      // Loading a DIFFERENT board is a fresh dataset — its commit drops a From/To anchored to the prior board (refresh/rehydrate keep it).
      await liveIngestAndRender(JIRA_SOURCE, { project, boardId: board.id, boardShape, boardLabel: board.name }, LIVE_PROGRESS_TARGETS.connect, isCurrent, /* fresh */ true);
    } catch (err) {
      if (isCurrent()) liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, err);
    } finally {
      if (isCurrent() && loadBtn) loadBtn.disabled = false;
    }
  });
}

// Project-key fallback (no board config → inference path). Shown when boards can't be
// listed, or for a board not tied to one project.
/** @param {string|null} msg @param {boolean} keepChooser */
function liveShowProjectFallback(msg, keepChooser) {
  const chooser = document.getElementById('liveBoardChooser');
  const fallback = document.getElementById('liveProjectFallback');
  if (chooser && !keepChooser) chooser.hidden = true;
  if (!fallback) return;
  fallback.hidden = false;
  if (msg) liveConnectSetStatus(msg, false);
  const inp = document.getElementById('liveConnectProject');
  if (inp) inp.focus();
}

async function liveLoadProjectFallback() {
  const invoke = tauriInvoke();
  if (!IS_DESKTOP || !invoke) return;
  await withLiveLoadGuard(async () => {   // guard re-entrant clicks
    const isCurrent = liveCurrentLoad(JIRA_SOURCE);
    const project = (/** @type {HTMLInputElement|null} */ (document.getElementById('liveConnectProject'))?.value || '').trim().toUpperCase();
    const loadBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('liveProjectLoad'));
    if (!project) { liveConnectSetStatus('Enter a project key.', true); return; }
    if (loadBtn) loadBtn.disabled = true;
    try {
      // A project-fallback load is a fresh dataset — its commit drops a From/To anchored to the prior board (refresh/rehydrate keep it).
      await liveIngestAndRender(JIRA_SOURCE, { project, boardId: null, boardShape: null, boardLabel: null }, LIVE_PROGRESS_TARGETS.connect, isCurrent, /* fresh */ true);   // no board id → project-scoped fallback (inferred workflow)
    } catch (err) {
      if (isCurrent()) liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.connect, err);
    } finally {
      if (isCurrent() && loadBtn) loadBtn.disabled = false;
    }
  });
}

// The storefront's one "Connect a source" card: a rail of source tabs beside a pane holding the
// Jira and GitHub panels, only the picked one shown. Every panel is built once and stays in the
// DOM, so a flow running in the unpicked one (a Jira OAuth wait, a GitHub device code) keeps
// running. The pick is kept in sessionStorage, so it lasts the app session
// including a webview reload; it holds only which source tab is picked, no token or account detail.
const CONNECT_SOURCES = [
  { panelId: 'liveConnectPanel', tabId: 'connectSourceTabJira', name: 'Jira', mark: () => icon('jira-mark'), caption: 'Jira Cloud board, sign in or API token' },
  { panelId: 'githubConnectPanel', tabId: 'connectSourceTabGithub', name: 'GitHub', mark: () => icon('github-mark'), caption: 'GitHub Projects and repositories, sign in with a device code' },
];
const CONNECT_SOURCE_KEY = 'flowgauge.connectSource';
try {
  const stored = sessionStorage.getItem(CONNECT_SOURCE_KEY);
  if (CONNECT_SOURCES.some(source => source.panelId === stored)) liveConnect.sourcePick = /** @type {string} */ (stored);
} catch (e) {}

/** @param {string} panelId */
function pickConnectSource(panelId) {
  liveConnect.sourcePick = panelId;
  try { sessionStorage.setItem(CONNECT_SOURCE_KEY, panelId); } catch (e) {}
  for (const source of CONNECT_SOURCES) {
    const picked = source.panelId === panelId;
    const tab = /** @type {HTMLElement} */ (document.getElementById(source.tabId));
    tab.setAttribute('aria-selected', String(picked));
    tab.tabIndex = picked ? 0 : -1;
    /** @type {HTMLElement} */ (document.getElementById(source.panelId)).hidden = !picked;
  }
}

// Created with the first panel, inside #liveConnectStack, the positioned row that floats the card
// over the ghosted chart (04a-connect.css). The tabs follow the WAI-ARIA tabs pattern for a vertical
// tablist with automatic activation: Up/Down arrows wrap, Home/End jump to the ends.
/** @param {HTMLElement} host */
function connectSourcePane(host) {
  const existing = document.getElementById('connectSourceCard');
  if (existing) return existing.querySelector('.connect-source-pane');
  const card = document.createElement('section');
  card.id = 'connectSourceCard';
  card.className = 'connect-source';
  card.setAttribute('aria-labelledby', 'connectSourceTitle');
  setHtml(card, html`
    <div class="connect-source-rail"><div class="connect-source-rail-content">
      <div id="connectSourceTitle" class="connect-source-title">Connect a source</div>
      <div class="connect-source-tabs" role="tablist" aria-label="Source" aria-orientation="vertical">${CONNECT_SOURCES.map(source => {
        const picked = source.panelId === liveConnect.sourcePick;
        return html`
        <button type="button" role="tab" id="${source.tabId}" class="connect-source-tab" aria-controls="${source.panelId}" aria-selected="${picked}" tabindex="${picked ? 0 : -1}" aria-label="${source.name}" aria-describedby="${source.tabId}Caption">
          <span class="connect-source-name">${source.mark()}${source.name}</span>
          <span id="${source.tabId}Caption" class="connect-source-caption">${source.caption}</span>
        </button>`;
      })}
      </div>
    </div></div>
    <div class="connect-source-pane"></div>`);
  const tablist = /** @type {HTMLElement} */ (card.querySelector('[role="tablist"]'));
  tablist.addEventListener('click', e => {
    const tab = /** @type {Element} */ (e.target).closest('[role="tab"]');
    if (tab) pickConnectSource(/** @type {string} */ (tab.getAttribute('aria-controls')));
  });
  tablist.addEventListener('keydown', e => {
    const tabs = /** @type {HTMLElement[]} */ ([...tablist.querySelectorAll('[role="tab"]')]);
    const at = tabs.indexOf(/** @type {HTMLElement} */ (/** @type {Element} */ (e.target).closest('[role="tab"]')));
    const to = /** @type {Record<string, number|undefined>} */ ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: tabs.length - 1 })[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const tab = tabs[(to + tabs.length) % tabs.length];
    tab.focus();
    pickConnectSource(/** @type {string} */ (tab.getAttribute('aria-controls')));
  });
  const stack = document.createElement('div');
  stack.id = 'liveConnectStack';
  stack.appendChild(card);
  host.appendChild(stack);
  return card.querySelector('.connect-source-pane');
}

/** @param {HTMLElement} host @param {HTMLElement} panel */
function mountConnectSourcePanel(host, panel) {
  const source = /** @type {typeof CONNECT_SOURCES[number]} */ (CONNECT_SOURCES.find(s => s.panelId === panel.id));
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', source.tabId);
  panel.hidden = panel.id !== liveConnect.sourcePick;
  /** @type {Element} */ (connectSourcePane(host)).appendChild(panel);
}

// One filled action per pane state, kept by the observer: whichever transition shows or hides a
// part of a root, the first shown id in `order()` is the .btn-primary and every other is a ghost.
// Each root is observed itself, so controls moved out of the panel are watched wherever they live;
// only a [hidden] inside a root counts, never a root's own or one above it.
// The observer watches [hidden] alone, so the class changes it makes cannot retrigger it.
/** @param {HTMLElement[]} roots @param {() => string[]} order */
function watchConnectSourceNextStep(roots, order) {
  const paint = () => {
    let filled = false;
    for (const id of order()) {
      const button = /** @type {HTMLElement} */ (document.getElementById(id));
      const hider = button.closest('[hidden]');
      /** @type {boolean} */
      const shown = !filled && !roots.some((/** @type {HTMLElement} */ root) => root !== hider && root.contains(hider));
      filled ||= shown;
      button.classList.toggle('btn-primary', shown);
      button.classList.toggle('btn-ghost', !shown);
    }
  };
  const observer = new MutationObserver(paint);
  for (const root of roots) observer.observe(root, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
  paint();
  return paint;
}

function renderLiveConnectPanel() {
  if (!IS_DESKTOP) return;                                   // web build: never inject the surface
  const host = document.getElementById('emptyState');
  if (!host || document.getElementById('liveConnectPanel')) return;
  const panel = document.createElement('div');
  panel.id = 'liveConnectPanel';
  panel.setAttribute('data-live-connect', '');
  panel.className = 'live-connect';
  setHtml(panel, html`
    <h3 class="connect-source-heading">${icon('jira-mark')}Connect to Jira</h3>
    <div id="liveCredentialNotice" class="live-credential-notice" role="status" aria-live="polite"></div>
    <div id="liveConnectSignIn">
      <p class="live-connect-sub">Read-only. Flowgauge stays signed in after you close the app. <button type="button" id="liveConnectPrivacyBtn" class="linklike">How this works</button></p>
      <button type="button" id="liveConnectOAuth" class="btn btn-primary live-connect-oauth">Connect with Jira</button>
      <p class="live-connect-sub">Or enter your Jira details manually.</p>
      <form id="liveConnectForm" class="live-connect-form" autocomplete="off">
        <input id="liveConnectSite" type="text" inputmode="url" placeholder="your-team.atlassian.net" aria-label="Jira site" autocomplete="off">
        <input id="liveConnectEmail" type="email" placeholder="you@company.com" aria-label="Jira account email" autocomplete="off">
        <input id="liveConnectToken" type="password" placeholder="API token" aria-label="Jira API token" autocomplete="off">
        <button type="submit" id="liveConnectSubmit" class="btn btn-ghost">Connect</button>
      </form>
    </div>
    <div id="liveConnectedRow" class="live-connected-row" hidden>
      <div class="live-connected-identity">
        <span id="liveConnectedSite" class="live-connected-site"></span>
        <div id="liveCredentialSaved" class="live-credential-saved" hidden>
          <span>Sign-in saved securely.</span>
          <details>
            <summary>Linux restart details</summary>
            <p>On Linux, keeping it after logout or restart requires a persistent keyring.</p>
          </details>
        </div>
      </div>
      <button type="button" id="liveProjectDisconnect" class="btn btn-ghost btn-danger">Disconnect Jira</button>
    </div>
    <div id="liveCredentialSavedAnnouncement" class="live-credential-saved-announcement" role="status" aria-live="polite"></div>
    <div id="liveSiteChooser" class="live-project-chooser" hidden>
      <label for="liveSiteSelect" class="live-board-label">Choose a Jira site</label>
      <select id="liveSiteSelect" size="6" aria-label="Jira sites"></select>
      <button type="button" id="liveSiteChooserLoad" class="btn btn-primary">Connect to this site</button>
    </div>
    <div id="liveProjectChooser" class="live-project-chooser" hidden>
      <label for="liveProjectFilter" class="live-board-label">Choose a project</label>
      <input id="liveProjectFilter" type="text" placeholder="Filter projects…" aria-label="Filter projects" autocomplete="off">
      <select id="liveProjectSelect" size="6" aria-label="Projects"></select>
      <button type="button" id="liveProjectChooserLoad" class="btn btn-primary">Load project</button>
    </div>
    <div id="liveBoardChooser" class="live-board-chooser" hidden>
      <label for="liveBoardFilter" class="live-board-label">Choose a board</label>
      <input id="liveBoardFilter" type="text" placeholder="Filter boards…" aria-label="Filter boards" autocomplete="off">
      <select id="liveBoardSelect" size="6" aria-label="Boards"></select>
      <button type="button" id="liveBoardLoad" class="btn btn-primary">Load board</button>
    </div>
    <div id="liveProjectFallback" class="live-project-fallback" hidden>
      <label for="liveConnectProject" class="live-board-label">Or enter a project key</label>
      <input id="liveConnectProject" type="text" placeholder="Project key (e.g. FS)" aria-label="Jira project key" autocomplete="off">
      <button type="button" id="liveProjectLoad" class="btn btn-primary">Load project</button>
    </div>
    <div id="liveConnectProgress" class="live-progress" hidden>
      <div id="liveProgressBar" class="live-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Live pull progress">
        <div id="liveProgressFill" class="live-progress-fill"></div>
      </div>
      <div class="live-progress-row">
        <span id="liveProgressCount" class="live-progress-count"></span>
        <button type="button" id="liveProgressCancel" class="btn btn-ghost" aria-label="Cancel the live pull (discards the partial board)">Cancel</button>
      </div>
    </div>
    <div id="liveConnectStatus" class="live-connect-status" role="status" aria-live="polite"></div>
    <button type="button" id="liveConnectUseToken" class="btn btn-ghost btn-danger" hidden>Disconnect and use an API token</button>
    <button type="button" id="liveConnectOAuthCancel" class="btn btn-ghost" aria-label="Cancel the Jira sign-in" hidden>Cancel</button>
    <button type="button" id="liveConnectCopyDiagBtn" class="linklike live-connect-diag">Copy diagnostics</button>`);
  mountConnectSourcePanel(host, panel);
  watchConnectSourceNextStep([panel], () => ['liveProgressCancel', 'liveProjectLoad', 'liveBoardLoad', 'liveProjectChooserLoad', 'liveSiteChooserLoad', 'liveConnectOAuth']);
  if (liveConnect.wired) return;
  document.getElementById('liveConnectForm')?.addEventListener('submit', e => { e.preventDefault(); liveConnectDoConnect(); });
  document.getElementById('liveConnectOAuth')?.addEventListener('click', () => liveConnectDoOAuth());
  document.getElementById('liveConnectOAuthCancel')?.addEventListener('click', () => liveCancelOAuth());
  document.getElementById('liveSiteChooserLoad')?.addEventListener('click', () => liveLoadSelectedSite());
  document.getElementById('liveSiteSelect')?.addEventListener('dblclick', () => liveLoadSelectedSite());
  document.getElementById('liveProjectDisconnect')?.addEventListener('click', () => liveDisconnect());
  document.getElementById('liveConnectUseToken')?.addEventListener('click', () => liveSwitchToApiToken());
  document.getElementById('liveProjectFilter')?.addEventListener('input', e => liveRenderProjectOptions(/** @type {HTMLInputElement} */ (e.target).value));
  document.getElementById('liveProjectSelect')?.addEventListener('dblclick', () => liveLoadSelectedProject());
  document.getElementById('liveProjectChooserLoad')?.addEventListener('click', () => liveLoadSelectedProject());
  document.getElementById('liveBoardFilter')?.addEventListener('input', e => liveRenderBoardOptions(/** @type {HTMLInputElement} */ (e.target).value));
  document.getElementById('liveBoardSelect')?.addEventListener('dblclick', () => liveLoadSelectedBoard());
  document.getElementById('liveBoardLoad')?.addEventListener('click', () => liveLoadSelectedBoard());
  document.getElementById('liveProjectLoad')?.addEventListener('click', () => liveLoadProjectFallback());
  document.getElementById('liveProgressCancel')?.addEventListener('click', () => liveCancelPull(JIRA_SOURCE, LIVE_PROGRESS_TARGETS.connect));
  document.getElementById('liveConnectCopyDiagBtn')?.addEventListener('click', () => liveCopyDiagnostics('liveConnectCopyDiagBtn'));
  document.getElementById('liveConnectPrivacyBtn')?.addEventListener('click', openPrivacyModal);
  liveConnect.wired = true;
}

// ── LIVE BOARD CONTROL — persistent "Change board / Disconnect" header chip ──────
// The connect surface lives in #emptyState, hidden the moment data loads (body.has-data).
// Once a board is loaded there was NO way back to the picker or to disconnect without
// relaunching. This adds a chip in #viewmodeStrip (which survives renderDashboard — only
// #dashboardContent is rebuilt) opening a popover with Change board / Disconnect. DESKTOP
// ONLY: the chip + menu are INJECTED under IS_DESKTOP (like renderLiveConnectPanel), so the
// web build's DOM genuinely lacks them (a true desktop-seam absence, not present-but-hidden).
// Mirrors the #notifBell → #notifPanel pattern (open/close, mutual exclusion, Esc, click-away).

const JIRA_CHIP = {
  btn: 'liveBoardBtn',
  name: 'liveBoardName',
  initialName: 'Live board',
  menu: 'liveBoardMenu',
  menuClass: 'snapshot-panel live-board-menu',
  menuLabel: 'Live board',
  after: null,
  anchor: (/** @type {HTMLElement} */ panel) => anchorToLiveChip(panel, 240, false),   // the width .snapshot-panel.live-board-menu sets
  escRefocus: true,
};

function closeLiveBoardMenu() {
  liveCloseChipMenu(JIRA_CHIP);
}

// Anchor a live-board popover (the menu or the refresh dock) just below the "Live board" chip,
// clamped into the viewport with 16px gutters; width caps at viewport−32. alignRight pins the
// element's RIGHT edge under the chip's right (the wider dock), else its LEFT edge under the
// chip's left (the menu). One copy of the clamp/gutter math so the two placements can't drift.
// No-op if the chip isn't mounted (web build / pre-init) — the caller still reveals its surface.
/** @param {HTMLElement} el @param {number} maxWidth @param {boolean} alignRight */
function anchorToLiveChip(el, maxWidth, alignRight) {
  const btn = document.getElementById('liveBoardBtn');
  if (!el || !btn) return;
  const rect = btn.getBoundingClientRect();
  const width = Math.min(maxWidth, window.innerWidth - 32);
  let left = alignRight ? rect.right - width : rect.left;
  if (left + width > window.innerWidth - 16) left = window.innerWidth - 16 - width;
  if (left < 16) left = 16;
  el.style.left = `${left}px`;
  el.style.top = `${rect.bottom + 6}px`;
}

// Show/hide + label the chip from refresh()'s tail. The ONE gate is state.liveActive
// (true only while live-pulled data is showing — cleared by parseCSVFromText for CSV /
// snapshot / sample, so the chip hides for free on every non-live path). No-op on web /
// pre-init (the chip is never injected there).
function renderLiveBoardControl() {
  if (state.boardSync?.startupProject) renderBoardSync();
  const show = IS_DESKTOP && !!liveConnect.site && !!state.liveActive;
  const label = String(state.currentCsvName || '').replace(/ \(live\)$/, '') || 'Live board';
  liveRenderSourceChip(JIRA_CHIP, show ? {
    name: label,
    tip: `Live: ${label} — refresh, change board, or disconnect`,
    label: `Live board: ${label}. Refresh, change board, or disconnect.`,
  } : null);
}

// Reverse renderDashboard()'s empty→data transition (the genuinely destructive return to the
// storefront — used by Change board / Disconnect, NOT by Refresh any more). Tears down the
// live charts bound to the now-hidden #dashboardContent canvases (mirrors the new-dataset
// reset in beginNewDataset) so a later re-show rebuilds clean.
function liveReturnToEmpty() {
  closeToolsPanel();
  usageDeactivate(true);
  // No refresh runs on the start screen, so the Coach count of the board that left goes here.
  paintCoachBadge(0);
  closeLiveBoardMenu();
  liveHideProgress(LIVE_PROGRESS_TARGETS.connect);   // a stale bar must not linger when the connect surface reappears
  liveHideDock();       // …nor the refresh dock (e.g. Change board after a failed refresh left it up)
  liveForgetShownWarning();   // a warning still true shows again when the next board loads
  document.body.classList.remove('has-data');
  const dash = document.getElementById('dashboardContent');
  const strip = /** @type {HTMLElement} */ (document.getElementById('viewmodeStrip'));
  const empty = document.getElementById('emptyState');
  if (dash) dash.style.display = 'none';
  // Read before the strip hides: hiding it drops the focus it holds.
  const stripFocused = strip.contains(document.activeElement);
  strip.style.display = 'none';
  if (empty) empty.style.display = '';
  state.liveSavedPullShown = null;
  state.boardShown = null;
  boardSyncClear();
  setFileStatus('No file loaded');
  try {
    Object.values(state.chartRuntime || {}).forEach(rt => { if (rt && rt.observer) { try { rt.observer.disconnect(); } catch (e) {} } });
  } catch (e) {}
  state.chartRuntime = {};
  // Shared chart teardown (17b-chart-mount.js), also called by the CSV/snapshot reset.
  destroyAllCharts();
  applyActiveTab();
  // A caller that focuses its own chooser does so after this and wins.
  if (stripFocused) /** @type {HTMLElement} */ (document.getElementById('brandHome')).focus();
}

// Anchor + reveal the refresh dock over the live board (mirrors JIRA_CHIP.anchor's
// chip-relative placement so it tracks the viewmode-strip height). Resets to the in-flight
// state: title shown, Dismiss hidden, status cleared. liveShowProgress(refresh) — called next
// by liveIngestOutcome — reveals the inner bar and focuses Cancel.
/** @param {string} label */
function liveShowDock(label) {
  const dock = document.getElementById('liveRefreshDock');
  if (!dock) return;
  anchorToLiveChip(dock, 320, true);
  const title = document.getElementById('liveRefreshTitle');
  if (title) { title.textContent = `Refreshing ${label || 'board'}…`; title.hidden = false; }
  const dismiss = document.getElementById('liveRefreshDismiss');
  if (dismiss) dismiss.hidden = true;
  const reason = document.getElementById('liveRefreshReason');
  if (reason) reason.textContent = '';
  liveForgetShownWarning();   // a warning still true comes back through liveSyncBoardWarning once the refresh ends
  const reconnect = document.getElementById('liveRefreshReconnect');
  if (reconnect) reconnect.hidden = true;
  const status = document.getElementById('liveRefreshStatus');
  if (status) status.hidden = false;
  liveSetStatus(LIVE_PROGRESS_TARGETS.refresh, '');
  dock.hidden = false;
}

function liveHideDock() {
  const dock = document.getElementById('liveRefreshDock');
  if (dock) dock.hidden = true;
}

// The board's own control a hidden dock hands focus to: the live-board chip while it shows,
// else the file chip's eject (a revoked connection hides the chip).
function liveBoardFocusTarget() {
  const chip = document.getElementById('liveBoardBtn');
  return chip && chip.style.display !== 'none' ? chip : /** @type {HTMLElement|null} */ (document.querySelector('.file-chip__eject'));
}

function liveDismissDock() {
  liveHideDock();
  liveSyncBoardWarning();
  liveBoardFocusTarget()?.focus();
}

function liveForgetShownWarning() {
  liveConnect.dockWarning = '';
  liveConnect.dockWarningKey = '';
}

// The dock turns into a card that gives one reason, over a board that stays. The reason has its
// own element because a late held pull still writes its discard message to #liveRefreshStatus.
// Must run before the chip is hidden, since the dock anchors to the chip's rectangle.
/** @param {string} reasonText @param {boolean} offersConnect */
function liveDockToReason(reasonText, offersConnect) {
  const dock = document.getElementById('liveRefreshDock');
  if (!dock) return;
  const progress = document.getElementById('liveRefreshProgress');
  const focusInHiddenControls = !!progress && progress.contains(document.activeElement);
  liveAnchorReasonDock(dock);
  const title = document.getElementById('liveRefreshTitle');
  if (title) title.hidden = true;
  liveHideProgress(LIVE_PROGRESS_TARGETS.refresh);
  const status = document.getElementById('liveRefreshStatus');
  if (status) status.hidden = true;
  const reason = document.getElementById('liveRefreshReason');
  if (reason) reason.textContent = reasonText;
  const useToken = document.getElementById('liveRefreshUseToken');
  if (useToken) useToken.hidden = true;
  const reconnect = document.getElementById('liveRefreshReconnect');
  if (reconnect) { reconnect.hidden = !offersConnect; if (offersConnect && focusInHiddenControls) reconnect.focus(); }
  const dismiss = document.getElementById('liveRefreshDismiss');
  if (dismiss) dismiss.hidden = false;
  dock.hidden = false;
}

// A rejected OAuth sign-in keeps the board but ends the live connection: the card says so and
// offers Connect with Jira.
function liveDockToRevokedState() {
  liveDockToReason(LIVE_OAUTH_RENEWAL_REJECTED, true);
}

// Show a storage warning over the Jira board as the dock's reason card, without taking focus.
// A refresh or its failed outcome that owns the dock goes first; the warning returns when it ends.
function liveSyncBoardWarning() {
  const warning = state.liveActive ? liveCredentialStorageWarning(state.liveCredentialStatus) : '';
  const reason = document.getElementById('liveRefreshReason');
  if (!warning) {
    if (liveConnect.dockWarning && reason && reason.textContent === liveConnect.dockWarning) {
      liveHideDock();
      reason.textContent = '';
    }
    liveForgetShownWarning();
    return;
  }
  const credential = /** @type {LiveCredentialState} */ (state.liveCredentialStatus).credentials;
  const key = `${credential.issue}|${!!credential.cleanupPending}`;
  if (key === liveConnect.dockWarningKey) return;
  const dock = document.getElementById('liveRefreshDock');
  if (state.liveLoading || (dock && !dock.hidden && !(reason && reason.textContent))) return;
  liveConnect.dockWarning = warning;
  liveConnect.dockWarningKey = key;
  liveDockToReason(warning, false);
}

// Place a reason card under the live chip, or under the view tabs while the chip is hidden
// (the Usage view hides the board and its chip, and a card shown there has to land below the tabs on return).
/** @param {HTMLElement} dock */
function liveAnchorReasonDock(dock) {
  const chip = document.getElementById('liveBoardBtn');
  const chipRect = chip && chip.getBoundingClientRect();
  if (chipRect && (chipRect.width || chipRect.height)) {
    anchorToLiveChip(dock, 320, true);
    return;
  }
  const strip = document.getElementById('viewmodeStrip');
  if (!strip) return;
  const rect = strip.getBoundingClientRect();
  dock.style.top = `calc(${rect.bottom}px + var(--space-1-5))`;
  dock.style.left = `max(${rect.left}px, var(--space-4))`;
}

// The Usage view hides the board while a reason card may be waiting under it; leaving the Usage tab
// puts the chip back, so the card is placed again.
function liveReanchorReasonDock() {
  const dock = document.getElementById('liveRefreshDock');
  const reason = document.getElementById('liveRefreshReason');
  if (dock && !dock.hidden && reason && reason.textContent) liveAnchorReasonDock(dock);
}

// A dataset replacing the board ends both kinds of reason card with it (the rejected-sign-in
// card and a storage warning); any other dock state (a refresh in flight, a discard message) is left alone.
function liveHideReasonDock() {
  const reason = document.getElementById('liveRefreshReason');
  if (reason && reason.textContent) liveHideDock();
  if (reason) reason.textContent = '';
  liveForgetShownWarning();
}

// A cancelled / empty / errored refresh keeps the board; collapse the dock to its outcome:
// hide the title + (already-hidden) progress, reveal Dismiss, leave the status message, and
// move focus to Dismiss so a keyboard user can clear it (Esc also dismisses).
function liveDockToFailedState() {
  const dock = document.getElementById('liveRefreshDock');
  if (!dock || dock.hidden) return;
  const title = document.getElementById('liveRefreshTitle');
  if (title) title.hidden = true;
  liveHideProgress(LIVE_PROGRESS_TARGETS.refresh);
  const dismiss = document.getElementById('liveRefreshDismiss');
  if (dismiss) { dismiss.hidden = false; dismiss.focus(); }
}

// "Refresh board": re-pull the CURRENT live board with the SAME params. NON-DESTRUCTIVE — the
// progress lives in the top-level #liveRefreshDock floating OVER the live board, so the
// dashboard stays up the whole time. liveIngestAndRender only swaps the data in on success; a
// cancelled / empty / errored re-pull leaves the current board byte-intact and the dock shows
// why (with a Dismiss). On SUCCESS beginNewDataset runs (shared ingest), so per-session
// filters/windows reset — same as any new dataset — except the reader's note choices, which
// carry across (the same board re-read); on FAILURE nothing resets.
async function liveRefreshBoard() {
  if (!liveConnect.lastPull) return;
  const invoke = tauriInvoke();
  if (!invoke) return;
  await withLiveLoadGuard(async () => {
    const isCurrent = liveCurrentLoad(JIRA_SOURCE);
    const { project, boardId, boardShape, boardLabel } = /** @type {NonNullable<typeof liveConnect.lastPull>} */ (liveConnect.lastPull);
    closeLiveBoardMenu();
    liveShowDock(boardLabel || project);   // float the dock over the live board — NO teardown
    let rendered = false;
    try {
      // Re-read the board config on every refresh — a Kanban/Scrum board's columns are
      // frequently edited by the team, and replaying the ORIGINAL pull's stashed shape here
      // would silently freeze the workflow definition, status categories, and CFD bands stale.
      // Falls back to the stashed shape (best-known-good) on failure — never to inference.
      const freshShape = await liveFetchBoardShape(invoke, liveConnect.site, boardId, project, boardShape, isCurrent);
      if (!isCurrent()) return;
      rendered = await liveIngestAndRender(JIRA_SOURCE, { project, boardId, boardShape: freshShape, boardLabel }, LIVE_PROGRESS_TARGETS.refresh, isCurrent);
    } catch (err) {
      if (isCurrent()) liveShowJiraReadFailure(LIVE_PROGRESS_TARGETS.refresh, err);   // real failure → dock status; board untouched
    } finally {
      if (isCurrent()) {
        if (rendered) {                        // success: the board re-rendered beneath; the dock's job is done
          // liveIngestAndRender hides the progress area before an awaited local read, so focus can already be on body here
          const focusWasInDock = document.activeElement === document.body
            || document.getElementById('liveRefreshDock')?.contains(document.activeElement);
          liveHideDock();
          if (focusWasInDock) liveBoardFocusTarget()?.focus();   // hiding the focused node would drop focus to body
        }
        else liveDockToFailedState();          // cancel / empty / error: keep the board, show why + a Dismiss
      }
    }
  });
}

// ── SURVIVE A PAGE RELOAD ─────────────────────────────────────────────────────
// The identity a dataset's cause tags persist under: the site plus the board id, or
// the project key for the project-scoped fallback, exactly what Refresh and reload replay.
const liveDatasetKey = (/** @type {string} */ site, /** @type {string} */ project, /** @type {number|null|undefined} */ boardId) => `${site}|${boardId != null ? `board:${boardId}` : `project:${project}`}`;

// A storage or sign-in problem can leave a manual offer. Automatic recovery needs
// a verified connection, confirmed absence of sign-in, or a network failure.
/** @param {Partial<JiraSessionStatus>|null|undefined} status @returns {LiveSavedPullMode} */
function liveSavedPullStart(status) {
  const credential = status?.credentials;
  if (status?.connected === true) return 'connected';
  if (!credential || credential.cleanupPending) return null;
  if (credential.issue === 'network') return 'show';
  if (credential.issue === 'auth-failed' || credential.issue === 'forbidden') return null;
  return !credential.issue && !credential.remembered && !credential.savePending ? 'signed-out' : 'offer';
}

// `onStart` receives the saved Jira copy's start mode once, from the first terminal status, or null when there is
// none: the web build, no native layer, an invoke error or a superseded answer.
// No Jira sign-in at start: a valid remembered board is named, so the missing sign-in is never a silent blank. The
// record is untrusted, so it names nothing unless its site and project are non-empty strings.
function liveNameRememberedJiraBoard() {
  const record = liveReadRestore(JIRA_SOURCE.restoreKey);
  const { project, boardLabel } = record?.lastPull ?? {};
  if (!(record && typeof record.site === 'string' && record.site && typeof project === 'string' && project)) return;
  const sentence = `Your last Jira board was ${typeof boardLabel === 'string' && boardLabel ? boardLabel : project} on ${record.site}. Connect to Jira again to load it.`;
  liveConnectSetStatus(sentence);
  if (liveRestoreIsLast(JIRA_SOURCE.restoreKey)) pickConnectSource('liveConnectPanel');
  return sentence;
}

const JIRA_RESTORE_ERROR = 'Could not restore the Jira view. Reconnect to Jira.';

/** @typedef {SavedBoardReloadOutcome|'unverified'|'unavailable'|null} JiraRestoreAttempt */

// An immediate pending status keeps the channel continuation under its restart fence. The retry can
// return the sign-in disposition now, or the reload result when a terminal status has already arrived.
/**
 * @param {(mode: LiveSavedPullMode) => void} onStart @param {boolean} [retry] @param {() => boolean} [stillShown]
 * @param {LiveBoardStartup} [startup]
 * @returns {Promise<JiraRestoreAttempt>}
 */
async function rehydrateLiveSession(onStart, retry = false, stillShown = () => true, startup) {
  if (!IS_DESKTOP) { onStart(null); return 'unavailable'; }
  const invoke = tauriInvoke();
  if (!invoke) { onStart(null); return 'unavailable'; }
  const fenced = liveRestartFence(JIRA_SOURCE);
  /** @type {() => void} */
  let settleReplay;
  const terminal = new Promise(resolve => { settleReplay = () => resolve(undefined); });
  const disposition = () => boardSyncSignIn('jira') === 'unverified' ? 'unverified' : 'unavailable';
  /** @param {Partial<JiraSessionStatus>|null|undefined} status @returns {Promise<JiraRestoreAttempt>} */
  const onAccepted = async status => {
    onStart(liveSavedPullStart(status));
    if (!status?.connected) {
      const sentence = status && liveNameRememberedJiraBoard();
      return disposition() === 'unverified' ? 'unverified' : sentence ? { kind: 'refused', sentence } : 'unavailable';
    }
    if (!status.site) return 'unavailable';
    if (!stillShown()) return { kind: 'superseded' };
    const connected = /** @type {Partial<JiraSessionStatus> & {site: string}} */ (status);
    if (startup) {
      const held = await withLiveLoadResult(() => rehydrateLiveSessionFromStatus(connected, startup.current, startup), startup);
      return held?.value ?? { kind: 'superseded' };
    }
    return await fenced(isCurrent => rehydrateLiveSessionFromStatus(connected, () => isCurrent() && stillShown()))
      ?? { kind: 'superseded' };
  };
  const credentialRequest = liveCredentialRequest(false, false, status => onAccepted(status).finally(settleReplay));
  let status;
  try { status = await (retry ? invoke('jira_session_retry', { onStatus: credentialRequest.onStatus }) : invoke('jira_session_status', { onStatus: credentialRequest.onStatus })); }
  catch (e) { onStart(null); return disposition(); }
  if (!credentialRequest.current()) { onStart(null); return { kind: 'superseded' }; }
  if (status === null) { onStart(null); return null; }
  try {
    const accepted = await credentialRequest.accept(status);
    if (startup && status.credentials?.restorePending) await terminal;
    return accepted ?? disposition();
  } catch (e) {
    if (!credentialRequest.current()) return { kind: 'superseded' };
    liveConnectSetStatus(JIRA_RESTORE_ERROR, true);
    return { kind: 'refused', sentence: JIRA_RESTORE_ERROR };
  }
}

// Check the saved Jira sign-in again after a start that could not reach Jira; one that now connects continues as the
// startup check does, unless `stillShown` says the saved copy that asked has left the screen.
/** @param {() => boolean} [stillShown] */
function liveRetrySavedSignIn(stillShown) {
  return rehydrateLiveSession(() => {}, true, stillShown);
}

// The connect screen's Try again.
async function liveTryAgainSavedSignIn() {
  if (await liveRetrySavedSignIn() === null) {
    liveConnectSetStatus('Jira answered but did not confirm the saved sign-in, so trying again would not help. Connect to Jira again.', true);
  }
}

/** @param {Partial<JiraSessionStatus> & {site: string}} status @param {() => boolean} isCurrent
 * @param {LiveBoardStartup} [startup] @returns {Promise<SavedBoardReloadOutcome>} */
async function rehydrateLiveSessionFromStatus(status, isCurrent, startup) {
  const invoke = /** @type {TauriInvoke} */ (tauriInvoke());
  liveConnect.site = status.site;
  liveRenderPreloadConnection();
  liveConnect.method = status.method || 'basic';   // restore the OAuth-boards-off gate across a reload
  liveConnectSetStatus(`Reconnecting to ${liveConnect.site}…`);
  const surface = LIVE_PROGRESS_TARGETS.connect;
  const refused = (/** @type {unknown} */ failure) => {
    liveNoteStartupFailure(startup, 'jira', failure);
    return { kind: /** @type {const} */ ('refused'), sentence: liveShowJiraReadFailure(surface, failure) };
  };
  let restored;
  try {
    restored = await liveRecoverBoard(JIRA_SOURCE, surface, isCurrent, startup);
  } catch (e) {   // the shared allowance: the project picker's reads would meet it too
    return isCurrent() ? refused(e) : { kind: 'superseded' };
  }
  if (restored && liveLoadCommitted(restored)) return restored;
  if (!isCurrent()) return { kind: 'superseded' };
  // An unreachable replay has already restored the project list needed by the picker.
  let throttled = null;   // an ordinary rate limit: the project-key fallback is its retry route
  if (!startup?.unreachable.has('jira')) {
    try {
      const fields = await invoke('jira_fields', { site: liveConnect.site });
      if (!isCurrent()) return { kind: 'superseded' };
      liveConnect.flagField = jiraResolveFlagFieldId(fields) || LIVE_FLAG_FIELD_DEFAULT;
    } catch (e) {
      if (!isCurrent()) return { kind: 'superseded' };
      liveNoteStartupFailure(startup, 'jira', e);
      if (/** @type {LiveFailure|null|undefined} */ (e)?.kind === 'shared-pool-exhausted') return refused(e);
    }
    try {
      const res = await invoke('jira_projects', { site: liveConnect.site }) || /** @type {Partial<JiraListing<JiraProject>>} */ ({});
      if (!isCurrent()) return { kind: 'superseded' };
      liveConnect.projects = Array.isArray(res.values) ? res.values : [];
      liveConnect.projectsPartial = res.partial === true;
    } catch (e) {
      if (!isCurrent()) return { kind: 'superseded' };
      if (liveRateLimitRefusal(e)) return refused(e);
      liveNoteStartupFailure(startup, 'jira', e);
      liveConnect.projects = []; liveConnect.projectsPartial = false;
      if (/** @type {LiveFailure|null|undefined} */ (e)?.kind === 'throttled') throttled = e;
    }
  }
  if (!isCurrent()) return { kind: 'superseded' };
  if (liveConnect.projects.length) liveShowProjectChooser();
  else liveShowProjectFallback(throttled ? null : 'Reconnected — enter a project key to pull a project.', false);
  if (throttled) return refused(throttled);
  const sentence = `Reconnected to ${liveConnect.site} — choose a project.`;
  liveConnectSetStatus(sentence);
  return { kind: 'refused', sentence };
}

// Disconnect ends the sign-in the saved Jira copies were pulled under, so every one goes with it, whatever the native answer.
function liveDeleteSavedJiraPull() {
  state.liveOfflineCopies.jira = null;
  liveRenderSavedPullOffer('jira');
  liveDeleteCopiesOnDisconnect(['jira']).then(errors => {
    if (errors.length) liveSavedPullSetStatus('jira', [...errors, 'Connect again and press Disconnect to retry.'].join(' '));
  });
}

async function liveDisconnectCredentialsOnly() {
  liveDeleteSavedJiraPull();
  liveForgetRestore(JIRA_SOURCE.restoreKey);
  const invoke = tauriInvoke();
  const credentialRequest = liveCredentialRequest(true, true);
  liveApplyCredentialStatus({ connected: false, credentials: { remembered: false, issue: null, savePending: false, cleanupPending: true } }, true);
  liveConnectSetStatus('Disconnected.');
  try {
    if (!invoke) throw new Error('native unavailable');
    credentialRequest.accept(await invoke('jira_disconnect', { onStatus: credentialRequest.onStatus }));
  } catch (e) {
    credentialRequest.accept({ connected: false, credentials: { remembered: false, issue: 'unconfirmed', savePending: false, cleanupPending: true } });
  }
}

function liveResetConnection() {
  closeLiveBoardMenu();
  liveConnect.site = '';
  liveRenderPreloadConnection();
  liveConnect.boards = [];
  liveConnect.boardsPartial = false;
  liveConnect.projects = [];
  liveConnect.projectsPartial = false;
  liveConnect.sites = [];   // drop any prior grant's OAuth site list so a re-connect never re-shows it
  liveConnect.method = 'basic';   // the next connect re-sets it before any board/project work
  liveConnect.flagField = LIVE_FLAG_FIELD_DEFAULT;   // re-resolved on the next connect
  liveConnect.lastPull = null;   // nothing to refresh once disconnected
  // Reset the connect panel to the FORM only (the user must re-enter a token to reconnect).
  const chooser = document.getElementById('liveBoardChooser');
  const fallback = document.getElementById('liveProjectFallback');
  const projectChooser = document.getElementById('liveProjectChooser');
  const siteChooser = document.getElementById('liveSiteChooser');
  if (chooser) chooser.hidden = true;
  if (fallback) fallback.hidden = true;
  if (projectChooser) projectChooser.hidden = true;   // the project picker is a third chooser — tear it down too
  if (siteChooser) siteChooser.hidden = true;   // the OAuth site picker is a fourth chooser — tear it down too
  const sel = document.getElementById('liveBoardSelect');
  if (sel) sel.innerHTML = '';
  const projectSel = document.getElementById('liveProjectSelect');
  if (projectSel) projectSel.innerHTML = '';
  const siteSel = document.getElementById('liveSiteSelect');
  if (siteSel) siteSel.innerHTML = '';
  const tokenInput = /** @type {HTMLInputElement|null} */ (document.getElementById('liveConnectToken'));
  if (tokenInput) tokenInput.value = '';
  for (const id of ['liveConnectSubmit', 'liveConnectOAuth', 'liveSiteChooserLoad', 'liveProjectChooserLoad', 'liveBoardLoad', 'liveProjectLoad']) {
    const button = /** @type {HTMLButtonElement|null} */ (document.getElementById(id));
    if (button) button.disabled = false;
  }
  const oauthCancel = document.getElementById('liveConnectOAuthCancel');
  if (oauthCancel) oauthCancel.hidden = true;
}

// "Disconnect": clear the Jira session and saved token. Retire only Jira's
// load/dashboard ownership; another source can be showing or loading meanwhile.
async function liveDisconnect() {
  liveDeleteSavedJiraPull();
  liveForgetRestore(JIRA_SOURCE.restoreKey);
  const githubBusy = state.githubLoad.busy;
  const jiraOwnsLoad = state.liveLoading && !githubBusy;
  const jiraOwnsDashboard = state.liveActive && !githubBusy;
  const invoke = tauriInvoke();
  const credentialRequest = liveCredentialRequest(true, true);
  if (jiraOwnsLoad) {
    liveRetireLoad();
  }
  liveApplyCredentialStatus({ connected: false, credentials: { remembered: false, issue: null, savePending: false, cleanupPending: true } }, true);
  let disconnectReply;
  try { disconnectReply = invoke && invoke('jira_disconnect', { onStatus: credentialRequest.onStatus }); }
  catch (e) { disconnectReply = Promise.reject(e); }
  if (invoke) {
    try { Promise.resolve(invoke('jira_cancel')).catch(() => {}); } catch (e) {}
  }
  liveResetConnection();
  if (jiraOwnsDashboard) {
    state.rows = [];
    state.rawRows = [];
    state.filtered = [];
    state.liveBoardConfig = null;
    liveReturnToEmpty();
  } else if (jiraOwnsLoad) liveHideProgress(LIVE_PROGRESS_TARGETS.connect);
  state.liveActive = false;
  liveConnectSetStatus('Disconnected.');
  const siteInput = document.getElementById('liveConnectSite');
  if (!githubBusy && siteInput && siteInput.offsetParent !== null) siteInput.focus();
  try {
    if (disconnectReply) credentialRequest.accept(await disconnectReply);
  } catch (e) {
    credentialRequest.accept({ connected: false, credentials: { remembered: false, issue: 'unconfirmed', savePending: false, cleanupPending: true } });
  }
}

// Inject the chip (into #viewmodeStrip, before the breakdown label) + the popover (top-level, reusing the
// snapshot-panel chrome) and wire listeners ONCE — like renderLiveConnectPanel / the notif
// tray. Self-gates on IS_DESKTOP so the web build never gets the elements.
// "Copy diagnostics": fetch the recent tail of the desktop diagnostic log (jira_diagnostics — see
// diagnostics.rs) and put it on the clipboard for a voluntary tester hand-off. NO upload, ever — the user
// chooses to paste it. Reachable from BOTH the live-board menu (a loaded board) and the connect
// panel footer (a FAILED connect, where the menu isn't shown is exactly when logs matter). `btnId`
// is the clicked control, briefly flashed with the result. The log carries no token/PII (jira/pull.rs
// redaction invariant), so this can't leak the credential even if the user shares it.
/** @param {string} btnId */
async function liveCopyDiagnostics(btnId) {
  const invoke = tauriInvoke();
  if (!invoke) return;
  const btn = /** @type {(HTMLElement & {_diagRevertTimer: number|null, _diagOriginalText: string|null})|null} */ (btnId ? document.getElementById(btnId) : null);
  const flash = (/** @type {string} */ msg) => {
    if (!btn) return;
    if (btn._diagRevertTimer) clearTimeout(btn._diagRevertTimer);
    else btn._diagOriginalText = btn.textContent;   // capture the real label once, never a flash
    btn.textContent = msg;
    btn._diagRevertTimer = setTimeout(() => { btn.textContent = btn._diagOriginalText; btn._diagRevertTimer = null; }, 1800);
  };
  let text;
  try {
    text = await invoke('jira_diagnostics');
  } catch (e) {
    flash('No diagnostics yet');   // no log file yet (no-log) / no app-log dir — nothing to copy
    return;
  }
  if (!text) { flash('No diagnostics yet'); return; }   // file exists but empty — don't claim a copy
  // Reuse the shared clipboard writer (isSecureContext + execCommand fallback) — never throws.
  const ok = await writeToClipboard(String(text));
  flash(ok ? 'Copied ✓' : 'Copy failed');
}

function initLiveBoardControl() {
  const menu = liveMountSourceChip(JIRA_CHIP);
  if (!menu) return;
  setHtml(menu, html`${[
    html`<button type="button" id="liveRefreshBtn" class="live-board-action">${LIVE_BOARD_ACTION_LABELS.refresh}</button>`,
    html`<button type="button" id="liveChangeBoardBtn" class="live-board-action">${LIVE_BOARD_ACTION_LABELS.change}</button>`,
    html`<button type="button" id="liveMenuCopyDiagBtn" class="live-board-action">Copy diagnostics</button>`,
    html`<button type="button" id="liveDisconnectBtn" class="live-board-action live-board-action-danger">Disconnect</button>`,
  ]}`);

  // The non-destructive Refresh progress dock — a small card that floats OVER the live board.
  // Top-level (document.body) so it survives renderDashboard's #dashboardContent rewrite, and
  // visible under body.has-data (the structural reason Refresh does not tear down to
  // #emptyState). Reuses the .live-progress-* visuals with its OWN ids; #liveRefreshStatus is a
  // dedicated polite region (the connect surface's is unreachable while a board shows).
  const dock = document.createElement('div');
  dock.id = 'liveRefreshDock';
  dock.className = 'live-refresh-dock';
  dock.hidden = true;
  dock.setAttribute('aria-label', 'Refreshing the live board');
  setHtml(dock, html`${[
    html`<div class="live-refresh-dock-title" id="liveRefreshTitle">Refreshing board…</div>`,
    html`<div id="liveRefreshProgress" class="live-progress" hidden>`,
    html`<div id="liveRefreshBar" class="live-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Refresh progress">`,
    html`<div id="liveRefreshFill" class="live-progress-fill"></div></div>`,
    html`<div class="live-progress-row">`,
    html`<span id="liveRefreshCount" class="live-progress-count"></span>`,
    html`<button type="button" id="liveRefreshCancel" class="btn btn-ghost" aria-label="Cancel the refresh (keeps the current board)">Cancel</button>`,
    html`</div></div>`,
    html`<div id="liveRefreshReason" class="live-connect-status live-connect-error" role="status" aria-live="polite"></div>`,
    html`<div id="liveRefreshStatus" class="live-connect-status" role="status" aria-live="polite"></div>`,
    html`<button type="button" id="liveRefreshUseToken" class="btn btn-ghost btn-danger live-refresh-dismiss" hidden>Disconnect and use an API token</button>`,
    html`<button type="button" id="liveRefreshReconnect" class="btn btn-ghost live-refresh-dismiss live-refresh-reconnect" hidden>Connect with Jira</button>`,
    html`<button type="button" id="liveRefreshDismiss" class="btn btn-ghost live-refresh-dismiss" hidden>Dismiss</button>`,
  ]}`);
  document.body.appendChild(dock);
  document.getElementById('liveRefreshCancel')?.addEventListener('click', e => { e.stopPropagation(); liveCancelPull(JIRA_SOURCE, LIVE_PROGRESS_TARGETS.refresh); });
  document.getElementById('liveRefreshDismiss')?.addEventListener('click', e => { e.stopPropagation(); liveDismissDock(); });
  document.getElementById('liveRefreshUseToken')?.addEventListener('click', e => { e.stopPropagation(); liveSwitchToApiToken(); });
  document.getElementById('liveRefreshReconnect')?.addEventListener('click', e => { e.stopPropagation(); liveGoToConnectWithJira(); });
  // The dock is NON-MODAL (the dashboard stays interactive), so it carries its OWN Esc — cancel
  // while a pull is in flight, else dismiss — rather than joining the central modal Esc chain.
  dock.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || dock.hidden) return;
    e.stopPropagation();
    if (state.liveLoading && document.getElementById('liveRefreshReconnect')?.hidden) liveCancelPull(JIRA_SOURCE, LIVE_PROGRESS_TARGETS.refresh);
    else liveDismissDock();
  });

  document.getElementById('liveRefreshBtn')?.addEventListener('click', e => { e.stopPropagation(); liveRefreshBoard(); });
  document.getElementById('liveChangeBoardBtn')?.addEventListener('click', e => { e.stopPropagation(); liveEjectToChooser(JIRA_SOURCE); });
  document.getElementById('liveMenuCopyDiagBtn')?.addEventListener('click', e => { e.stopPropagation(); liveCopyDiagnostics('liveMenuCopyDiagBtn'); });
  document.getElementById('liveDisconnectBtn')?.addEventListener('click', e => { e.stopPropagation(); liveDisconnect(); });
}

// Keep the public label entry points under the current Project's defaults and precedence.
/** @param {string} label @param {ReadonlyMap<string, string>|null} mapping */
function githubLabelTypeOf(label, mapping) {
  return githubLabelTypeOfWithConfig(label, dashboardGithubLabelConfig(mapping));
}

/** @param {readonly string[]} labels @param {ReadonlyMap<string, string>|null} mapping */
function githubLabelTypeSet(labels, mapping) {
  return githubLabelTypeSetWithConfig(labels, dashboardGithubLabelConfig(mapping));
}

// The reader's label mapping is kept per Project on this device: `<base>::<projectId>`, a JSON
// object holding only the deviations from the default table.
const GITHUB_LABEL_TYPES_KEY_BASE = 'flowDash.githubLabelTypes.v1';
const githubLabelTypesKey = (/** @type {string} */ projectId) => `${GITHUB_LABEL_TYPES_KEY_BASE}::${projectId}`;
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const githubIsLabelTypesObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// A Snapshot saved before labels typed items knew every item with no native Issue Type as
// "(none)". The types those items now take from labels follow that saved choice: admitted to the
// Type filter when "(none)" was selected, left out — hidden then, hidden now — when it was not.
function githubAdmitLabelTypesToFilter() {
  const selected = state.filters.type;
  if (!selected || !selected.has('(none)')) return;
  state.rows.forEach(r => {
    if (r.type && !(r._raw['Issue Type'] || r._raw['Type'])) selected.add(r.type);
  });
}

// A label mapping changes the rows' types without a new dataset, so the Type filter is brought in
// line with them by beginNewDataset's rule: a new type starts selected, a type the reader
// deselected stays deselected, and a type no row carries any more is dropped. Type admission
// has no cardinality cutoff. A stale value set would silently drop every row of a newly placed
// type. The caller redraws the drawer and re-renders.
function githubReconcileTypeFilter() {
  const values = singleValueFilterValues('type');
  const at = state.filterableCols.findIndex(f => f.key === 'type');
  const entry = state.filterableCols[at];
  const previousValues = entry.values;
  const previouslySelected = state.filters.type;
  entry.values = /** @type {string[]} */ (values);
  state.filters.type = new Set(/** @type {string[]} */ (values).filter(v => previouslySelected.has(v) || !previousValues.includes(v)));
}

// The read-disclosure's afterRender, run on every render of that banner: the Apply button exists
// only while the untyped items carry labels.
/** @param {HTMLElement} slot */
function githubWireLabelTypeEditor(slot) {
  document.getElementById('githubLabelTypesApply')?.addEventListener('click', () => githubApplyLabelTypes(slot));
}

// The drawer's way to Map labels: the read note expands in place (its editor is that note's detail),
// the drawer closes and the note takes focus, where Apply stays the only thing that changes a mapping.
function openGithubLabelMapping() {
  const a = /** @type {{stateKey: BannerStateKey}} */ (advisoryById('github-read-disclosure'));   // a registered id
  state[a.stateKey] = true;
  closeFiltersDrawer();
  revealAdvisories(['github-read-disclosure']);
}

// Apply the Map labels draft. Only a row whose type the reader changed is written: an entry that
// matches the row label's default is removed, any other value (a blank one included, meaning "not
// a type") is kept. A typed name that matches a suggestion but for case takes the suggestion's.
// The rows re-normalise under the in-memory workflow definition, never a stored one a failed
// persist left behind, then the Type filter, drawer and page follow the new types. A failed save
// is reported.
/** @param {HTMLElement} slot */
function githubApplyLabelTypes(slot) {
  const { projectId, map } = /** @type {NonNullable<typeof state.githubLabelTypes>} */ (state.githubLabelTypes);
  const names = /** @type {HTMLOptionElement[]} */ ([...slot.querySelectorAll('#githubTypeNames option')]).map(o => o.value);
  const next = new Map(map);
  /** @type {NodeListOf<HTMLInputElement>} */ (slot.querySelectorAll('input[data-label]')).forEach(input => {
    const typed = input.value.trim();
    const value = names.find(n => n.toLowerCase() === typed.toLowerCase()) ?? typed;
    if (value === input.defaultValue.trim()) return;
    // The selector matched data-label, so the attribute is present.
    if (value === input.dataset.default) next.delete(/** @type {string} */ (input.dataset.label));
    else next.set(/** @type {string} */ (input.dataset.label), value);
  });
  state.githubLabelTypes = { projectId, map: next };
  const saved = persistGithubLabelTypes(projectId, next);
  normalizeRows(state.workflowDefinition);
  githubReconcileTypeFilter();
  buildFilters();
  refresh();
  if (!saved) showError('Could not save the label mapping on this device; it applies for this session only.');
  // The banner re-rendered with the same editor: the untyped items, and so the button, remain.
  document.getElementById('githubLabelTypesApply')?.focus();
}

const GITHUB_BLOCKED_HISTORY_GAP = 'GitHub label history is incomplete. Reload the Project; inspect its label timeline if this persists.';
const GITHUB_BLOCKED_HISTORY_LIMIT = 'Uses the label names GitHub returns now; renamed or deleted labels can hide earlier episodes.';

const GITHUB_REPOSITORY_NO_STAGES = 'This repository read has no board columns or stage history.';
const GITHUB_REPOSITORY_STAGE_NOTES = [GITHUB_REPOSITORY_NO_STAGES,
  'If you have access to a GitHub Project with a Status field, load it to see figures that need stages.',
  'Earlier stage history may still be unavailable.'];

// ── GITHUB CONNECTION — read-only GitHub App sign-in by device flow ─────────────────
// The storefront card's GitHub panel, DESKTOP ONLY and self-gated like renderLiveConnectPanel.
// The flow is the `gh` CLI's: Rust asks GitHub for a short code (github_device_begin), opens
// github.com in the browser, and polls until the user approves (github_device_wait). The token
// never reaches this file: Rust returns the login and whether the sign-in is saved, and the
// only page-side memory is the three module-scope values below, which never enter `state`, a
// snapshot, sessionStorage or localStorage. Every value GitHub or Rust hands back reaches the DOM
// through textContent. Rust keeps the sign-in in the secure store and renews it, so the page keeps no
// deadline; it states Rust's `saved` answer in the card's notice (githubRenderSaved).
// The card lives on the storefront: once a dataset loads it is hidden with #emptyState, and the
// GitHub chip in the view-mode strip (initGithubChip) is then the way to Check sign-in and
// Disconnect, so a held sign-in is never invisible.

// The wording of a github_* command rejection (`{kind, ...context}` from Rust), by its failure kind.
// The kinds are outcome codes only (never a token, code, or response body — enforced Rust-side), and
// the context is numbers or an allowlisted reason, validated before it reaches a sentence. Kinds not
// listed, including every repository-only kind, get the floor.
const GITHUB_ERRORS = {
  kinds: new Map(/** @type {LiveWordingEntries} */ ([
    ['cancelled', 'Sign-in cancelled.'],
    ['expired-code', 'That code expired. Connect again to get a new one.'],
    ['access-denied', 'You cancelled the approval on GitHub. Connect again when you’re ready.'],
    ['auth-expired', 'Your GitHub sign-in has ended. Connect again.'],
    ['auth-lapsed', 'Your GitHub access lapsed during this read. Load again to renew it.'],
    ['auth-revoked', 'GitHub no longer accepts this sign-in. It was revoked in GitHub Settings → Applications → Authorized GitHub Apps. Connect again.'],
    ['project-read-budget', (/** @type {LiveFailure} */ failure) => 'Flowgauge stopped this Project read at its own read budget. Your existing data is unchanged.'
      + (githubWaitSeconds(failure.reset) === null ? '' : ` GitHub’s reported reset time is ${githubRateLimitWhen(failure).replace(/^after /, '')}.`)],
    ['rate-limited', (/** @type {LiveFailure} */ failure) => `GitHub is rate-limiting this account. Try again ${githubRateLimitWhen(failure)}.`],
    ['forbidden', 'GitHub refused the request (HTTP 403). Disconnect and connect again; if it persists, check the app’s installation on GitHub.'],
    ['device-flow-config', (/** @type {LiveFailure} */ failure) => `The Flowgauge GitHub App isn’t set up for device sign-in (GitHub said: ${GITHUB_DEVICE_FLOW_REASONS.has(failure.reason) ? failure.reason : 'unknown'}). This is an app-registration problem, not yours.`],
    ['not-connected', 'Not connected to GitHub. Connect first.'],
    ['no-pending', 'Not connected to GitHub. Connect first.'],
    ['superseded', 'That sign-in was replaced by a newer one.'],
    // The Project read's own kinds. Each says which half is wrong — the address, the
    // Project, or the read — because the fix is different in each case.
    ['bad-project-ref', 'That isn’t a Project board address. Paste one like https://github.com/orgs/your-org/projects/7.'],
    ['personal-project', 'Flowgauge reads organisation Projects. Move this Project to an organisation, or open an organisation Project instead.'],
    ['project-unreadable', 'GitHub wouldn’t open that Project. Check the Flowgauge app is installed on the organisation and that you can open the board yourself.'],
    ['inconsistent-inventory', 'The Project changed while Flowgauge was reading it, so the read was incomplete. Load it again.'],
    ['bad-json', 'GitHub’s answer wasn’t in a format Flowgauge can read. Something on your network, such as a proxy, may have changed it. Try again.'],
    ['http-status', (/** @type {LiveFailure} */ failure) => {
      const status = /** @type {number} */ (failure.status);
      const code = Number.isInteger(status) && status >= 100 && status <= 599 ? ` (HTTP ${status})` : '';
      return `GitHub answered with an error${code} instead of the data. Wait a few minutes and try again.`;
    }],
    ['query-error', 'GitHub reported an error while running the request. Try again in a few minutes.'],
    ['bad-page', 'GitHub sent an incomplete answer: details Flowgauge needs were missing or inconsistent. Try again; if it keeps happening, check for a Flowgauge update.'],
    // The saved pull request list lookup's own kinds: the database on this device, not GitHub.
    ['saved-data-busy', 'Another program is using the GitHub data saved on this device. Close any program that has desktop.sqlite3 open, then try again.'],
    ['saved-data-unreadable', 'Flowgauge couldn’t open the GitHub data saved on this device. Update Flowgauge, check that the app’s data folder is writable and its disk has space, then try again.'],
  ])),
  floor: 'Couldn’t reach GitHub. Check your connection and try again.',
};

// The reasons Rust names for a device-flow-config failure; any other value reads as unknown.
const GITHUB_DEVICE_FLOW_REASONS = /** @type {ReadonlySet<unknown>} */ (new Set(['device_flow_disabled', 'incorrect_client_credentials', 'incorrect_device_code',
  'unsupported_grant_type', 'non-expiring-token']));

// A reset or retry is a count of seconds Rust parsed from a header: a non-negative whole number, else absent.
const githubWaitSeconds = (/** @type {unknown} */ n) => (Number.isInteger(n) && /** @type {number} */ (n) >= 0 ? /** @type {number} */ (n) : null);

// "after 14:05" from a rate-limited failure's `reset` (unix seconds), "in 30s" from its `retry`, else
// "in a few minutes" — only validated numbers can reach the sentence.
/** @param {LiveFailure} failure */
function githubRateLimitWhen(failure) {
  const reset = githubWaitSeconds(failure.reset);
  if (reset !== null) return `after ${new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const retry = githubWaitSeconds(failure.retry);
  if (retry !== null) return `in ${retry}s`;
  return 'in a few minutes';
}

// One status sentence, written to the card and to the chip menu: whichever is visible shows it.
const GITHUB_SURFACE = {
  wrap: 'githubProjectProgress', bar: 'githubProgressBar', fill: 'githubProgressFill', count: 'githubProgressCount', cancel: 'githubProjectCancel',
  status: 'githubConnectStatus', statusMirror: 'githubChipStatus', refocus: ['githubProjectUrl'], dock: false,
};
/** @param {string} msg @param {boolean} [isError] */
function githubSetStatus(msg, isError) {
  liveSetStatus(GITHUB_SURFACE, msg, isError);
}

// Name the saved board whose Project address the field holds, among the copies this sign-in may see.
function githubPaintProjectName() {
  const line = document.getElementById('githubProjectName');
  if (!line) return;
  const address = /** @type {HTMLInputElement} */ (document.getElementById('githubProjectUrl')).value.trim();
  const id = boardCopyId('github-project', address);
  const listing = state.boardCopies;
  const copy = listing && 'copies' in listing
    ? listing.copies.find(c => c.id === id && liveSavedPullAccountFits(liveSavedPullSourceOf(c.source).source, c)) : undefined;
  line.textContent = copy ? `Board: ${boardSwitcherName(copy)}` : '';
  line.hidden = !copy;
}

// Every write of the Project address by the app, so the board name above the field follows it.
/** @param {string} address */
function githubSetProjectAddress(address) {
  /** @type {HTMLInputElement} */ (document.getElementById('githubProjectUrl')).value = address;
  githubPaintProjectName();
}

const GITHUB_LOAD_RUNNING = 'A load is already running. Wait for it to finish, or press Cancel to stop it.';

// The three load buttons read busy while state.liveLoading holds, a projection of the guard and never a second flag.
// On release it clears the refusal sentence a load that ended silently (superseded, discarded) would leave behind.
function githubSyncLoadBusy() {
  for (const id of ['githubProjectLoad', 'githubChooseRepository', 'githubRepositoryLoad']) {
    const button = document.getElementById(id);
    if (state.liveLoading) button?.setAttribute('aria-disabled', 'true');
    else button?.removeAttribute('aria-disabled');
  }
  if (!state.liveLoading && document.getElementById(GITHUB_SURFACE.status)?.textContent === GITHUB_LOAD_RUNNING) githubSetStatus('');
}

/** @template T @param {() => T} fn @param {LiveBoardStartup} [startup] */
async function githubWithLoadGuard(fn, startup) {
  const guarded = await withLiveLoadResult(fn, startup);
  if (guarded === null) githubSetStatus(GITHUB_LOAD_RUNNING);
  return guarded;
}

// What the card's notice says for each `saved` value Rust reports. `remembered` and `none` say
// nothing; a value the page does not know gets the floor, never a blank notice. `forget-failed` and
// `not-saved` read differently when the sign-in is still held, so githubSavedNotice takes `connected`.
const GITHUB_CHECKING = { failed: false, message: 'Checking your saved GitHub sign-in…' };
const GITHUB_RETRY_CLEAR = 'Retry clearing saved sign-in';
const GITHUB_SAVED_NOTICES = new Map([
  ['unconfirmed', { failed: false, message: 'This connection works for this session. Secure storage has not yet confirmed remembering it.' }],
  ['forgotten', { failed: false, message: 'No saved GitHub sign-in remains on this machine.' }],
  ['ended', { failed: true, message: 'Your saved GitHub sign-in has ended. Connect again.' }],
  ['unreadable', { failed: true, message: 'Flowgauge couldn’t read the saved GitHub sign-in. Connect again.' }],
  ['unchecked', { failed: true, action: 'Try again',
    message: 'GitHub didn’t confirm your saved sign-in just now. It is still saved: check your connection, then press Try again, or connect again.' }],
  ['unavailable', { failed: true, message: 'Secure storage couldn’t be read, so your saved GitHub sign-in wasn’t checked. Unlock or enable secure storage, then restart Flowgauge.' }],
  ['forget-pending', { failed: true, action: GITHUB_RETRY_CLEAR,
    message: 'Disconnected. Flowgauge blocked the saved GitHub sign-in from being used again but couldn’t confirm removing it. Retry clearing it; Flowgauge also retries at each start.' }],
]);
const GITHUB_SAVED_FORGET_FAILED = {
  disconnected: { failed: true, action: GITHUB_RETRY_CLEAR,
    message: 'Disconnected for this session. Flowgauge could not protect the saved GitHub sign-in against restart. Keep the app open, check local file permissions and free space, then retry clearing it.' },
  connected: { failed: true, action: 'Disconnect and retry clearing saved sign-in',
    message: 'This connection works for this session and will not be remembered. Flowgauge could not finish clearing the saved sign-in. Check local file permissions and free space, then disconnect and retry clearing it.' },
};
const GITHUB_SAVED_NOT_SAVED = {
  disconnected: { failed: true, message: 'Flowgauge couldn’t keep your saved GitHub sign-in. Connect again.' },
  connected: { failed: true, message: 'This connection works for this session and will not be remembered. Secure storage could not save it.' },
};
const GITHUB_SAVED_FLOOR = { failed: true, message: 'Flowgauge couldn’t tell whether your GitHub sign-in is saved. Disconnect to clear it, or restart Flowgauge.' };

/** @param {GithubSavedSignIn} saved @param {boolean} connected */
function githubSavedNotice(saved, connected) {
  if (saved === 'remembered' || saved === 'none') return null;
  if (saved === 'forget-failed') return GITHUB_SAVED_FORGET_FAILED[connected ? 'connected' : 'disconnected'];
  if (saved === 'not-saved') return GITHUB_SAVED_NOT_SAVED[connected ? 'connected' : 'disconnected'];
  return GITHUB_SAVED_NOTICES.get(saved) || GITHUB_SAVED_FLOOR;
}

// Try again checks the saved sign-in again. Every other action clears a saved sign-in, so it is a danger button that
// runs Disconnect again.
/** @param {{failed: boolean, message: string, action?: string}|null} content */
function githubShowNotice(content) {
  const notice = document.getElementById('githubCredentialNotice');
  if (!notice) return;
  notice.replaceChildren();
  if (content) {
    const retry = content.action === 'Try again';
    liveCredentialBanner(notice, { ...content, danger: !retry, onAction: () => (retry ? githubTryAgainSavedSignIn() : githubDisconnect()) });
  }
  liveRenderSavedPullOffer('github-project');
}

/** @param {GithubSavedSignIn} saved @param {boolean} connected */
function githubRenderSaved(saved, connected) {
  state.githubSavedSignIn = saved;
  githubShowNotice(githubSavedNotice(saved, connected));
}

// Check the saved GitHub sign-in again after a start that could not confirm it. The native layer answers null when it
// declines to try again, which resolves 'declined' and changes nothing; a Connect or Disconnect meanwhile speaks for the
// session, so its answer paints nothing.
/** @returns {Promise<'declined'|'signed-in'|'unverified'|'unavailable'|'superseded'>} */
async function githubRetrySavedSignIn() {
  const invoke = tauriInvoke();
  if (!invoke) return 'unverified';
  const flow = state.githubSignInGeneration;
  /** @type {GithubSessionStatus|null} */
  let status;
  try { status = await invoke('github_session_retry'); }
  catch (e) { return flow === state.githubSignInGeneration ? 'unverified' : 'superseded'; }
  if (flow !== state.githubSignInGeneration) return 'superseded';
  if (status === null) return 'declined';
  if (status.connected && status.login) {
    githubPaintSignedIn(status.login, status);
    return 'signed-in';
  }
  githubRenderSaved(status.saved, false);
  return status.saved === 'unchecked' ? 'unverified' : 'unavailable';
}

// The connect screen's Try again.
async function githubTryAgainSavedSignIn() {
  if (await githubRetrySavedSignIn() === 'declined') {
    githubSetStatus('GitHub answered but did not confirm the saved sign-in, so trying again would not help. Connect to GitHub again.', true);
  }
}

function githubStopTimer() {
  if (liveConnect.githubTimer) clearInterval(liveConnect.githubTimer);
  liveConnect.githubTimer = null;
}

/** @param {string} id @param {boolean} on */
function githubShow(id, on) {
  const el = document.getElementById(id);
  if (el) el.hidden = !on;
}

/** @param {BoardSync} [signedOutStartup] */
function githubPaintIdle(signedOutStartup) {
  const sync = state.boardSync;
  const startup = sync?.startupProject;
  const retain = !signedOutStartup && sync && startup && boardSyncOwnsStartupProject(sync);
  if (retain) startup.signedOut = true;
  else if (sync !== signedOutStartup) boardSyncRetireStartupProject();
  usageInvalidatePullRequests();
  githubStopTimer();
  state.githubLogin = null;
  state.githubUserId = null;
  renderBoardSwitcher();
  githubShowNotice(null);
  githubShow('githubConnectBtn', true);
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('githubConnectBtn'));
  if (btn) btn.disabled = false;
  githubShow('githubCodeRow', false);
  githubShow('githubConnectedRow', false);
  githubCancelContinuation();
  githubShow('githubProjectRow', false);   // a Project can only be read under a sign-in
  state.githubRepositoryPicker.generation++;
  state.githubRepositoryPicker.repositories = [];
  state.githubRepositoryPicker.selected = [];
  const load = /** @type {HTMLButtonElement|null} */ (document.getElementById('githubRepositoryLoad'));
  if (load) { load.textContent = 'Load repository'; load.disabled = true; }
  githubShow('githubRepositoryRow', false);
  githubShow('githubRepositoryChoices', false);
  githubClearEstimate();
  liveHideProgress(GITHUB_REPOSITORY_SURFACE);
  if (retain) {
    const run = state.githubLoad.stagedRead;
    if (run?.startup?.sync === sync && run.phase === 'reading') {
      githubEndStagedRead(run, 'signed-out', null, GITHUB_STARTUP_PROJECT_SIGNED_OUT);
    } else if (liveSavedPullOnScreen()?.id === sync.id) {
      boardSyncReconnectStartupProject(sync, startup);
    }
  }
  renderGithubChip();
  if (state.usage.open && document.getElementById('usagePrLoad')) usagePaintPrStatus();
}

// The sources of the GitHub copies, which one sign-in reads and Disconnect deletes together.
/** @type {LiveSavedPullKey[]} */
const GITHUB_COPY_KEYS = ['github-project', 'github-repository'];

// GitHub logins ignore case. Repositories and Project copies without an ID are matched by login.
/** @param {string} login */
function githubAccount(login) {
  return { account: `@${login}`, accountKey: login.toLowerCase() };
}

/** @param {unknown} value @returns {string|null} */
function githubUserIdFrom(value) {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? value : null;
}

/** @param {Pick<LiveOfflineCopy, 'githubUserId'>} record */
function githubVerifiedProjectCopyMatches(record) {
  return record.githubUserId !== undefined && record.githubUserId === state.githubUserId;
}

/** @param {string} login @param {GithubSavedSignIn} saved @param {unknown} [userId] */
function githubPaintConnected(login, saved, userId) {
  githubStopTimer();
  // No list shown while no login was connected may stay once one is, and the generation bump drops a saved lookup still running.
  if (state.githubLogin === null) usageInvalidatePullRequests();
  state.githubLogin = login;
  state.githubUserId = githubUserIdFrom(userId);
  const startup = state.boardSync?.startupProject;
  if (startup && !githubVerifiedProjectCopyMatches(startup.record)) boardSyncRetireStartupProject();
  renderBoardSwitcher();
  renderBoardSync();
  liveWithdrawSavedPullOfOtherAccount(GITHUB_COPY_KEYS);
  deleteBoardCopiesOfOtherAccount(GITHUB_COPY_KEYS, githubAccount(login).accountKey, state.githubUserId).catch(e => liveSavedPullSetStatus('github-project',
    `Could not delete the copy another account saved on this device (${savedPullErrorName(e)}). It stays hidden while you are signed in; Disconnect deletes it.`));
  githubShow('githubConnectBtn', false);
  githubShow('githubCodeRow', false);
  githubShow('githubConnectedRow', true);
  githubShow('githubProjectRow', true);
  githubShow('githubRepositoryRow', true);
  const sentence = `Connected to GitHub as ${login}. Read-only.${saved === 'remembered' ? ' Sign-in saved securely.' : ''}`;
  for (const id of ['githubConnectedLine', 'githubChipLine']) {
    const line = document.getElementById(id);
    if (line) line.textContent = sentence;
  }
  githubRenderSaved(saved, true);
  renderGithubChip();
  if (state.usage.open && document.getElementById('usagePrLoad')) usagePaintPrStatus();
}

// Paint a sign-in Rust has just installed or still holds, and say so when it could not clear what another account saved.
/** @param {string} login @param {Pick<GithubConnected, 'saved'|'userId'|'savedDataKept'>} answer */
function githubPaintSignedIn(login, answer) {
  githubPaintConnected(login, answer.saved, answer.userId);
  if (answer.savedDataKept) {
    showError('Could not clear CI results and pull requests another GitHub account may have saved on this device. Any left stay hidden while you are signed in; Disconnect tries to delete them.');
  }
}

async function githubConnect() {
  const invoke = tauriInvoke();
  if (!invoke) return;
  boardSyncRetireStartupProject();
  const flow = ++state.githubSignInGeneration;
  usageInvalidatePullRequests();
  githubSetStatus('');
  // One begin at a time: the button is disabled while GitHub is asked for a code, and an answer
  // that arrives after Disconnect or a newer Connect moved the flow on paints nothing (Rust has
  // already refused to park it).
  const connectBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('githubConnectBtn'));
  if (connectBtn) connectBtn.disabled = true;
  let begin;
  try { begin = await invoke('github_device_begin'); }
  catch (e) {
    if (flow !== state.githubSignInGeneration) return;
    if (connectBtn) connectBtn.disabled = false;
    liveShowError(GITHUB_SURFACE, GITHUB_ERRORS, e);
    return;
  }
  if (flow !== state.githubSignInGeneration) return;
  if (connectBtn) connectBtn.disabled = false;
  githubShow('githubConnectBtn', false);
  githubShow('githubCodeRow', true);
  const codeEl = document.getElementById('githubUserCode');
  if (codeEl) codeEl.textContent = begin.userCode;
  /** @type {HTMLElement} */ (document.getElementById('githubCopyFeedback')).textContent = '';
  githubPaintCopyIcon(false);
  const hint = document.getElementById('githubCodeHint');
  if (hint) {
    hint.textContent = begin.browserOpened
      ? `GitHub opened in your browser. If it didn’t, go to ${begin.verificationUri} and enter the code.`
      : `Couldn’t open your browser. Go to ${begin.verificationUri} and enter the code.`;
  }
  githubStopTimer();
  const codeDeadline = Date.now() + Number(begin.expiresIn || 0) * 1000;
  const tick = () => {
    const left = Math.max(0, Math.ceil((codeDeadline - Date.now()) / 1000));
    const mm = String(Math.floor(left / 60)).padStart(2, '0');
    const ss = String(left % 60).padStart(2, '0');
    githubSetStatus(`Waiting for you to approve in the browser… (code expires in ${mm}:${ss})`);
  };
  tick();
  liveConnect.githubTimer = setInterval(tick, 1000);
  try {
    const c = await invoke('github_device_wait');
    if (flow !== state.githubSignInGeneration) return;
    githubPaintSignedIn(c.login, c);
    githubSetStatus('Connected.');
  } catch (e) {
    if (flow !== state.githubSignInGeneration) return;
    githubPaintIdle();
    liveShowError(GITHUB_SURFACE, GITHUB_ERRORS, e);
  }
}

// Copy the code on screen; clearing first makes a repeat "Copied" a fresh live-region announcement,
// and a copy that outlives its code paints nothing beside a newer one.
async function githubCopyCode() {
  const flow = state.githubSignInGeneration;
  const code = /** @type {HTMLElement} */ (document.getElementById('githubUserCode')).textContent;
  const feedback = /** @type {HTMLElement} */ (document.getElementById('githubCopyFeedback'));
  feedback.textContent = '';
  githubPaintCopyIcon(false);
  const ok = await writeToClipboard(code);
  if (flow !== state.githubSignInGeneration) return;
  feedback.textContent = ok ? 'Copied' : 'Couldn’t copy the code. Select it and copy it by hand.';
  githubPaintCopyIcon(ok);
}

// The check stays until the next copy attempt or a new code; no timer takes it back.
/** @param {boolean} copied */
function githubPaintCopyIcon(copied) {
  const btn = /** @type {HTMLButtonElement} */ (document.getElementById('githubCopyCodeBtn'));
  setHtml(btn, copied ? COPY_DONE_ICON : COPY_ICON);
  if (copied) btn.setAttribute('data-copied', 'true');
  else btn.removeAttribute('data-copied');
}

async function githubCancel() {
  const invoke = tauriInvoke();
  if (!invoke) return;
  try { await invoke('github_cancel'); } catch (e) { /* the wait's own rejection paints the outcome */ }
}

// A check speaks for the sign-in it started under: once Disconnect or a newer Connect has moved
// the flow on, its answer (Rust refuses it with not-connected) paints nothing over the new one.
async function githubCheck() {
  const invoke = tauriInvoke();
  if (!invoke) return;
  const flow = state.githubSignInGeneration;
  try {
    const c = await invoke('github_check');
    if (flow !== state.githubSignInGeneration) return;
    githubPaintConnected(c.login, c.saved, c.userId);
    githubSetStatus('Sign-in is valid.');
  } catch (e) {
    if (flow !== state.githubSignInGeneration) return;
    if (liveSignedOut(e)) githubPaintIdle();
    liveShowError(GITHUB_SURFACE, GITHUB_ERRORS, e);
  }
}

/** @type {Record<GithubUnremovedFile, string>} */
const GITHUB_UNREMOVED_FILES = {
  ci_cache: 'Could not delete the CI results file an earlier version left on this device. “Clearing your data” in Flowgauge’s privacy guide says how to remove saved data yourself.',
  usage_list: 'Could not delete the pull request list file an earlier version left on this device. “Clearing your data” in Flowgauge’s privacy guide says how to remove saved data yourself.',
  database_busy: 'Could not clear the CI results and pull request list saved on this device, because another program is using them. Close any program that has desktop.sqlite3 open.',
  database_unreadable: 'Could not clear the CI results and pull request list saved on this device, because Flowgauge couldn’t open them. “Clearing your data” in Flowgauge’s privacy guide says how to remove saved data yourself.',
};
const GITHUB_UNREMOVED_UNREPORTED = 'Could not confirm that the CI results and pull request list saved on this device were deleted.';

// Disconnect drops the sign-in in Rust and answers whether the saved sign-in is gone and which saved data it could
// not remove; only a confirmed drop paints the card idle, and the notice states the saved answer (a failed clear
// carries a retry that runs Disconnect again). A rejection (the process did not answer) leaves the connected row up
// and says so, never a false "Disconnected" over a sign-in still held. Whatever this device kept follows either
// sentence, never replaces it.
async function githubDisconnect() {
  // Disconnect ends the sign-in the saved Project and repository copies were read under, so every one goes with it,
  // whatever the native answer.
  state.liveOfflineCopies['github-project'] = null;
  boardSyncRetireStartupProject();
  liveRenderSavedPullOffer('github-project');
  // One sign-in reads both, so Disconnect forgets the remembered Project and repositories together.
  liveForgetRestore(GITHUB_SOURCE.restoreKey, GITHUB_REPOSITORY_SOURCE.restoreKey);
  const copyKept = liveDeleteCopiesOnDisconnect(GITHUB_COPY_KEYS);
  const invoke = tauriInvoke();
  if (!invoke) return;
  state.githubSignInGeneration++;
  usageInvalidatePullRequests();
  let answer;
  try { answer = await invoke('github_disconnect'); }
  catch (e) {
    githubSetStatus([`Couldn’t disconnect: ${liveFailureText(GITHUB_ERRORS, e)}`, ...await copyKept].join(' '), true);
    return;
  }
  const kept = [...await copyKept,
    ...(answer.unremoved === null ? [GITHUB_UNREMOVED_UNREPORTED] : answer.unremoved.map(file => GITHUB_UNREMOVED_FILES[file]))];
  githubPaintIdle();
  githubRenderSaved(answer.saved, false);
  githubSetStatus(['Disconnected. To also revoke the token, use GitHub Settings → Applications → Authorized GitHub Apps.', ...kept,
    ...(kept.length ? ['Connect again and press Disconnect to retry.'] : [])].join(' '), kept.length > 0);
}

// ── GITHUB PROJECT LOAD — the whole Project, or none of it ─────────────────────────
// The ORDER is the contract: the read is fetched, adapted and validated to completion BEFORE
// the dataset is touched, and there is no await after the last fence. A refused, cancelled or
// superseded load therefore has nothing to undo — the dashboard it was asked to replace, its
// filters and its source context are exactly what they were.
//
// Two fences, both shared with the Jira, CSV and snapshot paths:
//   • withLiveLoadGuard        — one load at a time; a second Load click is refused outright.
//   • state.loadGeneration          — a different dataset committing (a CSV import, a snapshot
//                                restore, a live Jira pull, an eject) moves it on, so an
//                                answer arriving afterwards is discarded rather than landing
//                                behind what the user is now looking at.
// state.githubLoad.generation is the stamp the scheduled CI retry checks, moved by a new load
// and by an eject.
const GITHUB_EXCLUSION_LABELS = new Map([
  ['redacted', 'Cards this sign-in cannot see'],
  ['pullRequests', 'Pull requests'],
  ['drafts', 'Draft cards'],
  ['unsupported', 'Items of another kind'],
]);
// Looked up by whatever phase a tick carries, the opening null tick included.
const GITHUB_PROGRESS_PHASES = /** @type {ReadonlyMap<unknown, {reading: string, done: string, next: string}>} */ (new Map([
  ['fields', { reading: 'Reading the Project’s fields', done: 'Fields read', next: 'Reading the Project’s items' }],
  ['items', { reading: 'Reading the Project’s items', done: 'Items read', next: 'Reading each card’s Status history' }],
  ['details', { reading: 'Reading each card’s Status history', done: 'Status history read', next: 'Opening the dashboard' }],
]));
const GITHUB_PROJECT_READING = 'Reading the Project’s cards and Status history. The dashboard opens when they are read; '
  + 'merged pull requests, pull request reviews, deployments and CI results follow, for the cards that show them.';
// Eject on a Project returns to the GitHub chooser, so the copy says Project, not "start over".
const GITHUB_EJECT_COPY = { title: 'Eject this Project — load a different Project or source', label: 'Eject Project — pick a different Project or source' };

// The four exclusion classes with their counts, the zero ones included: the only record of
// what a Project held that Flowgauge cannot use, because the excluded items have no rows for
// anything downstream to re-derive them from.
/** @param {GithubProjectSource['exclusions']} exclusions */
function githubRenderExclusions(exclusions) {
  const list = document.getElementById('githubProjectCounts');
  if (!list) return;
  list.replaceChildren(...exclusions.map(e => {
    const li = document.createElement('li');
    li.textContent = `${GITHUB_EXCLUSION_LABELS.get(e.kind)}: ${e.count}`;
    return li;
  }));
  list.hidden = false;
}

/** @satisfies {LiveSource<GithubProjectRequest, GithubProjectRead, GithubProjectProgress, GithubContinuationLookup, GithubRestoreRecord>} */
const GITHUB_SOURCE = {
  restoreKey: /** @type {const} */ ('github-project'),
  // One streamed tick. Counts and a phase only — nothing from the Project itself — and NEVER into
  // #githubConnectStatus, which is the polite live region a large Project would flood.
  /** @param {GithubProjectProgress|null} tick */
  progress(tick) {
    const phase = GITHUB_PROGRESS_PHASES.get(tick && tick.phase);
    const reading = phase ? phase.reading : 'Reading the Project';
    const total = Math.max(0, (tick && tick.total) || 0);
    const loaded = Math.min(Math.max(0, (tick && tick.loaded) || 0), total || Infinity);
    // At its total a phase's own count says nothing of the wait that follows, so the bar names the next phase
    // instead of claiming a share.
    if (phase && total > 0 && loaded === total) return { pct: null, text: `${phase.done}: ${total} of ${total}. ${phase.next}…` };
    if (total > 0) return { pct: Math.round((loaded / total) * 100), text: `${reading}… ${loaded} of ${total}` };
    return { pct: null, text: `${reading}…` };
  },
  cancelRead() {
    const invoke = tauriInvoke();
    return invoke ? invoke('github_project_cancel') : undefined;
  },
  copy: {
    reading: () => GITHUB_PROJECT_READING,
    cancelled: 'Project load cancelled.',
    discarded: 'Project load discarded: a different dataset was loaded.',
  },
  ejectCopy: GITHUB_EJECT_COPY,
  ejectAbandonsLoad: true,
  // A plain function, deliberately NOT async: it returns the transport's own promise, so the
  // checks and the commit run in the same turn as the answer. The opening tick gives the bar
  // its spoken text from the first instant.
  /** @param {GithubProjectRequest} request @param {(tick: GithubProjectProgress|null) => void} onTick */
  read(request, onTick) {
    onTick(null);
    // The same Tauri Channel the Jira pull builds; null only under a Channel-less test stub.
    /** @type {LiveChannel<GithubProjectProgress>|null} */
    const onProgress = makeLiveProgressChannel();
    if (onProgress) onProgress.onmessage = onTick;
    return /** @type {TauriInvoke} */ (tauriInvoke())('github_project_fetch', { projectRef: request.projectRef, onProgress });
  },
  /** @param {{projectRef: string}} request @param {GithubProjectRead} answer @returns {GithubContinuationLookup|Promise<GithubContinuationLookup>} */
  localRead(request, answer) {
    return githubIsId(answer?.projectId) ? loadGithubContinuation(answer.projectId) : { kind: 'absent' };
  },
  /** @param {GithubProjectRead} answer @param {GithubProjectRequest} request @param {boolean} dock @param {GithubContinuationLookup} local */
  map(answer, request, dock, local) {
    if (local?.kind === 'invalid') return { refusal: local.reason };
    const active = state.githubProject?.continuation?.attachment;
    const attachment = local?.kind === 'valid' ? local.attachment
      : active?.target.projectId === answer?.projectId ? active : undefined;
    const snapshot = githubProjectToSnapshot(answer, attachment);
    // Both refusals KEEP the dashboard in hand: an envelope we cannot read is no evidence
    // about the board, and a Project with nothing supported is its four counts, not an empty
    // dashboard that would read as a board with no work on it.
    if (snapshot.outcome !== 'ok') {
      return { refusal: snapshot.reason, refused: () => { if (snapshot.githubProject) githubRenderExclusions(snapshot.githubProject.exclusions); } };
    }
    const project = /** @type {GithubProjectSource} */ (snapshot.githubProject);
    const label = project.title.trim() || `Project ${project.number}`;
    const unreadable = `Couldn’t read the issues in ${label} — kept the current dataset. Load it again, or check the Project in GitHub.`;
    const startup = request?.startup?.sync?.startupProject;
    return {
      dataset: {
        rawRows: snapshot.rawRows,
        columns: snapshot.columns,
        liveBoardConfig: null,   // no board config to seed the workflow from (the API≠CSV boundary)
        githubProject: project,
        liveActive: false,       // not a live Jira board — its refresh/eject chip stays away
        csvParseErrors: [],      // a Project read carries no Papa errors
        currentCsvText: null,    // Project data is session-only, and a re-save takes the live branch
        currentCsvName: label,
      },
      name: label,
      statsPrefix: startup ? boardSyncProjectStamp(startup.record.pulledAt, true) : undefined,
      statsSuffix: '',
      unreadable,
      unusable: unreadable,
      committed: trackReload => githubStartProjectRead(request, trackReload),
    };
  },
  // A copy of each finished Project read kept on this device, shown when a read cannot reach GitHub.
  savedPull: {
    key: /** @type {const} */ ('github-project'),
    /** @param {{projectRef: string}} request */
    identity: request => request.projectRef,
    /** @param {Partial<GithubRestoreRecord>|null} record @returns {string|null} */
    restoredIdentity: record => GITHUB_SOURCE.restoreRequest(record)?.projectRef ?? null,
    // The card read has no partial answer: one that loses its connection rejects.
    answerUnreachable: () => false,
    currentAccountKey: () => state.githubLogin ? githubAccount(state.githubLogin).accountKey : null,
  },
  // A reload or restart reads the Project on screen again.
  /** @param {{projectRef: string}} request @returns {GithubRestoreRecord} */
  restoreRecord(request) {
    return { source: 'github-project', projectRef: request.projectRef };
  },
  /** @param {Partial<GithubRestoreRecord>|null} record */
  restoreRequest(record) {
    return record && record.source === 'github-project' && typeof record.projectRef === 'string' && record.projectRef
      ? { projectRef: record.projectRef } : null;
  },
  backToChooser() {
    githubStagedReadRetire();
    state.githubLoad.generation++;
    githubClearCiRetry();
    pickConnectSource('githubConnectPanel');
    githubSetStatus('');
    document.getElementById('githubProjectUrl')?.focus();
  },
};

// The identity of a repository copy: its repositories' installation and repository ids, sorted, so one selection is one
// copy whatever order it was chosen in.
/** @param {readonly GithubRepositoryRef[]} refs */
function githubRepositoryCopyIdentity(refs) {
  return refs.map(ref => `${ref.installationId}:${ref.repositoryId}`).sort().join(',');
}

// A single-repository answer maps without its request; a combined one needs the request it was read for.
/** @overload @param {GithubRepositoryRead} answer @returns {LiveMappedLoad} */
/** @overload @param {GithubRepositoriesRead|GithubRepositoryRead} answer @param {GithubRepositoryRequest} request @returns {LiveMappedLoad} */
/** @param {GithubRepositoriesRead|GithubRepositoryRead} answer @param {GithubRepositoryRequest} [request] @returns {LiveMappedLoad} */
function githubRepositoryMap(answer, request) {
  const combined = !!request?.repositories;
  if (combined) {
    if (!Array.isArray(answer?.reads) || answer.reads.length !== request.repositories.length
      || answer.reads.some((read, index) => read?.repository?.installationId !== request.repositories[index].installationId
        || read?.repository?.id !== request.repositories[index].repositoryId)) {
      return { refusal: 'GitHub returned different repositories from the selected repositories. Choose repository again. Your current dataset is unchanged.' };
    }
  } else if (request && (answer?.repository?.installationId !== request.installationId || answer?.repository?.id !== request.repositoryId)) {
    return { refusal: 'GitHub returned a different repository from the selected repository. Choose repository again. Your current dataset is unchanged.' };
  }
  const snapshot = combined ? githubRepositoriesToSnapshot(answer) : githubRepositoryToSnapshot(answer);
  if (snapshot.outcome !== 'ok') return { refusal: snapshot.reason };
  const name = combined
    ? `GitHub repositories · ${githubRepositoryMembers(/** @type {GithubRepositoriesSource} */ (snapshot.githubRepository)).map(member => member.nameWithOwner).join(', ')}`
    : `GitHub repository · ${/** @type {GithubSingleRepositorySource} */ (snapshot.githubRepository).nameWithOwner}`;
  const unreadable = 'Could not read the repository issues. Load the repository again. Your current dataset is unchanged.';
  return {
    dataset: { rawRows: snapshot.rawRows, columns: snapshot.columns, githubRepository: snapshot.githubRepository,
      githubProject: null, liveBoardConfig: null, liveActive: false, csvParseErrors: [],
      currentCsvText: null, currentCsvName: name },
    name, statsSuffix: '', unreadable, unusable: unreadable,
    committed: githubStartRepositoryRead,   // before the first paint, so it already says still reading
  };
}

/** @satisfies {LiveSource<GithubRepositoryRequest, GithubRepositoriesRead|GithubRepositoryRead, GithubProjectProgress, unknown, GithubRepositoryRestoreRecord>} */
const GITHUB_REPOSITORY_SOURCE = {
  signInGeneration: () => state.githubSignInGeneration,
  restoreKey: /** @type {const} */ ('github-repository'),
  /** @param {GithubProjectProgress|null} tick */
  progress(tick) {
    const total = Math.max(0, (tick && tick.total) || 0);
    const loaded = Math.min(Math.max(0, (tick && tick.loaded) || 0), total || Infinity);
    return total > 0
      ? { pct: Math.round((loaded / total) * 100), text: `Reading repository issues… ${loaded} of ${total}` }
      : { pct: null, text: 'Reading repository issues…' };
  },
  cancelRead: GITHUB_SOURCE.cancelRead,
  copy: {
    reading: () => 'Reading repository issues…',
    cancelled: 'Repository load cancelled.',
    discarded: 'Repository load discarded because the repository selection, sign-in or shown dataset changed.',
  },
  ejectCopy: { title: 'Choose a different repository or source', label: 'Choose a different repository or source' },
  ejectAbandonsLoad: true,
  // Only the issue read: merged pull requests, reviews and deployments, and CI results are read after the
  // dashboard shows, by the run the commit starts.
  /** @param {GithubRepositoryRequest} request @param {(tick: GithubProjectProgress|null) => void} onTick */
  read(request, onTick) {
    state.githubLoad.generation++;
    githubClearCiRetry();
    onTick(null);
    /** @type {LiveChannel<GithubProjectProgress>|null} */
    const onProgress = makeLiveProgressChannel();
    if (onProgress) onProgress.onmessage = onTick;
    return request.repositories
      ? /** @type {TauriInvoke} */ (tauriInvoke())('github_repositories_fetch', { repositories: request.repositories, onProgress })
      : /** @type {TauriInvoke} */ (tauriInvoke())('github_repository_fetch', {
        installationId: request.installationId, repositoryId: request.repositoryId, onProgress,
      });
  },
  map: githubRepositoryMap,
  // A copy of each finished repository read kept on this device, shown when a read cannot reach GitHub.
  savedPull: {
    key: /** @type {const} */ ('github-repository'),
    /** @param {GithubRepositoryRequest} request */
    identity: request => githubRepositoryCopyIdentity(request.repositories ?? [request]),
    /** @param {Partial<GithubRepositoryRestoreRecord>|null} record @returns {string|null} */
    restoredIdentity(record) {
      const request = GITHUB_REPOSITORY_SOURCE.restoreRequest(record);
      return request && this.identity(request);
    },
    // The issue read has no partial answer: one that loses its connection rejects.
    answerUnreachable: () => false,
    currentAccountKey: GITHUB_SOURCE.savedPull.currentAccountKey,
  },
  // A reload or restart reads the repositories on screen again, through the installations they were read through.
  // Called after the commit, so the members are this load's, in request order.
  /** @returns {GithubRepositoryRestoreRecord} */
  restoreRecord() {
    return { repositories: githubRepositoryMembers(/** @type {GithubRepositorySource} */ (state.githubRepository)).map(member =>
      ({ installationId: member.installationId, repositoryId: member.id, nameWithOwner: member.nameWithOwner })) };
  },
  // 1 to 100 distinct repositories, each named by a positive installation id, a repository id and its name.
  /** @param {Partial<GithubRepositoryRestoreRecord>|null} record @returns {GithubRepositoryRequest|null} */
  restoreRequest(record) {
    const entries = record?.repositories;
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 100) return null;
    if (!entries.every(entry => entry && Number.isSafeInteger(entry.installationId)
      && entry.installationId > 0 && typeof entry.repositoryId === 'string' && entry.repositoryId
      && typeof entry.nameWithOwner === 'string' && entry.nameWithOwner)) return null;
    if (new Set(entries.map(entry => `${entry.installationId}:${entry.repositoryId}`)).size !== entries.length) return null;
    const refs = entries.map(({ installationId, repositoryId }) => ({ installationId, repositoryId }));
    return refs.length === 1 ? refs[0] : { repositories: refs };
  },
  backToChooser() {
    githubStagedReadRetire();
    state.githubLoad.generation++;
    state.githubRepositoryPicker.generation++;
    githubClearCiRetry();
    pickConnectSource('githubConnectPanel');
    githubSetStatus('');
    document.getElementById(state.githubLogin ? 'githubChooseRepository' : 'githubConnectBtn')?.focus();
  },
};

const GITHUB_REPOSITORY_SURFACE = {
  wrap: 'githubRepositoryProgress', bar: 'githubRepositoryProgressBar', fill: 'githubRepositoryProgressFill',
  count: 'githubRepositoryProgressCount', cancel: 'githubRepositoryCancel', status: 'githubConnectStatus',
  statusMirror: 'githubChipStatus', refocus: ['githubRepositorySelect', 'githubChooseRepository'], dock: false,
};

// The wording of a repository read's rejection, by its failure kind. The sign-in, rate-limit and GitHub
// answer kinds reuse GITHUB_ERRORS; kinds not listed get the floor.
const GITHUB_REPOSITORY_ERRORS = {
  kinds: new Map(/** @type {LiveWordingEntries} */ ([
    ['repository-inventory-incomplete', 'The repository inventory is incomplete.'],
    ['repository-read-cap', 'The combined read reached its limit of 100 GitHub requests. Select fewer repositories and load again.'],
    ['repository-budget-unreadable', 'GitHub’s remaining request budget could not be checked. Try the load again later.'],
    ['inconsistent-inventory', 'The repository changed during the read. Load the repository again.'],
    ['repository-issues-disabled', 'Issues are disabled in this repository. Choose another repository.'],
    ...['repository-unreadable', 'project-unreadable', 'forbidden'].map(kind => [kind, 'GitHub refused access to the repository. Check the app’s installation and your access in GitHub.']),
    ...['auth-expired', 'auth-lapsed', 'auth-revoked', 'not-connected', 'rate-limited', 'bad-json', 'http-status', 'query-error', 'bad-page'].map(kind => [kind, (/** @type {LiveFailure} */ failure) => liveFailureText(GITHUB_ERRORS, failure)]),
  ])),
  floor: 'Could not read the repository. Check your connection and access in GitHub.',
};

/** @param {unknown} failure @param {boolean} inventory @param {readonly Pick<UsageRepositoryChoice, 'nameWithOwner'>[]} [repositories] */
function githubRepositoryShowError(failure, inventory, repositories) {
  if (repositories && repositories.length > 1) {
    // A combined read names the repository it stopped on beside its kind: `repositoryIndex`, null when
    // no one repository is to blame. A failure without one, or naming a repository outside the
    // selection, is not Rust's and reads as the floor.
    const valid = failure && typeof failure === 'object' && !Array.isArray(failure)
      && Object.hasOwn(failure, 'repositoryIndex') && typeof /** @type {LiveFailure} */ (failure).kind === 'string'
      && /** @type {string} */ (/** @type {LiveFailure} */ (failure).kind).trim()
      && (/** @type {LiveFailure} */ (failure).repositoryIndex === null || (Number.isSafeInteger(/** @type {LiveFailure} */ (failure).repositoryIndex)
        && /** @type {number} */ (/** @type {LiveFailure} */ (failure).repositoryIndex) >= 0
        && /** @type {number} */ (/** @type {LiveFailure} */ (failure).repositoryIndex) < repositories.length));
    const read = valid ? failure : null;
    // `valid` checked repositoryIndex: null, or a safe index into the selection.
    const failedIndex = valid ? /** @type {number|null} */ (/** @type {LiveFailure} */ (failure).repositoryIndex) : null;
    if (liveSignedOut(read)) githubPaintIdle();
    const reason = liveFailureText(GITHUB_REPOSITORY_ERRORS, read);
    const lines = failedIndex === null ? [reason] : [`${repositories[failedIndex].nameWithOwner}: ${reason}`];
    if (failedIndex === null) {
      lines.push('No selected repository was loaded.');
    } else {
      repositories.slice(failedIndex + 1).forEach(repository => {
        lines.push(`${repository.nameWithOwner}: Not read because the combined load stopped.`);
      });
    }
    const sentence = `${lines.join(' ')} Your current dataset is unchanged. Load the repositories to try again.`;
    liveSetStatus(GITHUB_REPOSITORY_SURFACE, sentence, true);
    return sentence;
  }
  if (liveSignedOut(failure)) githubPaintIdle();
  const retry = inventory ? 'Choose repository to try again.' : 'Load repository to try again.';
  const sentence = `${liveFailureText(GITHUB_REPOSITORY_ERRORS, failure)} ${retry} Your current dataset is unchanged.`;
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, sentence, true);
  return sentence;
}

async function githubChooseRepository() {
  const invoke = tauriInvoke();
  if (!invoke) return;
  await githubWithLoadGuard(async () => {
    state.githubLoad.generation++;
    githubClearCiRetry();
    const generation = ++state.githubRepositoryPicker.generation;
    const currentLoad = liveCurrentLoad(GITHUB_REPOSITORY_SOURCE);
    const isCurrent = () => currentLoad() && generation === state.githubRepositoryPicker.generation;
    state.githubRepositoryPicker.repositories = [];
    state.githubRepositoryPicker.selected = [];
    const load = /** @type {HTMLButtonElement} */ (document.getElementById('githubRepositoryLoad'));
    load.textContent = 'Load repository';
    load.disabled = true;
    state.githubLoad.busy = true;
    githubShow('githubRepositoryChoices', false);
    githubClearEstimate();
    const button = /** @type {HTMLButtonElement} */ (document.getElementById('githubChooseRepository'));
    button.disabled = true;
    liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'Reading granted repositories…');
    liveShowProgress(GITHUB_REPOSITORY_SURFACE, 'Reading granted repositories…');
    try {
      /** @type {LiveChannel<GithubProjectProgress>|null} */
      const onProgress = makeLiveProgressChannel();
      if (onProgress) onProgress.onmessage = tick => {
        if (isCurrent()) liveRenderProgress({ pct: null,
          text: `Reading granted repositories… ${Math.max(0, tick?.loaded || 0)} found` }, GITHUB_REPOSITORY_SURFACE);
      };
      const repositories = await invoke('github_repositories', { onProgress });
      if (!isCurrent()) return;
      if (state.liveCancelRequested) {
        liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'Repository selection cancelled.');
        return;
      }
      const identities = new Set();
      if (!Array.isArray(repositories) || repositories.some(repository => {
        if (!githubRepositoryChoiceValid(repository)) return true;
        const identity = `${repository.installationId}:${repository.id}`;
        if (identities.has(identity)) return true;
        identities.add(identity);
        return false;
      })) {
        liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'GitHub returned an unreadable repository inventory. Choose repository to try again. Your current dataset is unchanged.', true);
        return;
      }
      if (!repositories.length) {
        liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'No granted repositories are available. Check the app’s installation and your access in GitHub, then choose repository again. Your current dataset is unchanged.', true);
        return;
      }
      state.githubRepositoryPicker.repositories = repositories.map(({ installationId, id, nameWithOwner, isPrivate, isArchived, hasIssues }) =>
        ({ installationId, id, nameWithOwner, isPrivate, isArchived, hasIssues }));
      // The repositories loaded last are selected again, matched by installation and repository.
      const remembered = GITHUB_REPOSITORY_SOURCE.restoreRequest(liveReadRestore(GITHUB_REPOSITORY_SOURCE.restoreKey));
      const rememberedRefs = remembered ? remembered.repositories ?? [remembered] : [];
      const select = /** @type {HTMLSelectElement} */ (document.getElementById('githubRepositorySelect'));
      select.replaceChildren(...repositories.map((repository, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        const duplicate = repositories.some(other => other !== repository && other.id === repository.id);
        option.textContent = repository.nameWithOwner + (repository.isPrivate ? ' · Private' : '')
          + (repository.isArchived ? ' · Archived' : '') + (duplicate ? ` · Installation ${repository.installationId}` : '');
        option.selected = rememberedRefs.some(ref => ref.installationId === repository.installationId && ref.repositoryId === repository.id);
        return option;
      }));
      if (select.selectedOptions.length) githubReadRepositorySelection();
      else select.selectedIndex = -1;
      githubShow('githubRepositoryChoices', true);
      liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'Choose one or more repositories, then load them.');
      select.focus();
    } catch (failure) {
      if (!isCurrent()) return;
      if (state.liveCancelRequested || /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'cancelled') {
        liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'Repository selection cancelled.');
      } else {
        githubRepositoryShowError(failure, true);
      }
    } finally {
      state.githubLoad.busy = false;
      button.disabled = false;
      liveHideProgress(GITHUB_REPOSITORY_SURFACE);
      if (isCurrent() && /** @type {HTMLElement} */ (document.getElementById('githubRepositoryChoices')).hidden) button.focus();
    }
  });
}

// Takes the picker's selected options as the repositories Load reads, and words Load for them.
function githubReadRepositorySelection() {
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('githubRepositorySelect'));
  state.githubRepositoryPicker.selected = [...select.selectedOptions].map(option => {
    const repository = state.githubRepositoryPicker.repositories[Number(option.value)];
    return { installationId: repository.installationId, repositoryId: repository.id };
  });
  const count = state.githubRepositoryPicker.selected.length;
  const load = /** @type {HTMLButtonElement} */ (document.getElementById('githubRepositoryLoad'));
  load.disabled = count === 0;
  load.textContent = count > 1 ? `Load ${count} repositories` : 'Load repository';
}

async function githubLoadRepository() {
  if (!tauriInvoke()) return;
  // Each selected ref was taken from the listed repositories, and a new listing clears the selection.
  const repositories = Object.freeze(state.githubRepositoryPicker.selected.map(ref => Object.freeze({
    .../** @type {UsageRepositoryChoice} */ (state.githubRepositoryPicker.repositories.find(repository => repository.installationId === ref.installationId && repository.id === ref.repositoryId)),
  })));
  if (!repositories.length) return;
  if (repositories.length > 100) {
    liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'Choose at most 100 repositories. Deselect some repositories and load again. Your current dataset is unchanged.', true);
    return;
  }
  const disabled = repositories.filter(repository => !repository.hasIssues);
  if (disabled.length) {
    liveSetStatus(GITHUB_REPOSITORY_SURFACE, `Issues are disabled in ${disabled.map(repository => repository.nameWithOwner).join(', ')}. Choose another repository. Your current dataset is unchanged.`, true);
    return;
  }
  const duplicates = repositories.filter((repository, index) => repositories.findIndex(other => other.id === repository.id) !== index);
  if (duplicates.length) {
    liveSetStatus(GITHUB_REPOSITORY_SURFACE, `${duplicates.map(repository => repository.nameWithOwner).join(', ')} is selected through more than one installation. Choose one installation for each repository. Your current dataset is unchanged.`, true);
    return;
  }
  const refs = Object.freeze(repositories.map(repository => Object.freeze({ installationId: repository.installationId, repositoryId: repository.id })));
  const request = repositories.length === 1 ? refs[0] : { repositories: refs };
  await githubWithLoadGuard(async () => {
    const checked = await githubCheckRepositorySize(repositories, refs);
    if (!checked) return;
    if (checked.estimate?.fits && !checked.estimate.big) await githubStartRepositoryLoad(repositories, request);
    else githubShowEstimate(checked, repositories, request);
  });
}

// The load itself, run inside the load guard once the size check lets it start, at start for the
// repositories loaded last, or from Boards. The repository names give a combined-read refusal its context.
/**
 * @param {readonly Pick<UsageRepositoryChoice, 'nameWithOwner'>[]} repositories @param {GithubRepositoryRequest} request
 * @param {SavedBoardReloadMode|null} [mode] @param {LiveBoardStartup} [startup] @returns {Promise<SavedBoardReloadOutcome>}
 */
async function githubStartRepositoryLoad(repositories, request, mode = null, startup) {
  const generation = state.githubRepositoryPicker.generation;
  const currentLoad = liveCurrentLoad(GITHUB_REPOSITORY_SOURCE);
  const isCurrent = () => currentLoad() && generation === state.githubRepositoryPicker.generation && (!startup || startup.current());
  state.githubLoad.busy = true;
  const started = performance.now();
  let committed = false;
  let settled = 'not-committed';
  try {
    const result = await liveIngestOutcome(GITHUB_REPOSITORY_SOURCE, request, GITHUB_REPOSITORY_SURFACE, isCurrent, true, mode, true, startup);
    committed = liveLoadCommitted(result);
    return result;
  } catch (failure) {
    settled = 'failed';
    if (!isCurrent()) return { kind: 'superseded' };
    liveNoteStartupFailure(startup, 'github-repository', failure);
    return { kind: 'refused', sentence: githubRepositoryShowError(failure, false, repositories) };
  } finally {
    state.githubLoad.busy = false;
    reportLoadTiming('github_load_report', { kind: 'repository',
      outcome: committed ? 'committed' : githubLoadOutcome(isCurrent, settled),
      totalMs: Math.round(performance.now() - started) });
  }
}

// The size check's answer when every figure is a whole count, each range is ordered and it describes exactly
// the repositories asked about; else null. The page words the answer and decides nothing from it.
/** @param {unknown} answer @param {number} count @returns {GithubRepositoryEstimate|null} */
function githubRepositoryEstimateFrom(answer, count) {
  const whole = (/** @type {unknown} */ n) => Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0;
  // Each read below follows the exact-key check, and the order check follows the whole-count check of both ends.
  const range = (/** @type {unknown} */ value, /** @type {string[]} */ keys) => githubHasExactKeys(value, keys)
    && keys.every(key => whole(/** @type {Record<string, unknown>} */ (value)[key]))
    && /** @type {GithubRange} */ (value).low <= /** @type {GithubRange} */ (value).high;
  return githubHasExactKeys(answer, ['issues', 'mergedPullRequests', 'repositories', 'probeRequests', 'stageOneRequests', 'fits', 'big',
    'firstSeconds', 'seconds', 'core', 'graphql'])
    && ['issues', 'mergedPullRequests', 'probeRequests', 'stageOneRequests'].every(key => whole(/** @type {Record<string, unknown>} */ (answer)[key]))
    && /** @type {Record<string, unknown>} */ (answer).repositories === count
    && typeof /** @type {Record<string, unknown>} */ (answer).fits === 'boolean' && typeof /** @type {Record<string, unknown>} */ (answer).big === 'boolean'
    && range(/** @type {Record<string, unknown>} */ (answer).firstSeconds, ['low', 'high'])
    && range(/** @type {Record<string, unknown>} */ (answer).seconds, ['low', 'high'])
    && range(/** @type {Record<string, unknown>} */ (answer).core, ['low', 'high', 'remaining', 'reset'])
    && range(/** @type {Record<string, unknown>} */ (answer).graphql, ['low', 'high', 'remaining', 'reset'])
    ? /** @type {GithubRepositoryEstimate} */ (answer) : null;
}

const GITHUB_ESTIMATE_UNREADABLE = 'The size check returned an answer Flowgauge cannot read.';

// Asks Rust how long the load could take and what it could spend, before anything is read. Resolves
// {estimate} for an answer the page can read, {reason} for a size that cannot be known, and null once the
// check is over without a verdict: cancelled, discarded, or a sign-in that ended (already worded). The check
// holds no read slot, so Cancel only discards its answer and never stops an earlier load's CI read.
/**
 * @param {readonly UsageRepositoryChoice[]} repositories @param {readonly GithubRepositoryRef[]} refs
 * @returns {Promise<GithubSizeChecked|null>}
 */
async function githubCheckRepositorySize(repositories, refs) {
  const isCurrent = liveCurrentLoad(GITHUB_REPOSITORY_SOURCE);
  const generation = state.githubRepositoryPicker.generation;
  const signIn = state.githubSignInGeneration;
  const check = { cancel: /** @type {((value?: undefined) => void)|null} */ (null) };
  /** @type {Promise<undefined>} */
  const cancelled = new Promise(resolve => { check.cancel = resolve; });
  liveConnect.githubSizeCheck = /** @type {GithubSizeCheck} */ (check);   // the executor above ran synchronously and set cancel
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'Checking the size of this load…');
  liveShowProgress(GITHUB_REPOSITORY_SURFACE, 'Checking the size of this load…');
  let outcome;
  try {
    outcome = await Promise.race([
      /** @type {TauriInvoke} */ (tauriInvoke())('github_repository_estimate', { repositories: refs }).then(answer => ({ answer }), (/** @type {unknown} */ failure) => ({ failure })),
      cancelled,
    ]);
  } finally {
    if (liveConnect.githubSizeCheck === check) {
      liveConnect.githubSizeCheck = null;
      liveHideProgress(GITHUB_REPOSITORY_SURFACE);
    }
  }
  if (!outcome) return null;
  if (!isCurrent() || generation !== state.githubRepositoryPicker.generation) {
    if (signIn === state.githubSignInGeneration) liveSetStatus(GITHUB_REPOSITORY_SURFACE, GITHUB_REPOSITORY_SOURCE.copy.discarded);
    return null;
  }
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, '');
  if ('answer' in outcome) {
    const estimate = githubRepositoryEstimateFrom(outcome.answer, refs.length);
    return estimate ? { estimate } : { reason: GITHUB_ESTIMATE_UNREADABLE };
  }
  if (liveSignedOut(outcome.failure)) {
    githubRepositoryShowError(outcome.failure, false, repositories);
    return null;
  }
  const reason = liveFailureText(GITHUB_REPOSITORY_ERRORS, outcome.failure);
  const index = /** @type {LiveFailure|null|undefined} */ (outcome.failure)?.repositoryIndex;
  return { reason: repositories.length > 1 && Number.isSafeInteger(index) && /** @type {number} */ (index) >= 0 && /** @type {number} */ (index) < repositories.length
    ? `${repositories[/** @type {number} */ (index)].nameWithOwner}: ${reason}` : reason };
}

// Its one caller runs it only while a size check is in flight.
function githubCancelSizeCheck() {
  const check = /** @type {GithubSizeCheck} */ (liveConnect.githubSizeCheck);
  liveConnect.githubSizeCheck = null;
  liveHideProgress(GITHUB_REPOSITORY_SURFACE);
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, GITHUB_REPOSITORY_SOURCE.copy.cancelled);
  /** @type {HTMLButtonElement} */ (document.getElementById('githubRepositoryLoad')).focus();
  check.cancel();
}

// "under a minute", "about 4 minutes" or "1 to 57 minutes" from a range of whole seconds.
/** @param {{low: number, high: number}} range */
function githubEstimateRange({ low, high }) {
  if (high < 60) return 'under a minute';
  const from = Math.max(1, Math.round(low / 60));
  const to = Math.ceil(high / 60);
  return from === to ? `about ${to} minute${to === 1 ? '' : 's'}` : `${from} to ${to} minutes`;
}

// The panel's three paragraphs for a known size, a size too big for a combined load, or an unknown one.
// They reach the page through textContent only: a repository name is user-controlled.
/** @param {GithubSizeChecked} checked @param {readonly UsageRepositoryChoice[]} repositories */
function githubEstimateWords(checked, repositories) {
  const { estimate } = checked;
  if (!estimate) {
    return { lead: 'Flowgauge cannot estimate this load.', body: /** @type {string} */ (checked.reason), loadLabel: 'Load anyway',
      basis: 'Load anyway to read it without an estimate, or cancel. Your current dataset is unchanged.' };
  }
  const used = `This estimate used ${estimate.probeRequests.toLocaleString()} GitHub requests.`;
  if (!estimate.fits) {
    return { lead: 'These repositories are too big to load together.', loadLabel: null,
      body: `Their issues need ${estimate.stageOneRequests.toLocaleString()} GitHub requests, and a combined load stops after 100, before any are shown. Choose fewer repositories.`,
      basis: `Based on ${estimate.issues.toLocaleString()} issues in ${estimate.repositories.toLocaleString()} repositories. ${used}` };
  }
  const spend = (/** @type {GithubAllowance} */ pool, /** @type {string} */ noun) => `${pool.low.toLocaleString()} to ${pool.high.toLocaleString()} of your ${pool.remaining.toLocaleString()} ${noun} left, renewing ${githubRateLimitWhen({ reset: pool.reset })}`;
  const short = estimate.core.high > estimate.core.remaining || estimate.graphql.high > estimate.graphql.remaining;
  const where = repositories.length === 1 ? repositories[0].nameWithOwner : `${repositories.length.toLocaleString()} repositories`;
  return { lead: `This load could take ${githubEstimateRange(estimate.seconds)}.`, loadLabel: 'Load',
    body: `The first figures show in ${githubEstimateRange(estimate.firstSeconds)}; reading pull requests and their checks takes the rest. It uses ${spend(estimate.core, 'GitHub requests')}, and ${spend(estimate.graphql, 'query points')}.`
      + (short ? ' If either runs out, the load stops early and names what it could not read.' : ''),
    basis: `Based on ${estimate.issues.toLocaleString()} issues and ${estimate.mergedPullRequests.toLocaleString()} merged pull requests in ${where}, with speeds measured on earlier loads. Checks saved by an earlier load on this computer are reused, so a repeat load is nearer the low end. ${used}` };
}

// Replaces the Load button with the panel, holding the load until the person chooses. Focus lands on the
// panel, never on Load, so a repeated Enter cannot start a big load.
/** @param {GithubSizeChecked} checked @param {readonly UsageRepositoryChoice[]} repositories @param {GithubRepositoryRequest} request */
function githubShowEstimate(checked, repositories, request) {
  const words = githubEstimateWords(checked, repositories);
  /** @type {HTMLElement} */ (document.getElementById('githubEstimateLead')).textContent = words.lead;
  /** @type {HTMLElement} */ (document.getElementById('githubEstimateBody')).textContent = words.body;
  /** @type {HTMLElement} */ (document.getElementById('githubEstimateBasis')).textContent = words.basis;
  const load = /** @type {HTMLElement} */ (document.getElementById('githubRepositoryEstimateLoad'));
  load.hidden = !words.loadLabel;
  if (words.loadLabel) load.textContent = words.loadLabel;
  liveConnect.githubEstimate = { generation: state.githubRepositoryPicker.generation, repositories, request };
  githubShow('githubRepositoryLoad', false);
  githubShow('githubRepositoryEstimate', true);
  /** @type {HTMLElement} */ (document.getElementById('githubRepositoryEstimate')).focus();
}

// Puts the Load button back in the panel's place; the panel's own buttons, a changed selection, a new
// listing and a sign-out all end the wait this way.
function githubClearEstimate() {
  liveConnect.githubEstimate = null;
  githubShow('githubRepositoryEstimate', false);
  githubShow('githubRepositoryLoad', true);
}

function githubEstimateLoad() {
  const waiting = liveConnect.githubEstimate;
  githubClearEstimate();
  /** @type {HTMLButtonElement} */ (document.getElementById('githubRepositoryLoad')).focus();
  if (waiting?.generation === state.githubRepositoryPicker.generation) {
    githubWithLoadGuard(() => githubStartRepositoryLoad(waiting.repositories, waiting.request));
  }
}

function githubEstimateCancel() {
  githubClearEstimate();
  /** @type {HTMLButtonElement} */ (document.getElementById('githubRepositoryLoad')).focus();
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, GITHUB_REPOSITORY_SOURCE.copy.cancelled);
}

// The guard owns re-entry and the busy look. The address prompt yields while a load runs,
// so a press during a load gets the running message and Cancel stays available.
/** @param {SavedBoardReloadMode|null} [mode] @param {GithubProjectStartup} [startup]
 * @param {LiveBoardStartup} [restore] @returns {Promise<SavedBoardReloadOutcome>} */
async function githubLoadProject(mode = null, startup, restore) {
  if (!tauriInvoke()) return { kind: 'superseded' };
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById('githubProjectUrl'));
  const projectRef = (input?.value || '').trim();
  if (!projectRef && !state.liveLoading) {
    const sentence = 'Paste the address of an organisation Project board, like https://github.com/orgs/your-org/projects/7.';
    githubSetStatus(sentence, true);
    input?.focus();
    return { kind: 'refused', sentence };
  }
  const guarded = await githubWithLoadGuard(async () => {
    const startupSync = startup?.sync;
    const unreadableCopy = startup?.unreadableCopy ? LIVE_SAVED_PULL_UNREADABLE_AT_START['github-project'] : '';
    const loadCurrent = liveCurrentLoad(startup ? { signInGeneration: () => state.githubSignInGeneration } : {});
    const isCurrent = () => loadCurrent() && (!restore || restore.current()) && (!startupSync || (boardSyncOwnsStartupProject(startupSync, true)
      && startupSync.startupProject?.record.identity === projectRef));
    state.githubLoad.generation++;
    state.githubLoad.busy = true;
    const counts = document.getElementById('githubProjectCounts');
    if (counts) counts.hidden = true;
    const started = performance.now();
    let committed = false;
    let settled = 'not-committed';
    try {
      /** @type {GithubProjectRequest} */
      const request = { projectRef, startup, account: { flow: state.githubSignInGeneration, userId: state.githubUserId,
        accountKey: GITHUB_SOURCE.savedPull.currentAccountKey() } };
      const read = liveIngestOutcome(GITHUB_SOURCE, request, GITHUB_SURFACE, isCurrent, true, mode, !startup || !!startupSync, restore);
      if (unreadableCopy && isCurrent()) githubSetStatus(unreadableCopy, true);
      const result = await read;
      committed = liveLoadCommitted(result);
      if (result.kind === 'refused') {
        if (startupSync) return githubStartupProjectRefusal(result.sentence);
        if (unreadableCopy && isCurrent()) {
          const sentence = `${unreadableCopy} ${result.sentence}`;
          githubSetStatus(sentence, true);
          return { kind: /** @type {const} */ ('refused'), sentence };
        }
      }
      return result;
    } catch (failure) {
      settled = 'failed';
      // A signed-out refusal means the credential is gone or unusable, so the card stops showing a
      // login and a Load control it cannot honour.
      if ((mode !== null || startup) && !isCurrent()) return { kind: /** @type {const} */ ('superseded') };
      if (startupSync) {
        githubSetStatus('');
        return githubStartupProjectFailure(startupSync, GITHUB_ERRORS, failure);
      }
      liveNoteStartupFailure(restore, 'github-project', failure);
      if (liveSignedOut(failure)) githubPaintIdle();
      const reason = liveFailureText(GITHUB_ERRORS, failure);
      const sentence = unreadableCopy ? `${unreadableCopy} ${reason}` : reason;
      githubSetStatus(sentence, true);
      return { kind: /** @type {const} */ ('refused'), sentence };
    } finally {
      state.githubLoad.busy = false;
      reportLoadTiming('github_load_report', { kind: 'project',
        outcome: committed ? 'committed' : githubLoadOutcome(isCurrent, settled),
        totalMs: Math.round(performance.now() - started) });
    }
  }, restore);
  return guarded?.value ?? { kind: 'busy' };
}

/** @param {string} [reason] @returns {{kind: 'refused', sentence: string}} */
function githubStartupProjectRefusal(reason) {
  return { kind: 'refused', sentence: reason ? `Refresh failed. Try again. ${reason}` : 'Refresh failed. Try again.' };
}

const GITHUB_STARTUP_PROJECT_SIGNED_OUT = /** @type {const} */ ({ kind: 'declined', sentence: 'Refresh failed. Connect to GitHub again.' });

/** @param {BoardSync} sync @param {LiveWording} errors @param {unknown} failure @returns {SavedBoardReloadTerminal} */
function githubStartupProjectFailure(sync, errors, failure) {
  if (liveUnreachable(failure)) return { kind: 'unreachable', copy: 'kept' };
  if (liveSignedOut(failure)) {
    /** @type {StartupProjectSync} */ (sync.startupProject).signedOut = true;
    githubPaintIdle(sync);
    return GITHUB_STARTUP_PROJECT_SIGNED_OUT;
  }
  const error = /** @type {LiveFailure|null|undefined} */ (failure);
  if (error?.kind === 'superseded') return { kind: 'superseded' };
  if (error?.kind === 'nothing-pending') return githubStartupProjectRefusal();
  if (error?.kind === 'project-read-budget') {
    const when = githubWaitSeconds(error.reset) === null ? 'later' : githubRateLimitWhen(error);
    return { kind: 'refused', sentence: `Refresh failed. Flowgauge reached its Project read budget. Showing the saved copy. Try again ${when}.` };
  }
  if (error?.kind === 'rate-limited') {
    return { kind: 'refused', sentence: `Refresh failed. Showing the saved copy. ${liveFailureText(errors, failure)}` };
  }
  return githubStartupProjectRefusal(errors.kinds.has(error?.kind) ? liveFailureText(errors, failure) : undefined);
}

function githubCancelContinuation() {
  state.githubLoad.continuationGeneration++;
  state.githubLoad.continuationDraft = null;
  githubShow('github-continuation-preview', false);
  const confirm = /** @type {HTMLInputElement|null} */ (document.getElementById('github-continuation-confirm'));
  if (confirm) confirm.checked = false;
  const use = /** @type {HTMLButtonElement|null} */ (document.getElementById('github-continuation-use'));
  if (use) use.disabled = true;
}

/** @param {File|undefined} file */
async function githubReadContinuation(file) {
  githubCancelContinuation();
  const generation = state.githubLoad.continuationGeneration;
  const current = () => generation === state.githubLoad.continuationGeneration;
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) {
    githubSetStatus('The history file exceeds 25 MiB. Prepare a smaller complete continuation record and choose it again. The current dataset was kept.', true);
    return;
  }
  let input;
  try { input = JSON.parse(await file.text()); }
  catch {
    if (current()) githubSetStatus('Could not parse the history file as JSON. Repair the original JSON file and choose it again. The current dataset was kept.', true);
    return;
  }
  if (!current()) return;
  const checked = githubContinuationFrom(input);
  if (!checked.valid) {
    githubSetStatus(checked.reason + ' The current dataset was kept.', true);
    return;
  }
  const previous = await loadGithubContinuation(checked.value.target.projectId);
  if (!current()) return;
  // A corrupt record can be repaired by a new confirmation; an unreadable store still fails on write.
  state.githubLoad.continuationDraft = checked.value;
  const { source, target, boundaryAt } = checked.value;
  const preview = /** @type {HTMLElement} */ (document.getElementById('github-continuation-summary'));
  preview.textContent = `${source.title} (${source.owner} / Project ${source.number}) continues as ${target.title} (${target.owner} / Project ${target.number}). Boundary: ${boundaryAt}. ${source.items.length} issues.`
    + (previous.kind === 'valid' ? ` Previously saved boundary: ${previous.attachment.boundaryAt}.` : '');
  githubSetStatus('');
  githubShow('github-continuation-preview', true);
  /** @type {HTMLInputElement} */ (document.getElementById('github-continuation-confirm')).focus();
}

async function githubConfirmContinuation() {
  const attachment = state.githubLoad.continuationDraft;
  if (!attachment || !/** @type {HTMLInputElement} */ (document.getElementById('github-continuation-confirm')).checked || state.githubLoad.continuationSaving) return;
  const generation = state.githubLoad.continuationGeneration;
  state.githubLoad.continuationSaving = true;
  /** @type {HTMLButtonElement} */ (document.getElementById('github-continuation-use')).disabled = true;
  try {
    if (!await saveGithubContinuation(attachment)) return;
    if (generation !== state.githubLoad.continuationGeneration) return;
    githubCancelContinuation();
    githubSetProjectAddress(`https://github.com/orgs/${attachment.target.owner}/projects/${attachment.target.number}`);
    githubSetStatus('History saved for the next Project read. Load Project to check it against GitHub.');
    /** @type {HTMLButtonElement} */ (document.getElementById('githubProjectLoad')).focus();
  } finally {
    state.githubLoad.continuationSaving = false;
    /** @type {HTMLButtonElement} */ (document.getElementById('github-continuation-use')).disabled = !state.githubLoad.continuationDraft
      || !/** @type {HTMLInputElement} */ (document.getElementById('github-continuation-confirm')).checked;
  }
}

// ── THE AUTOMATIC CI RETRY ────────────────────────────────────────────────────────
// A read that ran GitHub's REST budget dry leaves some pull requests' CI evidence owed until
// ciBudgetReset. Shortly after it the page asks github_ci_retry once for exactly those, and
// applies the answer to the Project in hand by id, in place: reloading the Project would reset
// the reader's date window and filters. The retry belongs to the Project it was scheduled on,
// so another dataset committing, an eject or a new load in between makes its answer stale.
const GITHUB_CI_RETRY_DELAY_MS = 5000;
// Never sooner than a minute on: a device clock ahead of GitHub's would otherwise find the reset
// already past and ask again the moment each answer said the budget was still spent.
const GITHUB_CI_RETRY_FLOOR_MS = 60000;
// The longest delay setTimeout holds; a longer one fires at once.
const GITHUB_MAX_TIMEOUT_MS = 2 ** 31 - 1;

function githubClearCiRetry() {
  if (state.githubLoad.ciRetry) clearTimeout(state.githubLoad.ciRetry.timer);
  state.githubLoad.ciRetry = null;
}

function githubScheduleCiRetry() {
  githubClearCiRetry();
  const project = /** @type {GithubProjectSource} */ (state.githubProject);
  if (project.ciBudgetReset === null) return;
  const at = Math.max(Date.parse(/** @type {string} */ (project.ciBudgetReset)) + GITHUB_CI_RETRY_DELAY_MS, Date.now() + GITHUB_CI_RETRY_FLOOR_MS);
  const stamp = { gen: state.loadGeneration, loadGen: state.githubLoad.generation, projectId: project.id };
  const timer = setTimeout(() => githubRunCiRetry(stamp), Math.min(at - Date.now(), GITHUB_MAX_TIMEOUT_MS));
  state.githubLoad.ciRetry = { at, timer };
}

// A retry must preserve the original scan window even if GitHub's budget resets later.
/** @param {readonly RawIssueRow[]} rawRows */
function githubCiRetryIds(rawRows) {
  return new Set(rawRows.flatMap(row => /** @type {GithubQualityMetadata} */ (row.github).closingPrReviews || [])
    .filter(record => record.mergedAt !== null && Object.hasOwn(record, 'ci') && record.ci?.kind !== 'outsidewindow')
    .map(record => record.id));
}

// Exactly {id, ci} per update, each id one the Project holds and named once, each verdict one the
// read could carry.
/** @param {unknown} updates @param {ReadonlySet<unknown>} heldIds */
function githubCiUpdatesValid(updates, heldIds) {
  if (!Array.isArray(updates)) return false;
  const seen = new Set();
  for (const update of /** @type {unknown[]} */ (updates)) {
    // Each read below follows the exact-key check.
    if (!githubHasExactKeys(update, ['id', 'ci']) || !heldIds.has(/** @type {{id: unknown}} */ (update).id)
      || seen.has(/** @type {{id: unknown}} */ (update).id)
      || (/** @type {{ci: unknown}} */ (update).ci !== null && !githubCiValid(/** @type {{ci: unknown}} */ (update).ci))) return false;
    seen.add(/** @type {{id: unknown}} */ (update).id);
  }
  return true;
}

// The normalized rows share these records, so both copies move together.
/** @param {readonly GithubCiUpdate[]} updates */
function githubApplyCiUpdates(updates) {
  const ci = new Map(updates.map(update => [update.id, update.ci]));
  for (const record of state.rawRows.flatMap(row => /** @type {GithubQualityMetadata} */ (row.github).closingPrReviews || [])) {
    if (ci.has(record.id)) record.ci = ci.get(record.id);
  }
}

/** @param {{gen: number, loadGen: number, projectId: string}} stamp */
async function githubRunCiRetry(stamp) {
  state.githubLoad.ciRetry = null;
  const current = () => state.loadGeneration === stamp.gen && state.githubLoad.generation === stamp.loadGen
    && state.githubProject?.id === stamp.projectId;
  const invoke = tauriInvoke();
  if (!invoke || !current()) return;
  if (state.githubLoad.busy || state.githubLoad.ciRetryBusy) { githubScheduleCiRetry(); return; }
  state.githubLoad.ciRetryBusy = true;
  try {
    let answer = /** @type {GithubCiRetry|null} */ (null);
    let failure = /** @type {unknown} */ (null);
    try { answer = await invoke('github_ci_retry', { onProgress: makeLiveProgressChannel() }); }
    catch (err) { failure = err; }
    // ── No await past this line: the fences and the apply are one synchronous run. ──
    if (liveSignedOut(failure)) {
      githubPaintIdle();
      liveShowError(GITHUB_SURFACE, GITHUB_ERRORS, failure);
      return;
    }
    if (!current()) {
      // A load still running owns the status line.
      if (!state.githubLoad.busy) githubSetStatus('The CI evidence fetched after GitHub’s request budget came back was discarded: a different dataset was loaded.');
      return;
    }
    if (failure != null) {
      githubSetStatus(/** @type {LiveFailure} */ (failure).kind === 'nothing-pending'
        ? 'Couldn’t fetch the missing CI evidence automatically: this app no longer holds the pull requests it owes. Load the Project again to read them.'
        : `Couldn’t fetch the missing CI evidence automatically. ${liveFailureText(GITHUB_ERRORS, failure)}`, true);
      return;
    }
    const project = /** @type {GithubProjectSource} */ (state.githubProject);
    // Each read of the answer follows its exact-key check, and the apply follows every field's own check.
    const ciPermissions = githubHasExactKeys(answer, ['projectId', 'ciPermissions', 'ciBudgetReset', 'updates'])
      && /** @type {GithubCiRetry} */ (answer).projectId === project.id ? githubCiPermissionsFrom(/** @type {GithubCiRetry} */ (answer).ciPermissions) : null;
    if (!ciPermissions || (/** @type {GithubCiRetry} */ (answer).ciBudgetReset !== null && !githubIsResetInstant(/** @type {GithubCiRetry} */ (answer).ciBudgetReset))
      || !githubCiUpdatesValid(/** @type {GithubCiRetry} */ (answer).updates, githubCiRetryIds(state.rawRows))) {
      githubSetStatus('The CI evidence fetched after GitHub’s request budget came back could not be read, so the current copy is kept. Load the Project again to read it.', true);
      return;
    }
    githubApplyCiUpdates(/** @type {GithubCiRetry} */ (answer).updates);
    project.ciPermissions = ciPermissions;
    project.ciBudgetReset = /** @type {GithubCiRetry} */ (answer).ciBudgetReset;
    refresh();
    githubScheduleCiRetry();
  } finally {
    state.githubLoad.ciRetryBusy = false;
  }
}

// ── THE READ AFTER THE DASHBOARD: merged pull requests, then CI, and reviews and deployments between ──
// A repository's issue read commits the dashboard, and one run reads the rest in three stages, one command
// at a time: the merged pull requests with their revert and CI evidence, then the review and deployment
// evidence, then the CI results the merged read left `notread`, newest merged first. A Project's card
// history commits it, and its run reads the same three stages, its CI results in the single read's order.
// `state.githubLoad.stagedRead` is the run, and its identity is the one fence: every batch and
// answer is dropped unless its run is the current one and still reading. Nothing here calls refresh():
// the tiles, cards and banners it fills repaint on their own, and a refresh would disturb the page.
const GITHUB_STAGED_CI_PAINT_MS = 2000;
const GITHUB_MALFORMED_READ = Object.freeze({ kind: 'bad-page' });   // refused on this side, worded as GitHub's own malformed read is
// How a run says it ended; the CI stage keeps its own words.
const GITHUB_STAGED_READ_ENDED = {
  read: {
    stopped: 'You stopped reading from GitHub.',
    'signed-out': 'Reading from GitHub stopped because the GitHub sign-in ended.',
    failed: 'Reading from GitHub stopped before it finished.',
  },
  ci: {
    stopped: 'You stopped reading CI results.',
    'signed-out': 'Reading CI results stopped because the GitHub sign-in ended.',
    failed: 'Reading CI results stopped before it finished.',
  },
};
const githubStagedReadEnded = (/** @type {GithubStagedReadRun} */ run, /** @type {string} */ phase) => /** @type {Record<string, string>} */ (GITHUB_STAGED_READ_ENDED[run.stage === 'ci' ? 'ci' : 'read'])[phase];
const githubStagedReadCurrent = (/** @type {GithubStagedReadRun} */ run) => state.githubLoad.stagedRead === run && run.phase === 'reading'
  && (!run.startup?.sync || boardSyncOwnsStartupProject(run.startup.sync, true));

/** @param {string} sentence @param {GithubProjectStartup} [startup] */
function githubAnnounceStagedRead(sentence, startup) {
  if (startup?.sync) return;
  const region = document.getElementById('githubChipAnnouncement');
  if (region) region.textContent = sentence;
}

async function githubCancelStagedRead() {
  try { await GITHUB_REPOSITORY_SOURCE.cancelRead(); } catch (e) { /* the read's own rejection, if any, is fenced or worded */ }
}

// The answer as the apply needs it, or null when any part of it is malformed.
/**
 * @param {unknown} answer @param {GithubStagedReadRun} run
 * @returns {{updates: GithubCiUpdate[], resets: Map<string, string|null>, limits: GithubRepositoryQualityLimit[]}|null}
 */
function githubRepositoryCiAnswerFrom(answer, run) {
  // Each read of the answer and of an entry follows its exact-key check, and each cast on a field follows that field's own check.
  if (!githubHasExactKeys(answer, ['repositories', 'qualityLimits', 'updates'])
    || !Array.isArray(/** @type {Record<string, unknown>} */ (answer).repositories)
    || !Array.isArray(/** @type {Record<string, unknown>} */ (answer).qualityLimits)
    || !githubCiUpdatesValid(/** @type {Record<string, unknown>} */ (answer).updates, run.ids)
    || /** @type {GithubCiUpdate[]} */ (/** @type {Record<string, unknown>} */ (answer).updates).length !== run.ids.size) return null;
  const source = /** @type {GithubRepositorySource} */ (state.githubRepository);
  const members = githubRepositoryMembers(source);
  /** @type {Map<string, string|null>} */
  const resets = new Map();
  for (const entry of /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (answer).repositories)) {
    if (!githubHasExactKeys(entry, ['repositoryId', 'ciBudgetReset'])
      || /** @type {ReadonlyMap<unknown, unknown>} */ (resets).has(/** @type {Record<string, unknown>} */ (entry).repositoryId)
      || !members.some(member => member.id === /** @type {Record<string, unknown>} */ (entry).repositoryId)
      || (/** @type {Record<string, unknown>} */ (entry).ciBudgetReset !== null
        && !githubIsResetInstant(/** @type {Record<string, unknown>} */ (entry).ciBudgetReset))) return null;
    // A member's id is a string, and the reset is null or an instant string.
    resets.set(/** @type {string} */ (/** @type {Record<string, unknown>} */ (entry).repositoryId),
      /** @type {string|null} */ (/** @type {Record<string, unknown>} */ (entry).ciBudgetReset));
  }
  if (resets.size !== members.length) return null;
  const limits = /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (answer).qualityLimits);
  if (limits.length && (/** @type {GithubRepositoriesSource} */ (source).kind !== 'repositories' || !githubRepositoryQualityLimitsFrom(limits, members))) return null;
  // The limits are none, or githubRepositoryQualityLimitsFrom accepted them.
  return githubRepositoryQualityLimitsMatch(members, /** @type {GithubRepositoryQualityLimit[]} */ (limits))
    ? { updates: /** @type {GithubCiUpdate[]} */ (/** @type {Record<string, unknown>} */ (answer).updates), resets, limits: /** @type {GithubRepositoryQualityLimit[]} */ (limits) } : null;
}

// Only a saved reload needs a completion. The synchronous commit returns the promise of this exact run.
/** @param {GithubStagedReadRun} run @param {boolean} trackReload */
function githubTrackSavedReload(run, trackReload) {
  if (trackReload) return new Promise(/** @param {(outcome: SavedBoardReloadTerminal) => void} resolve */ resolve => {
    run.complete = resolve;
  });
}

/** @param {GithubStagedReadRun} run @param {SavedBoardReloadTerminal} outcome */
function githubSettleSavedReload(run, outcome) {
  const complete = run.complete;
  run.complete = null;
  complete?.(outcome);
}

// The run has read everything it owed, every stage having reached GitHub. The Project or repositories read are then
// kept on this device as their offline copy when their read account still fits.
/** @param {GithubStagedReadRun} run @param {string} sentence */
function githubFinishStagedRead(run, sentence) {
  const startup = run.startup?.sync;
  if (startup && !boardSyncOwnsStartupProject(startup, true)) return;
  state.githubLoad.stagedRead = null;
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, '');
  if (state.githubLogin) {
    const account = githubAccount(state.githubLogin);
    // The commit named the dataset by its label.
    const name = /** @type {string} */ (state.currentCsvName);
    if (run.source === 'project') {
      // A Project run keeps its address.
      const projectRef = /** @type {string} */ (run.projectRef);
      const readAccount = run.projectAccount;
      if (readAccount && readAccount.flow === state.githubSignInGeneration && readAccount.userId === state.githubUserId
        && (readAccount.userId !== null || readAccount.accountKey === account.accountKey)) {
        const pulledAt = saveBoardCopy({ key: 'github-project', identity: projectRef, ...account, name, partial: null,
          githubUserId: readAccount.userId ?? undefined, restore: GITHUB_SOURCE.restoreRecord({ projectRef }),
          repositories: /** @type {GithubProjectSource} */ (state.githubProject).repositories.map(repository => repository.nameWithOwner) });
        if (startup) boardSyncFinishStartupProject(startup, pulledAt);
      }
    } else {
      const restore = GITHUB_REPOSITORY_SOURCE.restoreRecord();
      saveBoardCopy({ key: 'github-repository', identity: githubRepositoryCopyIdentity(restore.repositories), ...account, name,
        partial: null, restore, repositories: restore.repositories.map(entry => entry.nameWithOwner) });
    }
  }
  renderAdvisoryBanners();
  renderGithubChip();
  githubAnnounceStagedRead(sentence, run.startup);
  githubSettleSavedReload(run, { kind: 'fresh' });
}

// One synchronous run, so a Snapshot never holds a budget verdict whose reset is not yet stored.
/** @param {GithubStagedReadRun} run @param {NonNullable<ReturnType<typeof githubRepositoryCiAnswerFrom>>} checked */
function githubFinishRepositoryCi(run, { updates, resets, limits }) {
  clearTimeout(/** @type {number|undefined} */ (/** @type {unknown} */ (run.paintTimer)));
  githubApplyCiUpdates(updates);
  const source = /** @type {GithubRepositorySource} */ (state.githubRepository);
  const members = githubRepositoryMembers(source);
  // githubRepositoryCiAnswerFrom accepted exactly one reset per member.
  for (const member of members) member.ciBudgetReset = /** @type {string|null} */ (resets.get(member.id));
  if (/** @type {GithubRepositoriesSource} */ (source).kind === 'repositories') {
    /** @type {GithubRepositoriesSource} */ (source).ciBudgetReset = githubEarliestCiBudgetReset(members);
    if (limits.length) /** @type {GithubRepositoriesSource} */ (source).qualityLimits = limits;
    else delete /** @type {GithubRepositoriesSource} */ (source).qualityLimits;
  }
  renderQualitySignalInPlace('ci-failures');
  githubFinishStagedRead(run, 'Finished reading CI results.');
}

// Leaves everything not yet read as it stands, which the tiles, cards and rows word by this phase. A
// status of null leaves the status line to whoever moved the sign-in on.
/** @param {GithubStagedReadRun} run @param {GithubStagedReadRun['phase']} phase @param {string|null} status
 * @param {SavedBoardReloadTerminal} [outcome] */
function githubEndStagedRead(run, phase, status, outcome) {
  clearTimeout(/** @type {number|undefined} */ (/** @type {unknown} */ (run.paintTimer)));
  run.paintTimer = null;
  run.phase = phase;
  run.revision++;   // the disclosure's wording follows the phase, through its memo
  if (status !== null) liveSetStatus(GITHUB_REPOSITORY_SURFACE, status, phase !== 'stopped');
  renderQualitySignalInPlace('review-rounds');
  renderQualitySignalInPlace('reverts');
  renderQualitySignalInPlace('ci-failures');
  if (run.stage !== 'ci') renderEngineeringFlow();
  renderAdvisoryBanners();
  renderGithubChip();
  githubAnnounceStagedRead(githubStagedReadEnded(run, phase), run.startup);
  if (!outcome) {
    if (status === null) outcome = { kind: 'superseded' };
    else if (phase === 'stopped') outcome = { kind: 'cancelled', sentence: status };
    else if (run.startup?.sync) outcome = githubStartupProjectRefusal(status);
    else outcome = { kind: 'refused', sentence: status };
  }
  githubSettleSavedReload(run, outcome);
}

// A stage command's failure ends the run: a lost sign-in, a stop, or anything else. A read that could not reach
// GitHub shows its saved copy instead, when there is one.
/** @param {GithubStagedReadRun} run @param {unknown} failure */
function githubEndStagedReadOn(run, failure) {
  const cancelled = /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'cancelled';
  if (run.startup?.sync && !cancelled) {
    const result = githubStartupProjectFailure(run.startup.sync, run.errors, failure);
    githubEndStagedRead(run, result.kind === 'declined' ? 'signed-out' : 'failed', null, result);
  } else if (liveUnreachable(failure) && (!run.startup || run.startup.sync)) githubFallBackToSavedCopy(run, failure);
  else if (liveSignedOut(failure)) {
    githubPaintIdle();
    githubEndStagedRead(run, 'signed-out', liveFailureText(run.errors, failure));
  } else if (cancelled) githubEndStagedRead(run, 'stopped', githubStagedReadEnded(run, 'stopped'));
  else githubEndStagedRead(run, 'failed', liveFailureText(run.errors, failure));
}

// The copy of this Project or these repositories saved on this device under the signed-in login replaces the data the
// run committed, behind the run's own fence. With no copy to show, the run ends as any failure does.
/** @param {GithubStagedReadRun} run @param {unknown} failure */
async function githubFallBackToSavedCopy(run, failure) {
  const { source, surface } = liveSavedPullSourceOf(run.source === 'project' ? 'github-project' : 'github-repository');
  const loadGeneration = state.loadGeneration;
  const fence = () => state.githubLoad.stagedRead === run && state.loadGeneration === loadGeneration && state.githubSignInGeneration === run.flow;
  const guarded = await withLiveLoadResult(async () => {
    const saved = await loadBoardCopy(run.boardCopyId);
    if (!fence() || saved.kind !== 'valid' || !liveSavedPullAccountFits(source, saved.record)) return null;
    // The fallback commit retires the preview run. This path owns its completion until the commit answers.
    githubHaltStagedRead(run, 'failed');
    const complete = run.complete;
    run.complete = null;
    const outcome = await liveShowSavedPull(source, saved, source.restoreRequest(saved.record.restore, fence), surface, fence, false, true);
    return { outcome, complete };
  });
  const result = guarded?.value;
  if (result?.outcome.kind === 'fresh') {
    result.complete?.({ kind: 'unreachable', copy: 'shown' });
  } else if (fence()) {
    const sentence = liveFailureText(run.errors, failure);
    githubEndStagedRead(run, 'failed', sentence);
    result?.complete?.({ kind: 'refused', sentence });
  } else if (result) {
    result.complete?.({ kind: 'superseded' });
  } else {
    githubSettleSavedReload(run, { kind: 'superseded' });
  }
}

// A stop asked for between two commands ends the run before the next one starts.
/** @param {GithubStagedReadRun} run */
function githubStagedReadStopped(run) {
  if (run.cancelRequested) githubEndStagedRead(run, 'stopped', githubStagedReadEnded(run, 'stopped'));
  return run.cancelRequested;
}

/** @param {GithubStagedReadRun} run */
async function githubReadRepositoryMerged(run) {
  let answer = /** @type {unknown} */ (null);
  let failure = /** @type {unknown} */ (null);
  try { answer = await /** @type {TauriInvoke} */ (tauriInvoke())('github_repository_merged_fetch'); }
  catch (err) { failure = err; }
  // ── No await past this line: the fence and the apply are one synchronous run. ──
  if (!githubStagedReadCurrent(run)) return;
  if (state.githubSignInGeneration !== run.flow) { githubEndStagedRead(run, 'signed-out', null); return; }
  if (failure != null) { githubEndStagedReadOn(run, failure); return; }
  const checked = githubRepositoryMergedAnswerFrom(answer, /** @type {ForecastState & {githubRepository: GithubRepositorySource}} */ (state));
  if (!checked) {
    githubEndStagedRead(run, 'failed', liveFailureText(GITHUB_REPOSITORY_ERRORS, GITHUB_MALFORMED_READ));
    return;
  }
  githubApplyMergedAnswer(checked);
  run.revision++;
  renderQualitySignalInPlace('reverts');
  renderQualitySignalInPlace('ci-failures');
  renderAdvisoryBanners();
  githubReadEngineering(run);
}

// The engineering read counts repositories through its review and deployment phases.
/** @param {GithubStagedReadRun['tick']} tick */
function githubEngineeringProgress(tick) {
  const total = Math.max(0, (tick && tick.total) || 0);
  const loaded = Math.min(Math.max(0, (tick && tick.loaded) || 0), total || Infinity);
  const phase = tick?.phase === 'reviews' ? 'Reading pull request reviews' : tick?.phase === 'deployments' ? 'Reading deployments'
    : 'Reading pull request reviews and deployments';
  return total > 0
    ? { pct: Math.round((loaded / total) * 100), text: `${phase}… ${loaded} of ${total} repositories`, count: `${loaded} of ${total} repositories` }
    : { pct: null, text: `${phase}…`, count: '' };
}

// One stage for both sources. A repository load names the repositories it loaded; a Project's command takes
// none from the page and reads the ones its own item read left owed.
/** @param {GithubStagedReadRun} run */
async function githubReadEngineering(run) {
  if (githubStagedReadStopped(run)) return;
  run.stage = 'engineering';
  run.revision++;
  renderGithubChip();
  githubAnnounceStagedRead('Reading pull request reviews and deployments.', run.startup);
  const members = githubEngineeringMembers(state);
  /** @type {LiveChannel<GithubProjectProgress>|null} */
  const onProgress = makeLiveProgressChannel();
  if (onProgress) {
    onProgress.onmessage = tick => {
      if (!githubStagedReadCurrent(run) || run.stage !== 'engineering') return;
      run.tick = tick;
      renderGithubChip();
    };
  }
  let entries = null;
  let failure = /** @type {unknown} */ (null);
  try {
    entries = await (run.source === 'project'
      ? /** @type {TauriInvoke} */ (tauriInvoke())('github_project_engineering_fetch', { onProgress })
      : /** @type {TauriInvoke} */ (tauriInvoke())('github_engineering_flow_fetch',
        { repositories: members.map(member => ({ installationId: /** @type {GithubSingleRepositorySource} */ (member).installationId, repositoryId: member.id })), onProgress }));
  } catch (err) { failure = err; }
  // ── No await past this line: the fence and the bind are one synchronous run. ──
  if (!githubStagedReadCurrent(run)) return;
  if (state.githubSignInGeneration !== run.flow) { githubEndStagedRead(run, 'signed-out', null); return; }
  if (run.startup?.sync && githubStagedReadStopped(run)) return;
  if (failure != null) {
    // A lost sign-in, a stop, a superseded read or a lost connection ends the run; any other failure costs the
    // reviews and deployments alone, named on every repository.
    if (run.startup?.sync || /** @type {LiveFailure} */ (failure)?.kind === 'cancelled'
      || /** @type {LiveFailure} */ (failure)?.kind === 'superseded' || liveSignedOut(failure)) {
      githubEndStagedReadOn(run, failure);
      return;
    }
    if (liveUnreachable(failure)) {
      githubEndStagedReadOn(run, failure);
      return;
    }
    entries = githubEngineeringFlowUnread(members, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
  }
  // An answer that found GitHub unreachable for any repository is not the data as GitHub holds it.
  if (Array.isArray(entries)
    && entries.some(entry => entry?.reviews?.reason === 'unreachable' || entry?.changes?.reason === 'unreachable')) {
    githubEndStagedReadOn(run, { kind: 'network-error' });
    return;
  }
  const refusal = githubBindEngineeringFlow(members, entries, githubEngineeringLoadWord(state));
  if (refusal) { githubEndStagedRead(run, 'failed', refusal); return; }
  run.revision++;
  renderEngineeringFlow();
  renderQualitySignalInPlace('review-rounds');
  githubStartStagedCi(run);
}

/** @param {GithubStagedReadRun} run @param {GithubCiUpdate[]} updates */
function githubStagedCiBatch(run, updates) {
  if (!githubStagedReadCurrent(run)) return;
  if (state.githubSignInGeneration !== run.flow) { githubEndStagedRead(run, 'signed-out', null); return; }
  if (!githubCiUpdatesValid(updates, run.ids) || updates.some(update => update.ci?.kind === 'budgetexhausted')) {
    githubEndStagedRead(run, 'failed', liveFailureText(run.errors, GITHUB_MALFORMED_READ));
    githubCancelStagedRead();
    return;
  }
  githubApplyCiUpdates(updates);
  run.revision++;
  if (run.paintTimer !== null) return;
  run.paintTimer = setTimeout(() => {
    run.paintTimer = null;
    renderQualitySignalInPlace('ci-failures');
    // A rebuild would drop the reader's focus inside the disclosure; the next paint or the finish catches up.
    if (!/** @type {HTMLElement} */ (document.getElementById('pageGithubReadDisclosureBanner')).contains(document.activeElement)) renderAdvisoryBanner('github-read-disclosure');
    renderGithubChip();
  }, GITHUB_STAGED_CI_PAINT_MS);
}

/** @param {GithubStagedReadRun} run */
async function githubReadRepositoryCi(run) {
  /** @type {LiveChannel<GithubCiUpdate[]>|null} */
  const onResults = makeLiveProgressChannel();
  if (onResults) onResults.onmessage = updates => githubStagedCiBatch(run, updates);
  let answer = /** @type {unknown} */ (null);
  let failure = /** @type {unknown} */ (null);
  try { answer = await /** @type {TauriInvoke} */ (tauriInvoke())('github_repository_ci_fetch', { onResults }); }
  catch (err) { failure = err; }
  // ── No await past this line: the fence and the apply are one synchronous run. ──
  if (!githubStagedReadCurrent(run)) return;
  if (state.githubSignInGeneration !== run.flow) { githubEndStagedRead(run, 'signed-out', null); return; }
  if (failure != null) { githubEndStagedReadOn(run, failure); return; }
  const checked = githubRepositoryCiAnswerFrom(answer, run);
  if (checked) githubFinishRepositoryCi(run, checked);
  else githubEndStagedRead(run, 'failed', liveFailureText(GITHUB_REPOSITORY_ERRORS, GITHUB_MALFORMED_READ));
}

// The CI stage reads what the merged read left `notread`; with nothing owed the run is finished.
/** @param {GithubStagedReadRun} run */
function githubStartStagedCi(run) {
  const records = state.rawRows.flatMap(row => /** @type {GithubQualityMetadata} */ (row.github).closingPrReviews || []);
  const ids = new Set(records.filter(record => record.ci?.kind === 'notread').map(record => record.id));
  if (!ids.size) { githubFinishStagedRead(run, 'Finished reading from GitHub.'); return; }
  if (githubStagedReadStopped(run)) return;
  run.stage = 'ci';
  run.ids = ids;
  run.revision++;
  renderGithubChip();
  githubAnnounceStagedRead('Reading CI results.', run.startup);
  if (run.source === 'project') githubReadProjectCi(run);
  else githubReadRepositoryCi(run);
}

// Started by the commit, before the first paint, so every view it fills already says still reading.
/** @param {boolean} trackReload */
function githubStartRepositoryRead(trackReload) {
  const copyId = boardCopyId('github-repository', githubRepositoryCopyIdentity(GITHUB_REPOSITORY_SOURCE.restoreRecord().repositories));
  /** @type {GithubStagedReadRun} */
  const run = { source: 'repository', errors: GITHUB_REPOSITORY_ERRORS, stage: 'merged', phase: 'reading', ids: new Set(),
    cancelRequested: false, flow: state.githubSignInGeneration, revision: 0, paintTimer: null, tick: null,
    boardCopyId: copyId, complete: null };
  const completion = githubTrackSavedReload(run, trackReload);
  state.githubLoad.stagedRead = run;
  renderGithubChip();
  githubAnnounceStagedRead('Reading merged pull requests.');
  githubReadRepositoryMerged(run);
  return completion;
}

// After the commit the budget stop does not leave the existing data as it was: the dashboard stands on the
// Project's card history, and the sentence says what that read could not reach. A stage the app no longer owes
// was refused before any request, so it is never worded as an unreachable GitHub.
const GITHUB_PROJECT_STAGE_ERRORS = {
  kinds: new Map([...GITHUB_ERRORS.kinds,
    ['project-read-budget', (/** @type {LiveFailure} */ failure) => 'Flowgauge stopped this Project read at its own read budget. The dashboard shows the Project from its card '
      + 'history; its merged pull requests, pull request reviews, deployments and CI results were not read. Load the Project again '
      + (githubWaitSeconds(failure.reset) === null ? 'later.' : `${githubRateLimitWhen(failure)}.`)],
    ['nothing-pending', 'The dashboard shows the Project from its card history. The rest of this read was not finished because the '
      + 'GitHub sign-in or the read it belonged to changed. Load the Project again.'],
  ]),
  floor: GITHUB_ERRORS.floor,
};

// Started by the commit of the Project's card history, before the first paint, as the repository run is.
/** @param {GithubProjectRequest} request @param {boolean} trackReload */
function githubStartProjectRead({ projectRef, startup, account }, trackReload) {
  githubClearCiRetry();   // the last Project's retry, if any, goes with it
  const copyId = boardCopyId('github-project', projectRef);
  if (startup?.sync) boardSyncArmStartupProject(startup.sync);
  /** @type {GithubStagedReadRun} */
  const run = { source: 'project', errors: GITHUB_PROJECT_STAGE_ERRORS, stage: 'merged', phase: 'reading', ids: new Set(),
    cancelRequested: false, flow: state.githubSignInGeneration, revision: 0, paintTimer: null, tick: null, projectRef,
    boardCopyId: copyId, complete: null, startup, projectAccount: account };
  const completion = githubTrackSavedReload(run, trackReload);
  state.githubLoad.stagedRead = run;
  if (startup && !startup.sync && state.boardCopiesWithdrawn.has(copyId)) githubStopWithdrawnStartupProject(copyId);
  else {
    renderGithubChip();
    githubAnnounceStagedRead('Reading merged pull requests.', startup);
    githubReadProjectMerged(run);
  }
  return completion;
}

/** @param {string} id */
function githubStopWithdrawnStartupProject(id) {
  const run = state.githubLoad.stagedRead;
  if (!run?.startup || run.startup.sync || run.boardCopyId !== id || run.phase !== 'reading') return;
  githubCancelStagedRead();
  githubEndStagedRead(run, 'stopped', githubStagedReadEnded(run, 'stopped'));
}

/** @param {GithubStagedReadRun} run */
async function githubReadProjectMerged(run) {
  let answer = /** @type {unknown} */ (null);
  let failure = /** @type {unknown} */ (null);
  try { answer = await /** @type {TauriInvoke} */ (tauriInvoke())('github_project_merged_fetch'); }
  catch (err) { failure = err; }
  // ── No await past this line: the fence and the apply are one synchronous run. ──
  if (!githubStagedReadCurrent(run)) return;
  if (state.githubSignInGeneration !== run.flow) { githubEndStagedRead(run, 'signed-out', null); return; }
  if (run.startup?.sync && githubStagedReadStopped(run)) return;
  if (failure != null) { githubEndStagedReadOn(run, failure); return; }
  const checked = githubProjectMergedAnswerFrom(answer, /** @type {ForecastState & {githubProject: GithubProjectSource}} */ (state));
  if (!checked) {
    githubEndStagedRead(run, 'failed', liveFailureText(run.errors, GITHUB_MALFORMED_READ));
    return;
  }
  githubApplyProjectMergedAnswer(checked);
  run.revision++;
  renderQualitySignalInPlace('reverts');
  renderQualitySignalInPlace('ci-failures');
  renderAdvisoryBanners();
  githubReadEngineering(run);
}

/** @param {GithubStagedReadRun} run */
async function githubReadProjectCi(run) {
  /** @type {LiveChannel<GithubCiUpdate[]>|null} */
  const onResults = makeLiveProgressChannel();
  if (onResults) onResults.onmessage = updates => githubStagedCiBatch(run, updates);
  let answer = /** @type {GithubProjectCiRead|null} */ (null);
  let failure = /** @type {unknown} */ (null);
  try { answer = await /** @type {TauriInvoke} */ (tauriInvoke())('github_project_ci_fetch', { onResults }); }
  catch (err) { failure = err; }
  // ── No await past this line: the fence and the apply are one synchronous run. ──
  if (!githubStagedReadCurrent(run)) return;
  if (state.githubSignInGeneration !== run.flow) { githubEndStagedRead(run, 'signed-out', null); return; }
  if (run.startup?.sync && githubStagedReadStopped(run)) return;
  if (failure != null) { githubEndStagedReadOn(run, failure); return; }
  // Each read of the answer follows its exact-key check, and the finish follows every field's own check.
  if (githubHasExactKeys(answer, ['projectId', 'ciBudgetReset', 'updates'])
    && /** @type {GithubProjectCiRead} */ (answer).projectId === /** @type {GithubProjectSource} */ (state.githubProject).id
    && (/** @type {GithubProjectCiRead} */ (answer).ciBudgetReset === null || githubIsResetInstant(/** @type {GithubProjectCiRead} */ (answer).ciBudgetReset))
    && githubCiUpdatesValid(/** @type {GithubProjectCiRead} */ (answer).updates, run.ids)
    && /** @type {GithubProjectCiRead} */ (answer).updates.length === run.ids.size) githubFinishProjectCi(run, /** @type {GithubProjectCiRead} */ (answer));
  else githubEndStagedRead(run, 'failed', liveFailureText(run.errors, GITHUB_MALFORMED_READ));
}

// One synchronous run, so a Snapshot never holds a budget verdict whose reset is not yet stored.
/** @param {GithubStagedReadRun} run @param {GithubProjectCiRead} answer */
function githubFinishProjectCi(run, answer) {
  clearTimeout(/** @type {number|undefined} */ (/** @type {unknown} */ (run.paintTimer)));
  githubApplyCiUpdates(answer.updates);
  /** @type {GithubProjectSource} */ (state.githubProject).ciBudgetReset = answer.ciBudgetReset;
  renderQualitySignalInPlace('ci-failures');
  githubFinishStagedRead(run, 'Finished reading CI results.');
  githubScheduleCiRetry();
}

// The read stops counting from here; Rust is told to stop, and whatever it still answers is fenced.
/** @param {GithubStagedReadRun} run @param {'stopped'|'failed'} phase */
function githubHaltStagedRead(run, phase) {
  clearTimeout(/** @type {number|undefined} */ (/** @type {unknown} */ (run.paintTimer)));
  run.paintTimer = null;
  run.phase = phase;
  run.revision++;
  githubCancelStagedRead();
  renderGithubChip();
  githubAnnounceStagedRead(githubStagedReadEnded(run, phase), run.startup);
}

function githubStagedReadRetire() {
  const run = state.githubLoad.stagedRead;
  if (!run) return;
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, '');
  if (run.phase === 'reading') githubHaltStagedRead(run, 'stopped');
  githubSettleSavedReload(run, { kind: 'superseded' });
}

function githubStopStagedRead() {
  /** @type {GithubStagedReadRun} */ (state.githubLoad.stagedRead).cancelRequested = true;
  renderGithubChip();
  liveSetStatus(GITHUB_REPOSITORY_SURFACE, 'Stopping…');
  githubCancelStagedRead();
}

function renderGithubConnectPanel() {
  if (!IS_DESKTOP) return;                                   // web build: never inject the surface
  const host = document.getElementById('emptyState');
  if (!host || document.getElementById('githubConnectPanel')) return;
  const panel = document.createElement('section');
  panel.id = 'githubConnectPanel';
  panel.setAttribute('data-github-connect', '');
  panel.className = 'live-connect live-connect--github';
  setHtml(panel, html`
    <h3 class="connect-source-heading">${icon('github-mark')}Connect to GitHub</h3>
    <div id="githubCredentialNotice" class="live-credential-notice" role="status" aria-live="polite"></div>
    <div id="githubAuthHome"><div id="githubAuthControls">
    <p class="live-connect-sub">Read-only. Flowgauge asks GitHub for a code, you approve it in your browser, and Flowgauge stays signed in after you close the app.</p>
    <button type="button" id="githubConnectBtn" class="btn btn-primary live-connect-oauth">Connect with GitHub</button>
    <div id="githubCodeRow" class="github-code-row" hidden>
      <p class="live-connect-sub">Enter this code on GitHub:</p>
      <div class="github-code-box">
        <code id="githubUserCode" class="github-user-code" aria-label="Your GitHub device code"></code>
        <button type="button" id="githubCopyCodeBtn" class="btn btn-ghost btn-icon github-copy-btn" aria-label="Copy code" title="Copy code">${COPY_ICON}</button>
      </div>
      <span id="githubCopyFeedback" class="github-copy-feedback" role="status" aria-live="polite"></span>
      <p class="live-connect-sub" id="githubCodeHint"></p>
      <button type="button" id="githubCancelBtn" class="btn btn-primary">Cancel</button>
    </div>
    <div id="githubConnectedRow" hidden>
      <p class="live-connect-sub" id="githubConnectedLine"></p>
      <div class="github-actions">
        <button type="button" id="githubCheckBtn" class="btn btn-ghost">Check sign-in</button>
        <button type="button" id="githubDisconnectBtn" class="btn btn-ghost btn-danger">Disconnect</button>
      </div>
    </div>
    <div id="githubConnectStatus" class="live-connect-status" role="status" aria-live="polite"></div>
    </div></div>
    <div id="githubProjectRow" class="live-project-chooser" hidden>
      <p class="live-connect-sub">Load an organisation Project board to read its issues with their stage history, or choose repositories to read their issues without stages.</p>
      <label for="githubProjectUrl" class="live-board-label">Paste a Project board address</label>
      <p id="githubProjectName" class="live-connect-sub" hidden></p>
      <input id="githubProjectUrl" type="text" inputmode="url" placeholder="https://github.com/orgs/your-org/projects/7" aria-describedby="githubProjectName" autocomplete="off">
      <button type="button" id="githubProjectLoad" class="btn btn-primary">Load Project</button>
      <button type="button" id="github-continue-board" class="btn btn-ghost">Continue copied board</button>
      <input type="file" id="github-continuation-file" accept=".json,application/json" aria-label="Original Project history JSON file" hidden>
      <div id="github-continuation-preview" class="live-project-chooser" role="group" aria-label="Confirm original Project history" hidden>
        <p id="github-continuation-summary" class="live-connect-sub"></p>
        <p class="live-connect-sub">This is an owner-supplied record. Flowgauge cannot authenticate it against the private original.</p>
        <label class="cycle-toggle-label" for="github-continuation-confirm" style="min-height:24px">
          <input type="checkbox" id="github-continuation-confirm" style="width:24px;min-height:24px;flex-shrink:0;padding:0">
          <span>I checked this complete original history and confirm that these Projects continue the same workflow from the boundary shown. The original stops changing at that boundary.</span>
        </label>
        <div class="github-actions">
          <button type="button" id="github-continuation-use" class="btn btn-primary" disabled>Save history</button>
          <button type="button" id="github-continuation-cancel" class="btn btn-ghost">Cancel</button>
        </div>
      </div>
      <div id="githubProjectProgress" class="live-progress" hidden>
        <div id="githubProgressBar" class="live-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Project load progress">
          <div id="githubProgressFill" class="live-progress-fill"></div>
        </div>
        <div class="live-progress-row">
          <span id="githubProgressCount" class="live-progress-count"></span>
          <button type="button" id="githubProjectCancel" class="btn btn-ghost" aria-label="Cancel the Project load">Cancel</button>
        </div>
      </div>
      <ul id="githubProjectCounts" class="github-project-counts" aria-label="What this Project holds that Flowgauge cannot use" hidden></ul>
    </div>
    <div id="githubRepositoryRow" class="live-project-chooser" hidden>
      <h4 class="live-connect-sub live-board-label">Repository issues</h4>
      <p class="live-connect-sub">Load issues from one or more granted repositories.</p>
      <button type="button" id="githubChooseRepository" class="btn btn-primary">Choose repository</button>
      <div id="githubRepositoryChoices" class="live-project-chooser" hidden>
        <label for="githubRepositorySelect" class="live-board-label">Repositories</label>
        <select id="githubRepositorySelect" size="6" multiple></select>
        <p class="live-connect-sub">${GITHUB_REPOSITORIES_READ_LIMITS}</p>
        <button type="button" id="githubRepositoryLoad" class="btn btn-primary" disabled>Load repository</button>
        <div id="githubRepositoryEstimate" class="github-estimate" role="group" tabindex="-1" aria-labelledby="githubEstimateLead" aria-describedby="githubEstimateBody githubEstimateBasis" hidden>
          <p id="githubEstimateLead" class="github-estimate-lead"></p>
          <p id="githubEstimateBody" class="github-estimate-body"></p>
          <p id="githubEstimateBasis" class="github-estimate-body"></p>
          <div class="github-actions">
            <button type="button" id="githubRepositoryEstimateLoad" class="btn btn-primary">Load</button>
            <button type="button" id="githubRepositoryEstimateCancel" class="btn btn-ghost">Cancel</button>
          </div>
        </div>
      </div>
      <div id="githubRepositoryProgress" class="live-progress" hidden>
        <div id="githubRepositoryProgressBar" class="live-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Repository load progress">
          <div id="githubRepositoryProgressFill" class="live-progress-fill"></div>
        </div>
        <div class="live-progress-row">
          <span id="githubRepositoryProgressCount" class="live-progress-count"></span>
          <button type="button" id="githubRepositoryCancel" class="btn btn-ghost" style="min-height:24px" aria-label="Cancel the repository load">Cancel</button>
        </div>
      </div>
    </div>`);
  mountConnectSourcePanel(host, panel);
  const projectUrl = /** @type {HTMLInputElement} */ (panel.querySelector('#githubProjectUrl'));
  const paintNextStep = watchConnectSourceNextStep([panel, /** @type {HTMLElement} */ (panel.querySelector('#githubAuthControls'))], () => [
    'github-continuation-use', 'githubRepositoryEstimateLoad', 'githubRepositoryEstimateCancel', 'githubRepositoryLoad',
    ...(projectUrl.value.trim() ? ['githubProjectLoad', 'githubChooseRepository'] : ['githubChooseRepository', 'githubProjectLoad']),
    'githubConnectBtn', 'githubCancelBtn',
  ]);
  projectUrl.addEventListener('input', paintNextStep);
  projectUrl.addEventListener('input', githubPaintProjectName);
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubConnectBtn')).addEventListener('click', () => githubConnect());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubCopyCodeBtn')).addEventListener('click', () => githubCopyCode());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubCancelBtn')).addEventListener('click', () => githubCancel());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubCheckBtn')).addEventListener('click', () => githubCheck());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubDisconnectBtn')).addEventListener('click', () => githubDisconnect());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#github-continue-board')).addEventListener('click', () => {
    const input = /** @type {HTMLInputElement} */ (document.getElementById('github-continuation-file'));
    input.value = '';
    input.click();
  });
  /** @type {HTMLInputElement} */ (panel.querySelector('#github-continuation-file')).addEventListener('change', event => githubReadContinuation(/** @type {FileList} */ (/** @type {HTMLInputElement} */ (event.target).files)[0]));
  /** @type {HTMLInputElement} */ (panel.querySelector('#github-continuation-confirm')).addEventListener('change', event => {
    /** @type {HTMLButtonElement} */ (document.getElementById('github-continuation-use')).disabled = !/** @type {HTMLInputElement} */ (event.target).checked || state.githubLoad.continuationSaving;
  });
  /** @type {HTMLButtonElement} */ (panel.querySelector('#github-continuation-use')).addEventListener('click', () => githubConfirmContinuation());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#github-continuation-cancel')).addEventListener('click', () => {
    githubCancelContinuation();
    /** @type {HTMLButtonElement} */ (document.getElementById('github-continue-board')).focus();
  });
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubProjectLoad')).addEventListener('click', () => githubLoadProject());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubProjectCancel')).addEventListener('click', () => liveCancelPull(GITHUB_SOURCE, GITHUB_SURFACE));
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubChooseRepository')).addEventListener('click', () => githubChooseRepository());
  /** @type {HTMLSelectElement} */ (panel.querySelector('#githubRepositorySelect')).addEventListener('change', () => {
    state.githubRepositoryPicker.generation++;
    githubClearEstimate();
    githubReadRepositorySelection();
  });
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubRepositoryLoad')).addEventListener('click', () => githubLoadRepository());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubRepositoryEstimateLoad')).addEventListener('click', () => githubEstimateLoad());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubRepositoryEstimateCancel')).addEventListener('click', () => githubEstimateCancel());
  /** @type {HTMLButtonElement} */ (panel.querySelector('#githubRepositoryCancel')).addEventListener('click', () => {
    if (liveConnect.githubSizeCheck) githubCancelSizeCheck();
    else liveCancelPull(GITHUB_REPOSITORY_SOURCE, GITHUB_REPOSITORY_SURFACE);
  });
}

const GITHUB_CHIP = {
  btn: 'githubChipBtn',
  name: 'githubChipName',
  initialName: 'GitHub',
  menu: 'githubChipMenu',
  menuClass: 'snapshot-panel live-board-menu github-chip-menu',
  menuLabel: 'GitHub sign-in',
  after: 'liveBoardBtn',
  anchor: (/** @type {HTMLElement} */ panel, /** @type {HTMLElement} */ btn) => anchorPopoverToButton(panel, btn, 300),   // the width .snapshot-panel.github-chip-menu sets
  escRefocus: false,
};

// The GitHub chip in the view-mode strip, DESKTOP ONLY like the live-board chip beside it: the
// strip is visible exactly when the storefront card is not, so a held token always has a visible
// Check sign-in and Disconnect. Shown by renderGithubChip while a login is connected.
function initGithubChip() {
  const menu = liveMountSourceChip(GITHUB_CHIP);
  if (!menu) return;
  setHtml(menu, html`${[
    html`<p class="github-chip-line" id="githubChipLine"></p>`,
    html`<div id="githubChipCiProgress" class="live-progress" hidden>`,
    html`<div id="githubChipCiBar" class="live-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="CI results progress">`,
    html`<div id="githubChipCiFill" class="live-progress-fill"></div></div>`,
    html`<div class="live-progress-row"><span id="githubChipCiCount" class="live-progress-count"></span></div></div>`,
    html`<button type="button" id="githubChipCiStopBtn" class="live-board-action" hidden>Stop reading CI results</button>`,
    html`<button type="button" id="githubChipCheckBtn" class="live-board-action">Check sign-in</button>`,
    html`<button type="button" id="githubChipDisconnectBtn" class="live-board-action live-board-action-danger">Disconnect</button>`,
    html`<div id="githubChipStatus" class="live-connect-status github-chip-status" role="status" aria-live="polite"></div>`,
  ]}`);
  const announcement = document.createElement('span');
  announcement.id = 'githubChipAnnouncement';
  announcement.className = 'visually-hidden';
  announcement.setAttribute('role', 'status');
  /** @type {HTMLElement} */ (document.getElementById(GITHUB_CHIP.btn)).after(announcement);
  /** @type {HTMLButtonElement} */ (menu.querySelector('#githubChipCiStopBtn')).addEventListener('click', e => { e.stopPropagation(); githubStopStagedRead(); });
  /** @type {HTMLButtonElement} */ (menu.querySelector('#githubChipCheckBtn')).addEventListener('click', e => { e.stopPropagation(); githubCheck(); });
  /** @type {HTMLButtonElement} */ (menu.querySelector('#githubChipDisconnectBtn')).addEventListener('click', e => { e.stopPropagation(); githubDisconnect(); });
}

function closeGithubChipMenu() {
  liveCloseChipMenu(GITHUB_CHIP);
}

// The ONE gate is a connected login (paintConnected sets it, paintIdle clears it). A no-op on
// web and before init, where the chip is never injected.
function renderGithubChip() {
  const run = state.githubLoad.stagedRead;
  const reading = !!state.githubLogin && run?.phase === 'reading';
  let view = state.githubLogin ? {
    name: `GitHub · ${state.githubLogin}`,   // the login is GitHub's
    tip: `Connected to GitHub as ${state.githubLogin} — check sign-in or disconnect`,
    label: `GitHub sign-in: ${state.githubLogin}. Check sign-in or disconnect.`,
  } : null;
  if (reading) {
    let progress;
    let barLabel;
    if (run.stage === 'merged') {
      const sentence = 'Reading merged pull requests from GitHub. Open to stop.';
      view = { name: 'Pull requests: reading', tip: sentence, label: sentence };
      progress = { pct: null, text: 'Reading merged pull requests…' };
      barLabel = 'Pull request progress';
    } else if (run.stage === 'engineering') {
      const { pct, text, count } = githubEngineeringProgress(run.tick);
      const sentence = `Reading pull request reviews and deployments from GitHub${count ? `: ${count}` : ''}. Open to stop.`;
      view = { name: 'Reviews and deployments: reading', tip: sentence, label: sentence };
      progress = { pct, text };
      barLabel = 'Review and deployment progress';
    } else {
      const notRead = new Set(state.rawRows.flatMap(row => /** @type {GithubQualityMetadata} */ (row.github).closingPrReviews || [])
        .filter(record => record.ci?.kind === 'notread').map(record => record.id));
      const read = run.ids.size - notRead.size;
      const count = `${read.toLocaleString()} of ${run.ids.size.toLocaleString()}`;
      // A Project's CI stage keeps the single read's order, so only a repository names one.
      const sentence = `Reading CI results from GitHub${run.source === 'repository' ? ', newest merged pull requests first' : ''}: ${count}. Open to stop.`;
      view = { name: `CI: ${count}`, tip: sentence, label: sentence };
      progress = { pct: Math.round((read / run.ids.size) * 100), text: count };
      barLabel = 'CI results progress';
    }
    liveRenderProgress(progress, { wrap: 'githubChipCiProgress', fill: 'githubChipCiFill', count: 'githubChipCiCount', bar: 'githubChipCiBar' });
    document.getElementById('githubChipCiBar')?.setAttribute('aria-label', barLabel);
  }
  liveRenderSourceChip(GITHUB_CHIP, view);
  githubShow('githubChipCiProgress', reading);
  const stop = /** @type {HTMLButtonElement|null} */ (document.getElementById('githubChipCiStopBtn'));
  if (stop) {
    const stoppable = reading && !run.cancelRequested;
    // A control about to be disabled or hidden would otherwise drop keyboard focus to the page.
    if (!stoppable && stop === document.activeElement) document.getElementById('githubChipCheckBtn')?.focus();
    stop.disabled = !stoppable;
    stop.hidden = !reading;
    if (reading) stop.textContent = run.stage === 'ci' ? 'Stop reading CI results' : 'Stop reading from GitHub';
  }
  // With the login gone the chip hides, but an open menu stays open, with the connected line
  // and actions gone, to show the sentence every idle path writes next (the disconnect outcome
  // and the revoke path, a revoked or lapsed sign-in); click-away or Esc closes it.
  for (const id of ['githubChipLine', 'githubChipCheckBtn', 'githubChipDisconnectBtn']) githubShow(id, !!state.githubLogin);
}

// Treat a genuine signed-out answer differently from a secure-store failure.
/** @param {GithubSessionStatus|null} status @returns {LiveSavedPullMode} */
function githubSavedPullStart(status) {
  if (!status) return null;
  if (status.connected && status.login) return 'connected';
  if (status.saved === 'unchecked') return 'show';
  if (['ended', 'forgotten', 'forget-pending', 'forget-failed'].includes(status.saved)) return null;
  return status.saved === 'none' ? 'signed-out' : 'offer';
}

// No GitHub sign-in is connected and this session's startup check gave the saved copies a start mode, so data saved on
// this device may be shown offline.
function githubOfflineEligible() {
  return state.githubOfflineFlow === state.githubSignInGeneration && !state.githubLogin;
}

// No GitHub sign-in at start: the remembered Project and repositories are named, the one loaded last first, and the
// Project address is prefilled, so the missing sign-in is never a silent blank. Each record is checked by its source's
// restoreRequest, so a corrupt one names nothing.
function githubNameRememberedChoices() {
  const project = GITHUB_SOURCE.restoreRequest(liveReadRestore(GITHUB_SOURCE.restoreKey));
  const record = liveReadRestore(GITHUB_REPOSITORY_SOURCE.restoreKey);
  const names = GITHUB_REPOSITORY_SOURCE.restoreRequest(record)
    ? /** @type {GithubRepositoryRestoreRecord} */ (record).repositories.map(entry => entry.nameWithOwner) : [];
  const sentences = [];
  if (project) sentences.push({ key: GITHUB_SOURCE.restoreKey, text: `Your last GitHub Project was ${project.projectRef}. Sign in to GitHub again to load it.` });
  if (names.length) {
    sentences.push({ key: GITHUB_REPOSITORY_SOURCE.restoreKey, text: names.length === 1
      ? `Your last GitHub repository was ${names[0]}. Sign in to GitHub again to load it.`
      : `Your last GitHub repositories were ${names.join(', ')}. Sign in to GitHub again to load them.` });
  }
  if (!sentences.length) return;
  sentences.sort((a, b) => Number(liveRestoreIsLast(b.key)) - Number(liveRestoreIsLast(a.key)));
  githubSetStatus(sentences.map(sentence => sentence.text).join(' '));
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById('githubProjectUrl'));
  if (project && input) githubSetProjectAddress(project.projectRef);
  if (sentences.some(sentence => liveRestoreIsLast(sentence.key))) pickConnectSource('githubConnectPanel');
}

// Survive a webview reload or a restart: Rust holds the sign-in, or restores the saved one, and
// answers with whether it is connected and what is saved. Connect stays usable while Rust checks.
// A connected session fills in the remembered Project's address. Once Jira's own restore has settled
// (`afterJira`), it opens the eligible last Project copy before refreshing it, or reads the Project live if no copy
// qualifies. The last repositories read again without the size check the person accepted. Either path yields to a
// dataset or load already on the screen. `onStart` receives the offline start mode once, null when a Connect or
// Disconnect overtook the check.
/** @param {Promise<unknown>} afterJira @param {(mode: LiveSavedPullMode) => void} onStart @param {LiveBoardStartup} startup */
async function rehydrateGithubSession(afterJira, onStart, startup) {
  if (!IS_DESKTOP) { onStart(null); return; }
  const invoke = tauriInvoke();
  if (!invoke) { onStart(null); return; }
  const flow = state.githubSignInGeneration;
  githubShowNotice(GITHUB_CHECKING);
  /** @type {GithubSessionStatus|null} */
  let status;
  try { status = await invoke('github_session_status'); } catch (e) { status = null; }
  if (flow !== state.githubSignInGeneration) { onStart(null); return; }   // a Connect or Disconnect meanwhile speaks for the session now
  const start = githubSavedPullStart(status);
  if (start && start !== 'connected') {
    state.githubOfflineFlow = flow;
    if (state.usage.open && document.getElementById('usagePrLoad')) usagePaintPrStatus();
  }
  onStart(start);
  if (!status) { githubShowNotice(null); return; }
  if (!(status.connected && status.login)) { githubRenderSaved(status.saved, false); githubNameRememberedChoices(); return; }
  githubPaintSignedIn(status.login, status);
  const loadGeneration = state.loadGeneration;
  const githubLoadGeneration = state.githubLoad.generation;
  const accountKey = githubAccount(status.login).accountKey;
  const userId = state.githubUserId;
  const projectRecord = liveReadRestore(GITHUB_SOURCE.restoreKey);
  const project = GITHUB_SOURCE.restoreRequest(projectRecord);
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById('githubProjectUrl'));
  if (project && input) githubSetProjectAddress(project.projectRef);
  const stillAtStart = () => startup.current() && state.loadGeneration === loadGeneration
    && state.rows.length === 0 && !!state.githubLogin;
  await afterJira;
  if (!stillAtStart() || state.liveLoading) return;
  if (project && input && liveShouldReplay(GITHUB_SOURCE, projectRecord, startup)) {
    const { projectRef } = project;
    const eligible = () => stillAtStart() && state.githubUserId === userId
      && (userId !== null || GITHUB_SOURCE.savedPull.currentAccountKey() === accountKey)
      && input.value === projectRef
      && liveShouldReplay(GITHUB_SOURCE, liveReadRestore(GITHUB_SOURCE.restoreKey), startup)
      && githubLoadGeneration === state.githubLoad.generation;
    if (!eligible()) {
      startup.excluded.add('github-project');
      return;
    }
    const id = boardCopyId('github-project', projectRef);
    /** @param {LiveSavedPullRecord} record */
    const fits = record => record.id === id && githubVerifiedProjectCopyMatches(record)
      && GITHUB_SOURCE.restoreRequest(record.restore)?.projectRef === projectRef && !state.boardCopiesWithdrawn.has(id);
    let unreadable = false;
    const held = await withLiveLoadResult(async () => {
      const saved = await loadBoardCopy(id, fits);
      if (!eligible() || state.boardCopiesWithdrawn.has(id)) return null;
      unreadable = saved.kind === 'invalid';
      if (saved.kind !== 'valid' || !fits(saved.record)) return null;
      /** @type {BoardSync} */
      const startupSync = { id, step: 0, timer: null, running: false, ended: false, completion: null,
        startupProject: { record: saved.record, signIn: flow, rawRows: state.rawRows } };
      const shown = await liveShowSavedPull(GITHUB_SOURCE, saved, null, GITHUB_SURFACE,
        () => eligible() && fits(saved.record), true, false, { sync: startupSync, offline: false });
      return shown.kind === 'fresh' ? startupSync : null;
    }, startup);
    if (held?.value) boardSyncAttempt(held.value);
    else {
      // The direct refresh can replace an ineligible copy, but its failure cannot make it eligible.
      startup.excluded.add('github-project');
      if (eligible() && !state.liveLoading) await githubLoadProject(null, { unreadableCopy: unreadable }, startup);
    }
    return;
  }
  const record = liveReadRestore(GITHUB_REPOSITORY_SOURCE.restoreKey);
  if (GITHUB_SOURCE.savedPull.currentAccountKey() !== accountKey || !liveShouldReplay(GITHUB_REPOSITORY_SOURCE, record, startup)) return;
  const request = GITHUB_REPOSITORY_SOURCE.restoreRequest(record);
  if (request) await githubWithLoadGuard(() =>
    githubStartRepositoryLoad(/** @type {GithubRepositoryRestoreRecord} */ (record).repositories, request, null, startup), startup);
}
