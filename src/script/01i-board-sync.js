// ── Board sync (desktop) ──
// A saved board copy shown because its source could not be reached loads fresh by itself once the source answers. The
// copy is armed when it is shown (liveSavedPullLoad), and an attempt runs on a timer that backs off, on the window's
// `online` event, on Try again after #fileStatus, and on a Boards pick of the current row. A source signed in loads the
// board again with the copy left on screen, and an unreachable answer keeps it there and tries later; a start that could
// not check the saved sign-in checks it again first. A confirmed Project at startup refreshes immediately and keeps
// its sync through the live preview and, if needed, recovery. Only unreachable reads retry on their own.

const BOARD_SYNC_SOURCES = { jira: 'Jira', 'github-project': 'GitHub', 'github-repository': 'GitHub' };
const BOARD_SYNC_FIRST_MS = 5000;
const BOARD_SYNC_LONGEST_MS = 120000;
const BOARD_SYNC_JITTER = 0.3;

/**
 * @typedef {'unreachable'|'failed'|'refused'|'declined'|'busy'|'left'|'superseded'} BoardSyncOutcome
 * @typedef {{outcome: BoardSyncOutcome, sentence: string}} BoardSyncTried
 */

// The outcome sentence the line, the announcement and the tip show, or '' when none stands.
let boardSyncText = '';

// Whether a source is signed in, could not check its saved sign-in for want of a connection, or neither.
/** @param {LiveSavedPullKey} key @returns {'signed-in'|'unverified'|'none'} */
function boardSyncSignIn(key) {
  if (key === 'jira') {
    if (state.liveCredentialStatus?.connected) return 'signed-in';
    return state.liveCredentialStatus?.credentials?.issue === 'network' ? 'unverified' : 'none';
  }
  if (state.githubLogin) return 'signed-in';
  return state.githubSavedSignIn === 'unchecked' ? 'unverified' : 'none';
}

// The saved copy on screen while it can load fresh: it keeps the details to load it again and its source is signed in
// or could not check its saved sign-in.
/** @returns {LiveSavedPullRecord|null} */
function boardSyncLoadable() {
  const record = liveSavedPullOnScreen()?.record;
  return record && record.restore !== null && boardSyncSignIn(record.source) !== 'none' ? record : null;
}

// The sync of the copy on screen while it still tries by itself.
function boardSyncLive() {
  const sync = state.boardSync;
  return sync && !sync.ended && (sync.startupProject
    ? boardSyncOwnsStartupProject(sync) && sync.timer !== null
    : boardSyncLoadable()?.id === sync.id) ? sync : null;
}

/** @param {BoardSync} sync @param {boolean} [requireAccount] */
function boardSyncOwnsStartupProject(sync, requireAccount = false) {
  const startup = sync.startupProject;
  if (!startup || state.boardSync !== sync || startup.rawRows !== state.rawRows
    || state.boardShown?.id !== startup.record.id || state.githubSignInGeneration !== startup.signIn
    || state.boardCopiesWithdrawn.has(startup.record.id)) return false;
  return githubVerifiedProjectCopyMatches(startup.record)
    || (!requireAccount && !state.githubLogin && startup.signedOut === true);
}

/** @param {BoardSync} sync */
function boardSyncArmStartupProject(sync) {
  if (state.boardSync !== sync) boardSyncClear();
  /** @type {StartupProjectSync} */ (sync.startupProject).rawRows = state.rawRows;
  state.boardSync = sync;
}

/** @param {string} pulledAt @param {boolean} [preview] */
function boardSyncProjectStamp(pulledAt, preview = false) {
  return `Last synced ${liveSavedPullWhen(pulledAt)} · ${preview ? 'Preview · ' : ''}`;
}

/** @param {string} [prefix] @param {LiveSavedPullRecord['partial']} [partial] */
function boardSyncProjectStats(prefix = '', partial = null) {
  const stats = /** @type {HTMLElement|null} */ (document.querySelector('#fileStatus .file-status__stats'));
  if (!stats) return;
  const text = `${prefix}${state.rows.length} issues${partial ? ` · partial (${partial.failed} failed)` : ''}`;
  stats.textContent = text;
  stats.dataset.iconTip = text;
  const eject = /** @type {HTMLElement|null} */ (document.querySelector('#fileStatus .file-chip__eject'));
  const name = document.querySelector('#fileStatus .file-chip__name')?.textContent;
  if (eject && name) eject.dataset.iconTip = ejectTipText(eject.dataset.ejectTitle ?? '', text, name);
  return stats;
}

// Access to a saved copy can end while a fresh preview is showing.
function boardSyncRetireStartupProject() {
  const sync = state.boardSync;
  if (!sync?.startupProject) return;
  const onScreen = sync.startupProject.rawRows === state.rawRows;
  boardSyncClear();
  if (!onScreen) return;
  if (liveSavedPullOnScreen()?.id === sync.id) ejectLoadedDataset({ forgetRestore: true });
  else {
    if (state.githubLoad.stagedRead?.startup?.sync === sync) githubStagedReadRetire();
    boardSyncProjectStats();
  }
}

/** @param {BoardSync} sync @param {string} pulledAt */
function boardSyncFinishStartupProject(sync, pulledAt) {
  if (!boardSyncOwnsStartupProject(sync, true)) return;
  const stats = boardSyncProjectStats(boardSyncProjectStamp(pulledAt));
  const moveFocus = document.activeElement?.id === 'boardSyncTry';
  boardSyncClear();
  if (moveFocus && stats) {
    stats.tabIndex = -1; // focusable by script only: the plain-text line never joins the tab order
    stats.focus();
  }
}

/** @param {BoardSync} sync @param {LiveSavedPullRecord} record @param {boolean} offline */
async function boardSyncRestoreStartupProject(sync, record, offline) {
  const guarded = await withLiveLoadResult(async () => {
    const owner = state.liveLoadGuardToken;
    const owns = () => owner === state.liveLoadGuardToken && boardSyncOwnsStartupProject(sync);
    const saved = await loadBoardCopy(record.id);
    if (!owns()) return { kind: /** @type {const} */ ('superseded') };
    if (saved.kind !== 'valid') return null;
    const fits = () => saved.record.id === record.id && saved.record.githubUserId === record.githubUserId
      && saved.record.pulledAt === record.pulledAt
      && GITHUB_SOURCE.restoreRequest(saved.record.restore)?.projectRef === record.identity;
    if (!fits()) return null;
    return liveShowSavedPull(GITHUB_SOURCE, saved, null, GITHUB_SURFACE, () => owns() && fits(), false, false, { sync, offline });
  });
  return guarded?.value ?? null;
}

/** @param {BoardSync} sync @param {StartupProjectSync} startup */
function boardSyncReconnectStartupProject(sync, startup) {
  if (sync.timer !== null) clearTimeout(sync.timer);
  sync.timer = null;
  sync.running = false;
  sync.ended = true;
  startup.action = 'connect';
  boardSyncSay(GITHUB_STARTUP_PROJECT_SIGNED_OUT.sentence);
}

/** @param {BoardSync} sync @param {StartupProjectSync} startup @returns {Promise<SavedBoardReloadOutcome>} */
async function boardSyncAttemptStartupProject(sync, startup) {
  if (sync.running || sync.ended || !boardSyncOwnsStartupProject(sync, true)) return { kind: 'busy' };
  if (sync.timer !== null) clearTimeout(sync.timer);
  sync.timer = null;
  if (state.liveLoading) {
    boardSyncSchedule(sync, sync.step);
    return { kind: 'busy' };
  }
  const { record } = startup;
  sync.running = true;
  boardSyncSay('Refreshing GitHub Project…');
  const read = await boardSwitcherLoadFresh(record, 'keep', sync);
  const result = read.kind === 'pending' ? await read.completion : read;
  if (result.kind === 'fresh') return result;   // the staged finish already stamped the dataset and retired the sync
  if (!boardSyncOwnsStartupProject(sync)) return { kind: 'superseded' };
  if (result.kind === 'superseded') {
    if (startup.action === 'connect') return result;
    sync.running = false;
    boardSyncSay('');
    return result;
  }
  const offline = result.kind === 'unreachable';
  if (liveSavedPullOnScreen()?.id === record.id) {
    const prefix = offline ? `${liveOfflineNote(record)} · ` : boardSyncProjectStamp(record.pulledAt);
    boardSyncProjectStats(prefix, record.partial);
  } else {
    const restored = await boardSyncRestoreStartupProject(sync, record, offline);
    if (!boardSyncOwnsStartupProject(sync) || restored?.kind === 'superseded') return { kind: 'superseded' };
    if (restored?.kind !== 'fresh') startup.action = 'reopen';
  }
  sync.running = false;
  if (startup.action === 'reopen') {
    sync.ended = true;
    boardSyncSay('Refresh failed. The saved Project copy could not be reopened. Load the Project again.');
  } else if (startup.signedOut) {
    boardSyncReconnectStartupProject(sync, startup);
    return GITHUB_STARTUP_PROJECT_SIGNED_OUT;
  } else if (offline) {
    boardSyncSchedule(sync, sync.step + 1);
    boardSyncSay('Refresh failed. GitHub could not be reached. Try again.');
  } else if (result.kind === 'cancelled') boardSyncSay('Refresh stopped. Try again.');
  else if (result.kind === 'refused') boardSyncSay(result.sentence);
  else boardSyncSay(BOARD_SWITCHER_BUSY);
  return result;
}

// Attempt n waits min(120 s, 5 s × 2^n), plus up to 30% so several windows do not ask at once.
/** @param {BoardSync} sync @param {number} step */
function boardSyncSchedule(sync, step) {
  if (sync.timer !== null) clearTimeout(sync.timer);
  sync.step = step;
  sync.timer = window.setTimeout(() => {
    sync.timer = null;
    boardSyncAttempt(sync);
  }, Math.min(BOARD_SYNC_LONGEST_MS, BOARD_SYNC_FIRST_MS * 2 ** step) * (1 + BOARD_SYNC_JITTER * Math.random()));
}

// A copy shown again while its sync tries is kept as it is, step included, and tries again if nothing is pending; any
// other copy starts a new sync.
/** @param {LiveSavedPullRecord} record */
function boardSyncArm(record) {
  const kept = state.boardSync;
  if (kept && kept.id === record.id && !kept.ended) {
    if (!kept.running && kept.completion === null && kept.timer === null) boardSyncSchedule(kept, kept.step);
    renderBoardSync();
    return;
  }
  boardSyncClear();
  if (record.restore === null || boardSyncSignIn(record.source) === 'none') return;
  /** @type {BoardSync} */
  const sync = { id: record.id, step: 0, timer: null, running: false, ended: false, completion: null };
  state.boardSync = sync;
  boardSyncSchedule(sync, 0);
  renderBoardSync();
}

function boardSyncClear() {
  const sync = state.boardSync;
  if (sync?.timer != null) clearTimeout(sync.timer);
  state.boardSync = null;
  boardSyncSay('');
}

/** @param {LiveSavedPullRecord} record */
function boardSyncDeclined(record) {
  const source = BOARD_SYNC_SOURCES[record.source];
  return `${source} answered but did not confirm the saved sign-in, so trying again would not help. Connect to ${source} again to load ${boardSwitcherName(record)} fresh.`;
}

// Retry the source's saved sign-in, keeping the current attempt and its eligible copy as the load fence.
/** @param {BoardSync} sync @param {LiveSavedPullRecord} record @returns {Promise<SavedBoardReloadOutcome>} */
async function boardSyncRetrySignIn(sync, record) {
  const eligible = () => state.boardSync === sync && boardSyncLoadable()?.id === record.id;
  const unavailable = () => ({ kind: /** @type {const} */ ('refused'), sentence: `${boardSwitcherName(record)} could not be loaded fresh.` });
  if (record.source === 'jira') {
    const retried = await liveRetrySavedSignIn(() => state.boardSync === sync && liveSavedPullOnScreen()?.id === record.id);
    if (retried === null) return { kind: 'declined', sentence: boardSyncDeclined(record) };
    if (retried === 'unverified') return { kind: 'unreachable', copy: 'kept' };
    if (retried === 'unavailable') return unavailable();
    return retried;
  }
  const flow = state.githubSignInGeneration;
  const retried = await githubRetrySavedSignIn();
  if (retried === 'declined') return { kind: 'declined', sentence: boardSyncDeclined(record) };
  if (retried === 'superseded' || flow !== state.githubSignInGeneration || liveSavedPullOnScreen()?.id !== record.id) return { kind: 'superseded' };
  if (retried === 'unavailable') return unavailable();
  if (!eligible()) return { kind: 'superseded' };
  if (retried === 'unverified' || state.liveLoading) return { kind: 'unreachable', copy: 'kept' };
  if (!state.githubLogin) return { kind: 'superseded' };
  return boardSwitcherLoadFresh(record, 'keep');
}

// A staged preview releases the initial running indicator. Only that run's promise can finish this attempt.
/** @param {BoardSync} sync @param {Promise<SavedBoardReloadTerminal>} completion */
function boardSyncFollowCompletion(sync, completion) {
  sync.completion = completion;
  completion.then(result => {
    if (state.boardSync !== sync || sync.completion !== completion) return;
    sync.completion = null;
    if (result.kind === 'unreachable' && !sync.ended && boardSyncLoadable()?.id === sync.id) {
      boardSyncSchedule(sync, sync.step + 1);
    } else if (result.kind !== 'unreachable') {
      if (sync.timer !== null) clearTimeout(sync.timer);
      sync.timer = null;
      sync.ended = true;
    }
    renderBoardSync();
  });
}

/** @param {BoardSync} sync @returns {Promise<SavedBoardReloadOutcome>} */
async function boardSyncAttempt(sync) {
  if (sync.startupProject) return boardSyncAttemptStartupProject(sync, sync.startupProject);
  if (state.boardSync !== sync || sync.ended || sync.running) return { kind: 'busy' };
  const record = boardSyncLoadable();
  if (record?.id !== sync.id) {
    boardSyncClear();
    return { kind: 'superseded' };
  }
  if (sync.timer !== null) clearTimeout(sync.timer);
  sync.timer = null;
  if (state.liveLoading || sync.completion !== null) {
    boardSyncSchedule(sync, sync.step);
    return { kind: 'busy' };
  }
  sync.running = true;
  boardSyncSay('');
  const result = boardSyncSignIn(record.source) === 'unverified'
    ? await boardSyncRetrySignIn(sync, record)
    : await boardSwitcherLoadFresh(record, 'keep');
  if (state.boardSync !== sync) return { kind: 'superseded' };
  sync.running = false;
  if (result.kind === 'fresh') boardSyncClear();
  else if (result.kind === 'pending') boardSyncFollowCompletion(sync, result.completion);
  else if (result.kind === 'unreachable' && boardSyncLoadable()?.id === sync.id) boardSyncSchedule(sync, sync.step + 1);
  else if (result.kind !== 'busy') sync.ended = true;
  if (result.kind === 'declined') boardSyncSay(result.sentence);
  else renderBoardSync();
  return result;
}

// Try again or a pick of the current row starts the backoff again. An ended sync gets a one-shot open
// load, with its source's own refusal shown in Boards as well as the header announcement.
/** @param {LiveSavedPullRecord} record @returns {Promise<BoardSyncTried>} */
async function boardSyncTry(record) {
  const sync = state.boardSync;
  if (state.liveLoading || sync?.running) return { outcome: 'busy', sentence: '' };
  const oneShot = sync?.id === record.id && sync.ended && boardSyncSignIn(record.source) === 'signed-in';
  /** @type {SavedBoardReloadOutcome} */
  let result;
  if (sync?.startupProject && sync.id === record.id) {
    sync.step = 0;
    result = await boardSyncAttempt(sync);
  } else if (oneShot) {
    boardSyncSay('');
    result = await boardSwitcherLoadFresh(record);
  } else {
    boardSyncArm(record);
    const armed = state.boardSync;
    if (!armed) return { outcome: 'superseded', sentence: '' };
    armed.step = 0;
    result = await boardSyncAttempt(armed);
  }
  switch (result.kind) {
    case 'fresh':
    case 'pending': return { outcome: 'left', sentence: '' };
    case 'refused':
    case 'cancelled': return { outcome: oneShot ? 'refused' : 'failed', sentence: result.sentence };
    case 'declined': return { outcome: 'declined', sentence: result.sentence };
    default: return { outcome: result.kind, sentence: '' };
  }
}

async function boardSyncPress() {
  const sync = state.boardSync;
  if (sync?.startupProject && boardSyncOwnsStartupProject(sync)) {
    if (sync.running) return;
    if (sync.startupProject.action) {
      const { action } = sync.startupProject;
      ejectLoadedDataset();
      if (action === 'connect' || !state.githubLogin) document.getElementById('githubConnectBtn')?.focus();
      return;
    }
    sync.step = 0;
    await boardSyncAttempt(sync);
    return;
  }
  const record = boardSyncLoadable();
  if (!record || state.boardSync?.running) return;
  const tried = await boardSyncTry(record);
  if (tried.outcome === 'superseded') return;
  /** @type {Record<Exclude<BoardSyncOutcome, 'superseded'>, string>} */
  const said = {
    unreachable: `${BOARD_SYNC_SOURCES[record.source]} cannot be reached yet.`,
    failed: tried.sentence,
    refused: tried.sentence,
    declined: tried.sentence,
    busy: BOARD_SWITCHER_BUSY,
    left: '',
  };
  boardSyncSay(said[tried.outcome]);
}

// The line and the announcement say the same text, which also leads the button's tip; '' clears all three.
/** @param {string} text */
function boardSyncSay(text) {
  boardSyncText = text;
  renderBoardSync();
}

function renderBoardSync() {
  const holder = document.getElementById('boardSync');
  if (!holder) return;
  const sync = state.boardSync;
  const startup = sync?.startupProject && boardSyncOwnsStartupProject(sync) ? sync.startupProject : null;
  if (sync?.startupProject && !startup) {
    boardSyncClear();
    return;
  }
  const record = startup?.record ?? boardSyncLoadable();
  if (!record) boardSyncText = '';
  holder.hidden = !record;
  const line = /** @type {HTMLElement} */ (holder.querySelector('.board-sync-status'));
  const announce = /** @type {HTMLElement} */ (document.getElementById('boardSyncAnnounce'));
  if (line.textContent !== boardSyncText) line.textContent = boardSyncText;
  if (announce.textContent !== boardSyncText) announce.textContent = boardSyncText;
  if (!record) return;
  const button = /** @type {HTMLElement} */ (document.getElementById('boardSyncTry'));
  const running = sync?.id === record.id && sync.running;
  const action = startup?.action === 'connect' ? 'Connect to GitHub again'
    : startup?.action === 'reopen' ? 'Load the Project again' : 'Try again';
  /** @type {HTMLElement} */ (document.getElementById('boardSyncTryLabel')).textContent = running ? 'Trying…' : action;
  if (running) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
  button.dataset.iconTip = [boardSyncText, startup?.action ? '' : `Load ${boardSwitcherName(record)} fresh from ${BOARD_SYNC_SOURCES[record.source]} now.`,
    boardSyncLive() ? 'Flowgauge also tries by itself while this copy is shown.' : ''].filter(Boolean).join(' ');
}

function mountBoardSync() {
  const holder = document.createElement('span');
  holder.id = 'boardSync';
  holder.className = 'board-sync';
  holder.hidden = true;
  setHtml(holder, html`<button type="button" id="boardSyncTry" class="btn btn-ghost snapshot-btn board-sync-try" aria-labelledby="boardSyncTryLabel">${
    icon('sync')}<span class="sb-label" id="boardSyncTryLabel">Try again</span></button><span class="board-sync-status" aria-hidden="true"></span><span class="visually-hidden" id="boardSyncAnnounce" role="status"></span>`);
  /** @type {HTMLElement} */ (document.getElementById('fileStatus')).after(holder);
  /** @type {HTMLElement} */ (document.getElementById('boardSyncTry')).addEventListener('click', () => boardSyncPress());
  window.addEventListener('online', () => {
    const sync = boardSyncLive();
    if (!sync || sync.running) return;
    sync.step = 0;
    boardSyncAttempt(sync);
  });
}
