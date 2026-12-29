// ============================================================================
// LIVE BOARD LOAD — the one load every live source runs through
// ============================================================================
// This module owns how a live board load is shown and sequenced: which element a status or an
// error is painted into, the error class and the scroll, how a failure code is matched to a
// sentence, the progress bar and Cancel, the order of the checks after a read, the session restore
// record, the eject and the header chip. A source (01-live-connect.js) supplies its sign-in
// generation, its read and its mapping, and carries its own wording as data: its sentences, its
// wording tables and the surface naming the elements it is shown in. A source never touches a
// status element directly, and this module never names the transport a source reads through.

// The ONE re-entrancy guard for the live-connect async entry points (connect, board load,
// project fallback, refresh, rehydrate). A second live operation firing
// while one is in flight could race the first over shared session state (liveConnect.site /
// liveConnect.boards / state.rawRows / state.liveBoardConfig, …), tearing it mid-write.
// `if (state.liveLoading) return` rejects the second call OUTRIGHT (no queueing), otherwise the flag
// is held for fn's whole async run and
// always released in finally, even on throw. A caller wraps ONLY the part that needs the guard
// (some sites do synchronous pre-validation first) and keeps its own local try/finally for anything guard-unrelated (e.g. a submit button's
// disabled state). liveEjectToChooser still checks the guard for Jira; liveDisconnect retires a Jira-owned
// token and releases it immediately, so an old finally cannot release a newer load. It resolves false when it
// refuses and true once fn has run, and githubSyncLoadBusy projects each change of the flag onto the GitHub buttons.
/** @param {() => unknown} fn */
async function withLiveLoadGuard(fn) {
  return await withLiveLoadResult(fn) !== null;
}

/** @template T @param {() => T} fn @param {LiveBoardStartup} [startup] */
async function withLiveLoadResult(fn, startup) {
  if (state.liveLoading || (startup && !startup.current())) return null;
  state.liveLoading = true;
  githubSyncLoadBusy();
  const owner = ++state.liveLoadGuardToken;
  startup?.acquired(owner);
  try {
    return { value: await fn() };
  } finally {
    if (state.liveLoadGuardToken === owner) state.liveLoading = false;
    githubSyncLoadBusy();
    liveSyncBoardWarning();
  }
}

function liveRetireLoad() {
  state.loadGeneration++;
  state.liveLoadGuardToken++;
  state.liveLoading = false;
  githubSyncLoadBusy();
}

// True while this load is still the current one: no different dataset has committed since it
// started and, for a source with a sign-in generation, that sign-in has not been withdrawn.
/** @param {Pick<LiveSource, 'signInGeneration'>} source */
function liveCurrentLoad(source) {
  const signInGeneration = source.signInGeneration && source.signInGeneration();
  const loadGeneration = state.loadGeneration;
  return () => (!source.signInGeneration || signInGeneration === source.signInGeneration()) && loadGeneration === state.loadGeneration;
}

// Coarse start/cancel/error/result status for a pull, routed to the polite aria-live region
// of the TARGET surface: the connect surface's #liveConnectStatus (in #emptyState, first
// connect) or the refresh dock's own #liveRefreshStatus (the connect one is display:none
// under body.has-data, so unreachable while a live board is showing). A surface with a
// `statusMirror` shows the same sentence in both: whichever is visible shows it. A surface with a
// `useToken` switch hides it: only liveShowJiraReadFailure shows it, after its own write.
/** @param {Pick<LiveSurface, 'status'|'statusMirror'|'useToken'>} surface @param {string} [msg] @param {boolean} [isError] */
function liveSetStatus(surface, msg, isError) {
  for (const id of [surface.status, surface.statusMirror]) {
    const el = id && document.getElementById(id);
    if (!el) continue;
    el.textContent = msg || '';
    el.classList.toggle('live-connect-error', !!isError);
  }
  const useToken = surface.useToken && document.getElementById(surface.useToken);
  if (useToken) useToken.hidden = true;
  // The connect card is an internal scroll container capped to the viewport (04a-connect.css), and
  // this region is its LAST child: below the chooser and the progress row it scrolls out of view
  // at a small window, so a message nobody can see is no message. `nearest` is a no-op when it
  // already shows, and the dock's region is fixed in place, so only a clipped card ever moves.
  if (msg) document.getElementById(surface.status)?.scrollIntoView({ block: 'nearest' });
}

// The sentence a failure kind has in a wording table's `kinds` Map, else the table's `floor`. Only a
// string `kind` found in the Map speaks: a bare string, `null`, a number, a prototype name or an
// unknown kind all get the floor. A Map value is a sentence, or a function of the failure that reads
// only its own kind's context and validates it, so no other field reaches the page.
/** @param {LiveWording} wording @param {unknown} failure @returns {string} */
function liveFailureText(wording, failure) {
  const say = wording.kinds.get(/** @type {LiveFailure|null|undefined} */ (failure)?.kind);
  if (say === undefined) return wording.floor;
  return typeof say === 'function' ? say(failure) : /** @type {string} */ (say);
}

/** @param {LiveSurface} surface @param {LiveWording} wording @param {unknown} failure */
function liveShowError(surface, wording, failure) {
  const sentence = liveFailureText(wording, failure);
  liveSetStatus(surface, sentence, true);
  return sentence;
}

// The one signed-out check: a failure of one of these kinds means the sign-in is gone.
const LIVE_SIGNED_OUT_KINDS = /** @type {ReadonlySet<unknown>} */ (new Set(['auth-expired', 'auth-revoked', 'not-connected']));
/** @param {unknown} failure */
function liveSignedOut(failure) { return LIVE_SIGNED_OUT_KINDS.has(/** @type {LiveFailure|null|undefined} */ (failure)?.kind); }

// The one unreachable check: a failure kind whose first word is one of these means the source could not be
// reached at all, as opposed to a refusal, a limit or an HTTP status, which never fall back to a saved copy.
const LIVE_UNREACHABLE_KINDS = /** @type {ReadonlySet<string>} */ (new Set(['network-error', 'oauth-renewal-network']));
/** @param {unknown} kind */
function liveUnreachableKind(kind) { return typeof kind === 'string' && LIVE_UNREACHABLE_KINDS.has(kind.split(' ')[0]); }
/** @param {unknown} failure */
function liveUnreachable(failure) { return liveUnreachableKind(/** @type {LiveFailure|null|undefined} */ (failure)?.kind); }

// Paint one streamed progress tick. 'listing' → indeterminate bar + running found-count
// (the grand total isn't known until the last page); 'changelog' and the re-resolve phase →
// determinate fill + "N of M" (the SAME bar: a re-resolve is the same per-issue work restarted,
// and the reason for the restart is the live region's job, not this painter's). IMPORTANT:
// this updates ONLY #liveProgressCount (a NON-live span) + the bar's
// aria-valuenow/valuetext — it must NEVER write to #liveConnectStatus (the polite
// aria-live region), or a long pull would flood a screen reader with thousands of
// announcements. Coarse start/cancel/error text is the live region's job (liveConnectSetStatus).
/** @param {LiveProgressView} view @param {Pick<LiveSurface, 'wrap'|'bar'|'fill'|'count'>} surface */
function liveRenderProgress(view, surface) {
  const wrap = document.getElementById(surface.wrap);
  const fill = document.getElementById(surface.fill);
  const count = document.getElementById(surface.count);
  const bar = document.getElementById(surface.bar);
  if (!wrap || !fill || !count || !bar) return;
  if (view.pct !== null) {
    wrap.classList.remove('live-progress-indeterminate');
    fill.style.width = `${view.pct}%`;
    bar.setAttribute('aria-valuenow', String(view.pct));
  } else {
    wrap.classList.add('live-progress-indeterminate');   // animated slide — no known total yet
    fill.style.width = '';
    bar.removeAttribute('aria-valuenow');   // an omitted aria-valuenow IS ARIA's indeterminate signal
  }
  count.textContent = view.text;
  // Mirror the human count into aria-valuetext so a screen reader announces "340 of 2157" /
  // "Listing issues… (7 found)" instead of a bare percent — and so the indeterminate listing
  // phase (no aria-valuenow) still has a spoken description.
  bar.setAttribute('aria-valuetext', view.text);
}

// Reveal + reset the progress block at the start of a pull (indeterminate until the
// first tick), re-enabling the Cancel button a prior cancel disabled, and clearing the
// stale cancel flag so this fresh pull isn't pre-cancelled.
/** @param {LiveSurface} surface @param {string} text */
function liveShowProgress(surface, text) {
  state.liveCancelRequested = false;
  const wrap = document.getElementById(surface.wrap);
  const fill = document.getElementById(surface.fill);
  const count = document.getElementById(surface.count);
  const bar = document.getElementById(surface.bar);
  const cancel = /** @type {HTMLButtonElement|null} */ (document.getElementById(surface.cancel));
  if (cancel) cancel.disabled = false;
  if (fill) fill.style.width = '';
  if (bar) bar.removeAttribute('aria-valuenow');
  if (count) count.textContent = text;
  if (wrap) { wrap.classList.add('live-progress-indeterminate'); wrap.hidden = false; }
  // The dock floats over the live board (non-modal): land keyboard focus on Cancel so Esc /
  // Enter act immediately. The connect surface manages its own focus (form / chooser).
  if (surface.dock && cancel) cancel.focus();
}

/** @param {LiveSurface} surface */
function liveHideProgress(surface) {
  const wrap = document.getElementById(surface.wrap);
  if (wrap) wrap.hidden = true;
}

// Cancel an in-flight pull: flip the local flag, disable the button, ask Rust to stop.
// jira_fetch then rejects with the cancelled failure kind, and liveIngestOutcome discards the
// partial pull (a half-fetched board = wrong metrics) and returns the user to the chooser.
// Best-effort: even if jira_cancel can't be reached, the local flag makes the eventual
// resolution treat the result as cancelled.
/** @param {LiveSource} source @param {LiveSurface} surface */
async function liveCancelPull(source, surface) {
  state.liveCancelRequested = true;
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById(surface.cancel));
  if (btn) btn.disabled = true;
  // Move focus off the now-disabled button to a visible, enabled control the user lands back
  // on (a picker, Disconnect, or the site input). The refresh dock floats over the live board
  // (the picker is in hidden #emptyState), so its `refocus` is empty and focus return is left
  // to liveRefreshBoard's finally (→ the live-board chip).
  const refocus = surface.refocus
    .map((id) => /** @type {HTMLButtonElement|null} */ (document.getElementById(id)))
    .find((/** @type {HTMLButtonElement|null} */ el) => el && el.offsetParent !== null && !el.disabled);
  if (refocus) refocus.focus();
  liveSetStatus(surface, 'Cancelling…');
  try { await source.cancelRead(); } catch (e) {}
}

// Ordinary live pulls report whether a dataset committed. Read failures still reject for the caller to word.
/**
 * @template Request
 * @param {LiveSource<Request>} source @param {Request} request @param {LiveSurface} surface @param {() => boolean} isCurrent
 * @param {boolean} [fresh]
 */
async function liveIngestAndRender(source, request, surface, isCurrent, fresh = false) {
  return liveLoadCommitted(await liveIngestOutcome(source, request, surface, isCurrent, fresh));
}

/** @param {SavedBoardReloadOutcome} outcome */
function liveLoadCommitted(outcome) {
  return outcome.kind === 'fresh' || outcome.kind === 'pending' || (outcome.kind === 'unreachable' && outcome.copy === 'shown');
}

// Shared ingest tail for every live source: the source's read, mapping, normalization and render.
//
// NON-DESTRUCTIVE on failure: the prior dataset stays whole in state until a pull is FULLY ready
// to swap in. `surface` selects where the load is shown (for Jira, LIVE_PROGRESS_TARGETS: connect =
// first connect (in #emptyState); refresh = the dock floating over the live board). Cancel / a
// mapping refusal bail BEFORE any state write. The pull itself writes no dataset state: it hands
// the rows to commitDataset, which keeps the prior dataset whole when the new one is refused (zero
// usable rows after parse, or a throw while normalizing or attaching blocked-time), on every
// surface. `fresh` is true for a newly picked board, project or Project, whose commit resets the
// date range; Refresh and the reload-restore keep their window. A sync in keep mode leaves the
// saved copy on screen when the source cannot be reached.
/**
 * @template Request
 * @param {LiveSource<Request>} source @param {Request} request @param {LiveSurface} surface @param {() => boolean} isCurrent
 * @param {boolean} [fresh] @param {SavedBoardReloadMode|null} [mode] @param {boolean} [allowSavedFallback]
 * @param {LiveBoardStartup} [startup]
 * @returns {Promise<SavedBoardReloadOutcome>}
 */
async function liveIngestOutcome(source, request, surface, isCurrent, fresh = false, mode = null, allowSavedFallback = true, startup) {
  if (!isCurrent()) return { kind: 'superseded' };
  const savedPull = source.savedPull;
  const replayAccount = (startup && savedPull?.currentAccountKey()) ?? null;
  const signInGeneration = source.signInGeneration && source.signInGeneration();
  const discardIfSuperseded = () => {
    if (isCurrent()) return false;
    if (!source.signInGeneration || source.signInGeneration() === signInGeneration) {
      liveHideProgress(surface);
      liveSetStatus(surface, source.copy.discarded);
    }
    return true;
  };
  // The caller's current-generation predicate protects the deferred commit. A CSV or
  // GitHub dataset replacement still gets the existing discard message above; a
  // disconnected credential leaves no message on the newer connect surface.
  // The dock carries its own "Refreshing …" title, so it doesn't also need the coarse
  // "Fetching …" line (the connect surface has no such title → keep it there).
  if (!surface.dock) liveSetStatus(surface, source.copy.reading(request));
  liveShowProgress(surface, source.progress(null).text);
  // A parity-mismatch re-resolve restarts the bar from zero (jira/pull.rs); name why ONCE, on its first
  // tick, through the coarse live region — never per tick, which would re-announce it to a screen
  // reader on every one of the ~100 throttled ticks a big board streams. Not an error: the data
  // stays complete-or-named throughout, only the pull takes longer.
  let noticeNamed = false;
  const onTick = (/** @type {unknown} */ tick) => {
    if (source.signInGeneration && !isCurrent()) return;
    const view = source.progress(tick);
    if (view.notice && !noticeNamed) {
      noticeNamed = true;
      liveSetStatus(surface, view.notice);
    }
    liveRenderProgress(view, surface);
  };
  let answer;
  /** @type {unknown} */
  let failure;
  let failed = false;
  try {
    answer = await source.read(request, onTick, isCurrent);
  } catch (err) {
    failure = err;
    failed = true;
  }
  if (source.signInGeneration && discardIfSuperseded()) return { kind: 'superseded' };
  liveHideProgress(surface);
  if (mode !== null && !source.signInGeneration && !isCurrent()) return { kind: 'superseded' };
  // Cancel covers BOTH orderings: the read that stopped (it rejects with kind 'cancelled' — a neutral
  // outcome, not a failure) and the one that had already finished, whose whole answer arrives
  // after the click (the Rust loop only short-circuits an IN-FLIGHT read, so an already-completed
  // one ignores the flag). Either way the result is discarded (rendering half a board would
  // silently corrupt throughput/WIP/cycle) BEFORE the deferred-commit boundary: nothing has been
  // committed yet (rawRows/columns/normalizeRows/liveBoardConfig are all still the prior
  // dataset), so a cancelled refresh leaves the live board byte-intact with no restore. Match the
  // failure KIND exactly, so a real error that merely mentions "cancel" isn't swallowed as a user
  // cancel.
  if (state.liveCancelRequested || (failed && /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'cancelled')) {
    if (startup) startup.cancelled = true;
    liveSetStatus(surface, source.copy.cancelled);
    return { kind: 'cancelled', sentence: source.copy.cancelled };
  }
  // A read that could not reach the source shows the copy of this board saved on this device instead, when
  // there is one under the signed-in account. Its read and its cause tags are awaits too, each followed by a
  // fence before anything is committed.
  if (startup && savedPull?.key === 'jira') {
    const result = /** @type {Partial<JiraPullResult>|undefined} */ (answer);
    if (result?.partial && !result.issues?.length && Array.isArray(result.errorKinds)) {
      for (const failure of result.errorKinds) liveNoteStartupFailure(startup, 'jira', failure);
    }
  }
  const unreachable = failed ? liveUnreachable(failure) : savedPull?.answerUnreachable(answer);
  if (startup && savedPull && unreachable) {
    startup.unreachable.set(savedPull.key, { id: boardCopyId(savedPull.key, savedPull.identity(request)),
      accountKey: replayAccount, request });
    if (failed) throw failure;
    return { kind: 'unreachable', copy: 'kept' };
  }
  if (allowSavedFallback && savedPull && unreachable) {
    if (mode === 'keep') {
      liveSetStatus(surface, '');
      return { kind: 'unreachable', copy: 'kept' };
    }
    const saved = await loadBoardCopy(boardCopyId(savedPull.key, savedPull.identity(request)));
    if (discardIfSuperseded()) return { kind: 'superseded' };
    if (saved.kind === 'valid' && liveSavedPullAccountFits(/** @type {Required<Pick<LiveSource, 'savedPull'>>} */ (source), saved.record)) {
      const shown = await liveShowSavedPull(source, saved, request, surface, () => !discardIfSuperseded(), fresh, true);
      return shown.kind === 'fresh' ? { kind: 'unreachable', copy: 'shown' } : shown;
    }
  }
  if (failed) throw failure;   // real failure → the caller's friendly-error handler; nothing committed
  // Local data the mapping needs (Jira's cause tags), read here so the ONLY awaits after
  // the read (this one and the saved copy's above) sit before a fence: an await after the commit
  // boundary would reopen the load-generation race. A source without one executes no await here at all, so
  // its checks and its commit follow its answer in the same turn.
  let local;
  if (source.localRead) local = await source.localRead(request, answer);
  if (discardIfSuperseded()) return { kind: 'superseded' };
  const result = liveCommitMapped(source, request, surface, source.map(answer, request, surface.dock, local), fresh, mode !== null);
  if (result.kind === 'refused') return result;
  return result.completion ? { kind: 'pending', completion: result.completion } : { kind: 'fresh' };
}

// ── Commit ── synchronous from the caller's final fence to the end: the mapping, the commit and the
// render are one run, and an await here would reopen the load-generation race. Nothing between the first
// write and the paint can be interrupted, so the dataset is never half this load and half the last
// one. A normalize refusal is the one failure past this boundary, and commitDataset puts the prior
// dataset back whole. A null `request` (a copy shown with no load to replay) writes no restore record
// here: the copy's own committed() hook remembers the board it shows.
/**
 * @template Request
 * @param {LiveSource<Request>} source @param {Request|null} request @param {LiveSurface} surface
 * @param {LiveMappedLoad} mapped @param {boolean} fresh @param {boolean} [trackReload]
 * @returns {LiveBoardCommit}
 */
function liveCommitMapped(source, request, surface, mapped, fresh, trackReload = false) {
  if (mapped.refusal) {
    liveSetStatus(surface, mapped.refusal, true);
    if (mapped.refused) mapped.refused();
    return { kind: 'refused', sentence: mapped.refusal };
  }
  // Refresh re-reads the same board, so it is not a new dataset for the notifications tray.
  // Captured before the commit, whose beginNewDataset clears both sets.
  const carriedChoices = surface.dock ? captureNotifChoices() : null;
  const outcome = commitDataset({ .../** @type {LiveLoadedLoad} */ (mapped).dataset, fresh });
  if (!outcome.ok) {
    if (outcome.error) console.warn('Live board load: normalize failed.', outcome.error);
    const loaded = /** @type {LiveLoadedLoad} */ (mapped);
    const sentence = outcome.error ? loaded.unreadable : loaded.unusable;
    liveSetStatus(surface, sentence, true);
    return { kind: 'refused', sentence };
  }
  // The run's own sentence (reading, or a progress notice) comes down with the commit: a mirrored
  // status stays visible in the chip menu over the loaded board, where it would read as current.
  // Cleared BEFORE the source's `committed` hook, so nothing written from here on is wiped.
  liveSetStatus(surface, '');
  // The commit's beginNewDataset disconnects the prior board's chart observers + renderDashboard's
  // rebuild has upsertChart destroy each prior Chart.js instance as it re-renders on the fresh
  // canvas — the SAME cleanup a new-CSV load gets, so a refresh-in-place doesn't leak. (No
  // up-front teardown: this path keeps the live board up the whole time.)
  if (carriedChoices) restoreNotifChoices(carriedChoices);
  // Remember this load so a reload or a restart can restore it (no token re-entry); a load with
  // nothing to restore forgets which source was loaded last, so a restart must not silently
  // re-pull another source over this dataset.
  if (request !== null) {
    const record = source.restoreRecord(request);
    if (record) liveWriteRestore(source.restoreKey, record);
    else liveForgetRestoreLast();
    if (source.savedPull) {
      const id = boardCopyId(source.savedPull.key, source.savedPull.identity(request));
      liveWriteRestoreBoard(id);
      state.boardShown = { id, rawRows: state.rawRows };
    }
  }
  const completion = mapped.committed?.(trackReload);
  renderDashboard();
  // The header meta line takes the SAME stats-prefix + eject-chip shape as the CSV path
  // — the live board is named where it was loaded and can be unloaded there. The
  // eject means Change board (the #fileStatus listener routes it via liveEjectToChooser while
  // state.liveActive), so its copy says so; Disconnect lives in the chip menu (and the connect screen), never here.
  // The chip names the board when there is one (the identity the live-board chip also
  // shows), else the project of a fallback pull — one name, not project-plus-board, so it
  // fits the pill instead of ellipsizing on an ordinary desktop header.
  // A saved copy's note leads the stats, so a tight header's ellipsis cannot hide it.
  setFileStatus((mapped.statsPrefix || '') + `${state.rows.length} issues` + mapped.statsSuffix, mapped.name, source.ejectCopy);
  return { kind: 'fresh', completion };
}

const LIVE_SAVED_PULL_UNREADABLE = 'Couldn’t connect, and the copy of this board saved on this device could not be shown. Check your connection, then try again.';

// A start that cannot read a source's saved copies says so; each stays until a load of its board replaces it or
// Disconnect deletes it.
/** @type {Record<LiveSavedPullKey, string>} */
const LIVE_SAVED_PULL_UNREADABLE_AT_START = {
  jira: 'The board copy saved on this device could not be read, so it cannot be shown. Once you are connected, loading a board replaces it and Disconnect deletes it.',
  'github-project': 'The Project copy saved on this device could not be read, so it cannot be shown. Once you are connected, loading a Project replaces it and Disconnect deletes it.',
  'github-repository': 'The repository copy saved on this device could not be read, so it cannot be shown. Once you are connected, loading those repositories replaces it and Disconnect deletes it.',
};

// When a pull was made, as the offline note says it: the time, then today, yesterday or its date by
// the local calendar day, with the year only when it is not this year's.
/** @param {string} pulledAt @param {Date} [now] */
function liveSavedPullWhen(pulledAt, now = new Date()) {
  const pulled = new Date(pulledAt);
  const time = pulled.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (pulled.toDateString() === now.toDateString()) return `${time} today`;
  if (pulled.toDateString() === yesterday.toDateString()) return `${time} yesterday`;
  const date = pulled.toLocaleDateString([], pulled.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  return `${time} on ${date}`;
}

// "Offline" names data kept on this device rather than read live; the status line beside it says why.
/** @param {LiveSavedPullRecord} record @param {Date} [now] */
function liveOfflineNote(record, now = new Date()) {
  return `Offline: showing data from ${liveSavedPullWhen(record.pulledAt, now)} · ${record.account}`;
}

// Signed-in access matches the account on the copy. Tagged Projects require the verified ID.
/** @param {Required<Pick<LiveSource, 'savedPull'>>} source @param {Pick<LiveOfflineCopy, 'accountKey'|'githubUserId'>} record */
function liveSavedPullAccountFits(source, record) {
  const accountKey = source.savedPull.currentAccountKey();
  if (accountKey === null) return true;
  if (source.savedPull.key === 'github-project' && record.githubUserId !== undefined) return githubVerifiedProjectCopyMatches(record);
  return accountKey === record.accountKey;
}

// The saved copy as a load to commit. It is live (Refresh and Change board stay) only for a Jira copy
// shown in place of a pull, which has a request to replay. A copy that `syncs` is armed to load fresh by itself once
// its source answers (boardSyncArm); any other copy ends the sync of the one before.
/**
 * @template Request
 * @param {LiveSavedPullValid} saved
 * @param {Awaited<ReturnType<typeof loadCauseTags>>} local @param {Request|null} request @param {boolean} syncs
 * @param {{sync: BoardSync, offline: boolean}} [startup] @param {boolean} [rememberReplay]
 * @returns {LiveLoadedLoad}
 */
function liveSavedPullLoad(saved, local, request, syncs, startup, rememberReplay = true) {
  const { record, payload } = saved;
  return {
    dataset: {
      rawRows: payload.rawRows,
      columns: payload.columns,
      liveBoardConfig: payload.liveBoardConfig,
      githubProject: payload.githubProject,
      githubRepository: payload.githubRepository,
      liveActive: record.source === 'jira' && request !== null,
      csvParseErrors: [],
      currentCsvText: null,
      currentCsvName: record.datasetName,
      blockedFor: r => payload.blockedByKey[r.key] || null,
      causeTags: { key: payload.causeTagsKey, tags: local.tags, readIssue: local.readIssue },
    },
    name: record.name,
    statsPrefix: startup && !startup.offline ? boardSyncProjectStamp(record.pulledAt) : `${liveOfflineNote(record)} · `,
    statsSuffix: record.partial ? ` · partial (${record.partial.failed} failed)` : '',
    unreadable: LIVE_SAVED_PULL_UNREADABLE,
    unusable: LIVE_SAVED_PULL_UNREADABLE,
    // beginNewDataset clears state.livePartial, so the copy's own partial pull is raised again after it.
    committed() {
      if (request === null && rememberReplay) {
        if (record.restore) liveWriteRestore(record.source, record.restore);
        else liveForgetRestoreLast();
      }
      liveWriteRestoreBoard(record.id);
      state.livePartial = record.partial;
      state.liveSavedPullShown = { id: record.id, key: record.source, record, rawRows: state.rawRows };
      state.boardShown = { id: record.id, rawRows: state.rawRows };
      if (startup) boardSyncArmStartupProject(startup.sync);
      else if (syncs) boardSyncArm(record);
      else boardSyncClear();
    },
  };
}

// Show a saved copy: its cause tags are read as they stand now, then the commit runs behind one more fence.
/**
 * @template Request
 * @param {LiveSource<Request>} source @param {LiveSavedPullValid} saved @param {Request|null} request
 * @param {LiveSurface} surface @param {() => boolean} isCurrent @param {boolean} fresh @param {boolean} syncs
 * @param {{sync: BoardSync, offline: boolean}} [startup] @param {boolean} [rememberReplay]
 * @returns {Promise<LiveBoardCommit|{kind: 'superseded'}>}
 */
async function liveShowSavedPull(source, saved, request, surface, isCurrent, fresh, syncs, startup, rememberReplay) {
  const local = await loadCauseTags(saved.payload.causeTagsKey);
  if (!isCurrent() || state.boardCopiesWithdrawn.has(saved.record.id)
    || !liveSavedPullAccountFits(liveSavedPullSourceOf(saved.record.source).source, saved.record)) return { kind: 'superseded' };
  return liveCommitMapped(source, request, surface, liveSavedPullLoad(saved, local, request, syncs, startup, rememberReplay), fresh);
}

// The one test of whether a saved copy is on screen: the record of the last one shown counts only while its rows
// are still the dataset's, so a re-derivation of the same rows keeps it and any other dataset drops it.
/** @returns {LiveSavedPullShown|null} */
function liveSavedPullOnScreen() {
  const shown = state.liveSavedPullShown;
  return shown && shown.rawRows === state.rawRows ? shown : null;
}

// The source holding each saved copy and the surface its copy is shown on.
/** @param {LiveSavedPullKey} key @returns {{source: LiveSource & Required<Pick<LiveSource, 'savedPull'>>, surface: LiveSurface}} */
function liveSavedPullSourceOf(key) {
  if (key === 'jira') return { source: JIRA_SOURCE, surface: LIVE_PROGRESS_TARGETS.connect };
  return key === 'github-project' ? { source: GITHUB_SOURCE, surface: GITHUB_SURFACE }
    : { source: GITHUB_REPOSITORY_SOURCE, surface: GITHUB_REPOSITORY_SURFACE };
}

// The start-screen offer a source's copies have: repository copies have none.
/** @param {LiveSavedPullKey} key @returns {LiveOfferKey|null} */
function liveOfferKeyOf(key) {
  return key === 'github-repository' ? null : key;
}

// Withdraw a source's offer when the copy it offers matches, and answer that copy, else null.
/** @param {LiveSavedPullKey} key @param {(copy: LiveOfflineCopy) => boolean} matches @returns {LiveOfflineCopy|null} */
function liveWithdrawSavedPullOffer(key, matches) {
  const offerKey = liveOfferKeyOf(key);
  const offered = offerKey && state.liveOfflineCopies[offerKey];
  if (!offerKey || !offered || !matches(offered)) return null;
  state.liveOfflineCopies[offerKey] = null;
  liveRenderSavedPullOffer(offerKey);
  return offered;
}

// Capture ownership before any startup I/O. Only a startup-owned guard advances the expected token.
function liveBoardStartupContext() {
  const preferred = liveReadRestoreBoard();
  const jiraFlow = state.liveCredentialGeneration;
  const githubFlow = state.githubSignInGeneration;
  const generation = state.loadGeneration;
  let token = state.liveLoadGuardToken;
  const legacySource = preferred === null ? Object.keys(LIVE_RESTORE_KEYS).find(key =>
    liveRestoreIsLast(/** @type {LiveRestoreKey} */ (key))) : undefined;
  const legacy = legacySource ? liveSavedPullSourceOf(/** @type {LiveSavedPullKey} */ (legacySource)).source : null;
  const listing = refreshBoardCopies();
  /** @type {LiveBoardStartup} */
  const startup = {
    preferred: preferred ?? (legacy ? liveRestoreRecordId(legacy) : null),
    listing,
    cancelled: false,
    excluded: new Set(),
    unreachable: new Map(),
    current: () => jiraFlow === state.liveCredentialGeneration && githubFlow === state.githubSignInGeneration
      && generation === state.loadGeneration && token === state.liveLoadGuardToken,
    acquired: owner => { token = owner; },
  };
  return startup;
}

// Sign-in checks can settle in either order. Replay Jira before GitHub, then recover locally.
function liveBoardStartup() {
  const startup = liveBoardStartupContext();
  /** @type {Promise<unknown>} */
  let jiraReplay = Promise.resolve();
  /** @type {Promise<LiveSavedPullMode>} */
  const jiraStart = new Promise(resolve => { jiraReplay = rehydrateLiveSession(resolve, false, undefined, startup); });
  /** @type {Promise<unknown>} */
  let githubReplay = Promise.resolve();
  /** @type {Promise<LiveSavedPullMode>} */
  const githubStart = new Promise(resolve => { githubReplay = rehydrateGithubSession(jiraReplay, resolve, startup); });
  liveShowSavedPullAtStart([
    { source: JIRA_SOURCE, surface: LIVE_PROGRESS_TARGETS.connect, start: jiraStart },
    { source: GITHUB_SOURCE, surface: GITHUB_SURFACE, start: githubStart },
    { source: GITHUB_REPOSITORY_SOURCE, surface: GITHUB_REPOSITORY_SURFACE, start: githubStart },
  ], startup, Promise.all([jiraReplay, githubReplay]));
  return { jiraRehydrated: jiraReplay, githubStart };
}

/** @param {LiveSavedPullRecord} record @param {LiveBoardStartup} startup @param {LiveSavedPullMode} mode */
function liveStartupCopyFits(record, startup, mode) {
  const key = record.source;
  const source = liveSavedPullSourceOf(key).source;
  if (!mode || startup.excluded.has(key) || liveStartupBlocked(key, record.id) || state.boardCopiesWithdrawn.has(record.id)) return false;
  if (!liveSavedPullAccountFits(source, record)) return false;
  if (key === 'jira' && liveSavedPullStart(state.liveCredentialStatus) !== mode) return false;
  if (mode !== 'connected') return mode !== 'offer';
  if (source.savedPull.currentAccountKey() === null) return false;
  return key !== 'github-project' || (githubVerifiedProjectCopyMatches(record) &&
    (record.restore === null || source.savedPull.restoredIdentity(record.restore) === record.identity));
}

// The newest of several saved copies, by when each was pulled; null when there is none.
/** @param {LiveSavedPullRecord[]} records @returns {LiveSavedPullRecord|null} */
function liveLatestSavedPull(records) {
  return records.reduce((/** @type {LiveSavedPullRecord|null} */ latest, record) =>
    latest === null || Date.parse(record.pulledAt) > Date.parse(latest.pulledAt) ? record : latest, null);
}

/** @param {LiveSavedPullStart[]} starts @param {LiveBoardStartup} startup @param {Promise<unknown>} replaysSettled */
async function liveShowSavedPullAtStart(starts, startup, replaysSettled) {
  const listing = await startup.listing;
  const copies = 'copies' in listing ? listing.copies : [];
  const ids = copies.map(copy => copy.id);
  if (startup.preferred && startup.preferred !== 'chooser') {
    ids.unshift(startup.preferred);
  }
  const orderedIds = [...new Set(ids)];
  const unreadable = new Set('unreadable' in listing ? listing.unreadable.filter(id => typeof id === 'string') : []);
  /** @type {Map<string, LiveSavedPullLookup>} */
  const offered = new Map();
  const entries = await Promise.all(starts.map(async entry => {
    const { source } = entry;
    const mode = await entry.start;
    const key = source.savedPull.key;
    const offerKey = liveOfferKeyOf(key);
    if (!mode || liveStartupBlocked(key)) return { ...entry, mode };
    if (offerKey && mode !== 'connected') {
      const candidates = copies.filter(copy => copy.source === key && liveSavedPullAccountFits(source, copy));
      const newest = liveLatestSavedPull(candidates);
      const offerIds = new Set([startup.preferred, newest?.id, ...candidates.map(copy => copy.id)]);
      for (const id of offerIds) {
        if (!id || boardCopyKey(id) !== key) continue;
        const saved = await loadBoardCopy(id);
        offered.set(id, saved);
        if (saved.kind === 'invalid') unreadable.add(id);
        if (saved.kind !== 'valid' || !liveSavedPullAccountFits(source, saved.record)) continue;
        liveOfferSavedPull(offerKey, saved.record);
        break;
      }
    }
    if ('failed' in listing || [...unreadable].some(id => liveRestoreBoardKey(id) === key)) {
      liveSavedPullSetStatus(key, LIVE_SAVED_PULL_UNREADABLE_AT_START[key]);
    }
    return { ...entry, mode };
  }));
  await replaysSettled;
  if (state.rows.length || startup.cancelled || startup.preferred === 'chooser') return;
  await withLiveLoadResult(async () => {
    for (const id of orderedIds) {
      const entry = entries.find(({ source }) => source.savedPull.key === boardCopyKey(id));
      if (!entry || entry.mode === 'offer' || !entry.mode || startup.excluded.has(entry.source.savedPull.key)) continue;
      const { source, surface, mode } = entry;
      const saved = offered.get(id) ?? await loadBoardCopy(id, record => liveStartupCopyFits(record, startup, mode));
      if (!startup.current()) return;
      if (saved.kind === 'invalid') liveSavedPullSetStatus(source.savedPull.key, LIVE_SAVED_PULL_UNREADABLE_AT_START[source.savedPull.key]);
      if (saved.kind !== 'valid' || !liveStartupCopyFits(saved.record, startup, mode)) continue;
      const current = () => startup.current() && liveStartupCopyFits(saved.record, startup, mode);
      const replay = startup.unreachable.get(saved.record.source);
      // A matched connected Jira replay keeps its Refresh, Change board and Disconnect controls.
      const request = mode === 'connected' && saved.record.source === 'jira' && replay?.id === id
        && replay.accountKey === saved.record.accountKey ? replay.request : null;
      const shown = await liveShowSavedPull(source, saved, request, surface, current, request === null,
        mode === 'show' || !!replay, undefined, false);
      if (shown.kind === 'fresh' || !startup.current()) return;
    }
  }, startup);
}

// Offer a saved copy from its source's start screen, unless another account is signed in to that source.
/** @param {LiveOfferKey} key @param {LiveOfflineCopy} record */
function liveOfferSavedPull(key, record) {
  if (!liveSavedPullAccountFits(liveSavedPullSourceOf(key).source, record)) return;
  const { id, name, pulledAt, account, accountKey, githubUserId } = record;
  state.liveOfflineCopies[key] = { id, name, pulledAt, account, accountKey, githubUserId };
  liveRenderSavedPullOffer(key);
}

// The offer banner in the source's credential notice: shown while a copy is offered and the source is not connected.
/** @param {LiveOfferKey} key */
function liveRenderSavedPullOffer(key) {
  const notice = document.getElementById(key === 'jira' ? 'liveCredentialNotice' : 'githubCredentialNotice');
  if (!notice) return;
  notice.querySelector(`[data-saved-pull="${key}"]`)?.remove();
  const copy = state.liveOfflineCopies[key];
  const connected = key === 'jira' ? state.liveCredentialStatus?.connected === true : !!state.githubLogin;
  if (!copy || connected) return;
  const banner = liveCredentialBanner(notice, {
    failed: false,
    message: `A copy of ${copy.name} from ${liveSavedPullWhen(copy.pulledAt)} · ${copy.account} is saved on this device.`,
    action: key === 'jira' ? 'Show saved board' : 'Show saved Project',
    danger: false,
    onAction: () => liveOpenSavedPull(copy.id),
  });
  banner.dataset.savedPull = key;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn btn-ghost btn-danger';
  remove.textContent = 'Delete saved copy';
  remove.addEventListener('click', () => liveDeleteSavedPull(copy.id));
  /** @type {Element} */ (banner.querySelector('.pb-body')).appendChild(remove);
}

// Delete one saved copy from this device, with no connection. A copy on screen leaves first, so nothing shown outlives
// its record, and the copy is withdrawn before the delete starts, which retires an open of it still pending; a refused
// delete offers the copy again, says so and answers the storage error's name. A delete that lands answers null.
/** @param {string} id @returns {Promise<string|null>} */
async function liveDeleteSavedPull(id) {
  const key = boardCopyKey(id);
  state.boardCopiesWithdrawn.add(id);
  const sync = state.boardSync;
  if (sync?.startupProject && sync.id === id) boardSyncRetireStartupProject();
  else if (liveSavedPullOnScreen()?.id === id) ejectLoadedDataset({ forgetRestore: true });
  if (key === 'github-project') githubStopWithdrawnStartupProject(id);
  const offered = liveWithdrawSavedPullOffer(key, copy => copy.id === id);
  try {
    await deleteBoardCopy(id);
  } catch (e) {
    state.boardCopiesWithdrawn.delete(id);
    const offerKey = liveOfferKeyOf(key);
    if (offerKey && offered) liveOfferSavedPull(offerKey, offered);
    const error = savedPullErrorName(e);
    liveSavedPullSetStatus(key, `Could not delete the copy saved on this device (${error}). Press Delete saved copy again, or Disconnect.`);
    return error;
  }
  liveWithdrawSavedPullOffer(key, copy => copy.id === id);
  return null;
}

// Open a saved copy, with no connection. It runs as a load, so it waits its turn and yields to anything that moves on
// meanwhile: another load, a dataset commit, a sign-in change, or the copy's deletion. A copy saved under another
// account than the one signed in to its source is never shown. A copy opened while its source's saved sign-in could not
// be checked loads fresh by itself once it can; one opened deliberately while signed in does not.
/** @param {string} id */
async function liveOpenSavedPull(id) {
  const key = boardCopyKey(id);
  const { source, surface } = liveSavedPullSourceOf(key);
  const signInGeneration = () => key === 'jira' ? state.liveCredentialGeneration : state.githubSignInGeneration;
  const open = async () => {
    const owner = state.liveLoadGuardToken;
    const loadGeneration = state.loadGeneration;
    const signIn = signInGeneration();
    const isCurrent = () => owner === state.liveLoadGuardToken && loadGeneration === state.loadGeneration
      && signIn === signInGeneration() && !state.boardCopiesWithdrawn.has(id);
    const saved = await loadBoardCopy(id);
    if (saved.kind === 'valid' && liveSavedPullAccountFits(source, saved.record)) {
      await liveShowSavedPull(source, saved, null, surface, isCurrent, true, boardSyncSignIn(key) === 'unverified');
      return;
    }
    if (saved.kind === 'valid') {
      if (isCurrent()) liveSavedPullSetStatus(key, key === 'github-project' && saved.record.githubUserId !== undefined
        ? 'This saved Project is unavailable for the current GitHub sign-in. Check your sign-in, or Disconnect to delete saved GitHub copies.'
        : `The copy of ${saved.record.name} was saved under ${saved.record.account}, so it is not shown while another account is signed in. Disconnect deletes it.`);
      return;
    }
    liveWithdrawSavedPullOffer(key, copy => copy.id === id);
    liveSavedPullSetStatus(key, LIVE_SAVED_PULL_UNREADABLE);
  };
  if (key !== 'jira') await githubWithLoadGuard(open);
  else if (!await withLiveLoadGuard(open)) liveSavedPullSetStatus(key, 'Another load is running. Try again when it finishes.');
}

// Apply the current sign-in to copies already offered or displayed, before storage cleanup can settle.
/** @param {LiveSavedPullKey[]} keys */
function liveWithdrawSavedPullOfOtherAccount(keys) {
  for (const key of keys) liveWithdrawSavedPullOffer(key, copy => !liveSavedPullAccountFits(liveSavedPullSourceOf(key).source, copy));
  const shown = liveSavedPullOnScreen();
  if (shown && keys.includes(shown.key) && !liveSavedPullAccountFits(liveSavedPullSourceOf(shown.key).source, shown.record)) {
    ejectLoadedDataset({ forgetRestore: true });
  }
}

// Keep each source’s replay details alongside the exact board preference.
const LIVE_RESTORE_KEYS = {
  jira: 'flowgauge.liveRestore.jira',
  'github-project': 'flowgauge.liveRestore.githubProject',
  'github-repository': 'flowgauge.liveRestore.githubRepository',
};
const LIVE_RESTORE_LAST_KEY = 'flowgauge.liveRestore.last';
const LIVE_RESTORE_BOARD_KEY = 'flowgauge.liveRestore.lastBoard';

/** @param {unknown} id @returns {LiveSavedPullKey|null} */
function liveRestoreBoardKey(id) {
  if (typeof id !== 'string') return null;
  const separator = id.indexOf('|');
  const key = boardCopyKey(id);
  return separator > 0 && id.slice(separator + 1).trim() && Object.hasOwn(LIVE_RESTORE_KEYS, key) ? key : null;
}

function liveReadRestoreBoard() {
  try {
    const value = localStorage.getItem(LIVE_RESTORE_BOARD_KEY);
    return value === 'chooser' || liveRestoreBoardKey(value) ? value : null;
  } catch (e) { return null; }
}

/** @param {string} id */
function liveWriteRestoreBoard(id) {
  try { localStorage.setItem(LIVE_RESTORE_BOARD_KEY, id); } catch (e) {}
}

/** @param {LiveSource} source @param {any} [record] */
function liveRestoreRecordId(source, record = liveReadRestore(source.restoreKey)) {
  const identity = source.savedPull?.restoredIdentity(record);
  return identity ? boardCopyId(source.restoreKey, identity) : null;
}

/** @param {LiveSource} source @param {any} record @param {LiveBoardStartup} [startup] */
function liveShouldReplay(source, record, startup) {
  const preferred = startup ? startup.preferred : liveReadRestoreBoard();
  const id = liveRestoreRecordId(source, record);
  // A copy chosen without reload details clears the replay marker, even if an older record names its ID.
  return id !== null && liveRestoreIsLast(source.restoreKey) && !liveStartupBlocked(source.restoreKey, id) &&
    (preferred === null || preferred === id);
}
/** @param {LiveRestoreKey} key @param {unknown} record */
function liveWriteRestore(key, record) {
  try {
    localStorage.removeItem(LIVE_RESTORE_LAST_KEY);
    localStorage.setItem(LIVE_RESTORE_KEYS[key], JSON.stringify(record));
    localStorage.setItem(LIVE_RESTORE_LAST_KEY, key);
  } catch (e) {}
}
// The stored record as parsed, or null when there is none or it cannot be read. It is untrusted: each source's
// restoreRequest checks it.
/** @param {LiveRestoreKey} key @returns {any} */
function liveReadRestore(key) {
  try { return JSON.parse(localStorage.getItem(LIVE_RESTORE_KEYS[key]) || 'null'); } catch (e) { return null; }
}
/** @param {LiveRestoreKey} key */
function liveRestoreIsLast(key) {
  try { return localStorage.getItem(LIVE_RESTORE_LAST_KEY) === key; } catch (e) { return false; }
}
// Forget the legacy marker but keep each source’s replay details.
function liveForgetRestoreLast() {
  try { localStorage.removeItem(LIVE_RESTORE_LAST_KEY); } catch (e) {}
}
function liveRememberChooser() {
  liveWriteRestoreBoard('chooser');
  liveForgetRestoreLast();
}

// Disconnect forgets its sources’ choices, including a matching exact preference.
/** @param {...LiveRestoreKey} keys */
function liveForgetRestore(...keys) {
  try {
    if (keys.some(liveRestoreIsLast)) liveForgetRestoreLast();
    const key = liveRestoreBoardKey(liveReadRestoreBoard());
    if (key && keys.includes(key)) localStorage.removeItem(LIVE_RESTORE_BOARD_KEY);
    for (const key of keys) localStorage.removeItem(LIVE_RESTORE_KEYS[key]);
  } catch (e) {}
}

// The fence a restart recovery runs inside, captured when the restart begins: `recover` runs only
// while no sign-out, dataset commit or other load has moved on since.
/** @param {Pick<LiveSource, 'signInGeneration'>} source */
function liveRestartFence(source) {
  const unmoved = liveCurrentLoad(source);
  const loadGuardToken = state.liveLoadGuardToken;
  /** @template T @param {(isCurrent: () => boolean) => T} recover */
  return async function (recover) {
    // A load may start and fail without committing a dataset. Its guard token still retires
    // this startup continuation, even if the dataset generation did not move.
    if (!unmoved() || loadGuardToken !== state.liveLoadGuardToken || state.liveLoading) return;
    const held = await withLiveLoadResult(() => {
      const owner = state.liveLoadGuardToken;
      return recover(() => unmoved() && owner === state.liveLoadGuardToken);
    });
    return held?.value;
  };
}

/** @param {LiveRestoreKey} key */
const liveStartupBlockKey = key => key === 'jira' ? 'flowgauge.liveRestore.blockJira' : 'flowgauge.liveRestore.blockGithub';

// After a failed Disconnect deletion, only a new exact choice can reopen a blocked copy automatically.
/** @param {LiveRestoreKey} key @param {string|null} [id] */
function liveStartupBlocked(key, id = null) {
  try {
    return localStorage.getItem(liveStartupBlockKey(key)) !== null
      && (id === null || liveReadRestoreBoard() !== id);
  } catch (e) { return true; }
}

/** @type {Map<string, symbol>} */
const liveCopyDeletions = new Map();

/** @param {LiveSavedPullKey[]} keys @returns {Promise<string[]>} */
async function liveDeleteCopiesOnDisconnect(keys) {
  const key = liveStartupBlockKey(keys[0]);
  const owner = Symbol();
  liveCopyDeletions.set(key, owner);
  const errors = [];
  try { localStorage.setItem(key, 'blocked'); } catch (e) {
    errors.push('Could not prevent automatic reopening of saved copies if deletion fails.');
  }
  try {
    await deleteBoardCopiesOf(keys);
    if (liveCopyDeletions.get(key) === owner) {
      try { localStorage.removeItem(key); } catch (e) {
        errors.push('The saved board copies were deleted, but automatic reopening is still blocked.');
      }
    }
  } catch (e) {
    errors.push(`Could not delete the board copy saved on this device (${savedPullErrorName(e)}).`);
  } finally {
    if (liveCopyDeletions.get(key) === owner) liveCopyDeletions.delete(key);
  }
  return errors;
}

/** @param {LiveBoardStartup|undefined} startup @param {LiveRestoreKey} key @param {unknown} failure */
function liveNoteStartupFailure(startup, key, failure) {
  if (!startup) return;
  const { kind, status } = /** @type {LiveFailure} */ (Object(failure));
  if (kind === 'cancelled') startup.cancelled = true;
  const code = typeof kind === 'string' ? kind.split(' ')[0] : '';
  const refused = LIVE_SIGNED_OUT_KINDS.has(code) || ['auth-failed', 'auth-lapsed', 'oauth-renewal-auth-failed',
    'forbidden', 'access-denied', 'repository-unreadable', 'project-unreadable'].includes(code)
    || (code === 'http-status' && (status === 401 || status === 403));
  if (refused) {
    startup.excluded.add(key);
    if (key !== 'jira') {
      startup.excluded.add('github-project');
      startup.excluded.add('github-repository');
    }
  }
}

// Re-pull the validated preference. An ordinary failure leaves recovery to the local pass.
/** @param {LiveSource} source @param {LiveSurface} surface @param {() => boolean} isCurrent
 * @param {LiveBoardStartup} [startup] @returns {Promise<SavedBoardReloadOutcome|null>} */
async function liveRecoverBoard(source, surface, isCurrent, startup) {
  const record = liveReadRestore(source.restoreKey);
  if (!liveShouldReplay(source, record, startup)) return null;
  try {
    const request = await source.restoreRequest(record, isCurrent);
    if (!isCurrent()) return { kind: 'superseded' };
    if (!request) return null;
    return await liveIngestOutcome(source, request, surface, isCurrent, false, null, true, startup);
  } catch (e) {
    if (!isCurrent()) return { kind: 'superseded' };
    liveNoteStartupFailure(startup, source.restoreKey, e);
    if (/** @type {LiveFailure|null|undefined} */ (e)?.kind === 'shared-pool-exhausted') throw e;
    return null;
  }
}

// A load in flight refuses the eject — don't tear the dashboard out from under it. The Filters drawer's
// Source "Change ..." asks this BEFORE it closes the drawer, so a refused eject leaves the drawer open.
/** @param {LiveSource|null} source @returns {boolean} */
function liveEjectRefused(source) {
  return !!source && state.liveLoading && !source.ejectAbandonsLoad;
}

// The live source whose board or Project is showing, or null on the CSV / sample path.
function loadedLiveSource() {
  if (state.liveActive) return JIRA_SOURCE;
  if (state.githubProject) return GITHUB_SOURCE;
  if (state.githubRepository) return GITHUB_REPOSITORY_SOURCE;
  return null;
}

// Boards navigation keeps the choice. Automatic withdrawal forgets it so another saved board can open at startup.
/** @param {LiveSource|null} source @param {{keepRestore?: boolean, forgetRestore?: boolean}} [options] */
function liveEjectToChooser(source, { keepRestore = false, forgetRestore = false } = {}) {
  if (liveEjectRefused(source)) return;
  liveReturnToEmpty();
  if (keepRestore || forgetRestore || source?.ejectAbandonsLoad) state.loadGeneration++;
  if (forgetRestore) {
    try { localStorage.removeItem(LIVE_RESTORE_BOARD_KEY); } catch (e) {}
    liveForgetRestoreLast();
  } else if (!keepRestore) liveRememberChooser();
  source?.backToChooser();
  if (!source || keepRestore) {
    const selectedTab = /** @type {HTMLElement|null} */ (document.querySelector('#connectSourceCard [role="tab"][aria-selected="true"]'));
    (selectedTab || document.getElementById('uploadCsvBtn') || document.getElementById('loadSampleBtn'))?.focus();
  }
}

/** @param {{keepRestore?: boolean, forgetRestore?: boolean}} [options] */
function ejectLoadedDataset(options) {
  liveEjectToChooser(loadedLiveSource(), options);
}

// Mount one header source chip and its empty menu from a source's chip descriptor, DESKTOP ONLY:
// both are INJECTED under IS_DESKTOP, so the web build's DOM genuinely lacks them. Returns the menu
// element for the source to write its own markup into, or null when there is no strip to mount
// into or the chip is already mounted.
/** @param {LiveChip} chip */
function liveMountSourceChip(chip) {
  if (!IS_DESKTOP) return null;
  const strip = document.getElementById('viewmodeStrip');
  if (!strip || document.getElementById(chip.btn)) return null;
  const btn = document.createElement('button');
  btn.id = chip.btn;
  btn.type = 'button';
  btn.className = 'btn btn-ghost snapshot-btn live-board-btn';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', chip.menu);
  btn.style.display = 'none';   // shown by liveRenderSourceChip once the source has a view to paint
  setHtml(btn, html`<span class="live-dot" aria-hidden="true"></span><span class="live-board-name sb-label"></span>${icon('chevron-down')}`);
  const nameEl = /** @type {HTMLElement} */ (btn.querySelector('.live-board-name'));
  nameEl.id = chip.name;
  nameEl.textContent = chip.initialName;
  // Lead the DATA cluster with the board chip: it's a "which data am I
  // looking at" control + the live-status dot, so it belongs in the LEFT/data cluster with
  // the breakdown lens, ahead of the flex spacer, not in the right/tools cluster.
  // anchorToLiveChip is position-based + viewport-clamped, so the menu/dock track the chip
  // wherever it sits. The view tabs sit at the head of the strip, so the chip inserts
  // before the breakdown label rather than at position 0 — a bare prepend would park a
  // data control ahead of the primary navigation.
  // Behind the live-board chip when one exists, ahead of the breakdown label otherwise: the
  // data cluster, where "what am I connected to" controls sit.
  const after = chip.after && document.getElementById(chip.after);
  const bdLabel = strip.querySelector('.viewmode-label');
  if (after) after.after(btn); else if (bdLabel) strip.insertBefore(btn, bdLabel); else strip.prepend(btn);

  const menu = document.createElement('div');
  menu.id = chip.menu;
  menu.className = chip.menuClass;
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', chip.menuLabel);
  // Directly after the Tools panel, so Tab from the menu's last action continues into the page; outside
  // .sticky-top, whose backdrop-filter would capture the menu's fixed position.
  /** @type {HTMLElement} */ (document.getElementById('toolsPanel')).after(menu);
  setPopoverInert(menu, false);   // closed ⇒ its controls are out of the tab order and the a11y tree

  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (menu.classList.contains('open')) liveCloseChipMenu(chip);
    else liveOpenChipMenu(chip);
  });
  // Click-away and focus leaving, both by exclusion (the chip + menu), and Esc close it.
  document.addEventListener('click', e => {
    if (!menu.classList.contains('open')) return;
    if (!(e.target instanceof Element)) return;   // non-Element targets (synthetic dispatch) have no .closest()
    if (e.target.closest(`#${chip.menu}`) || e.target.closest(`#${chip.btn}`)) return;
    liveCloseChipMenu(chip);
  });
  document.addEventListener('focusin', e => {
    if (menu.classList.contains('open') && !menu.contains(/** @type {Node|null} */ (e.target)) && !btn.contains(/** @type {Node|null} */ (e.target))) liveCloseChipMenu(chip);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !menu.classList.contains('open')) return;
    liveCloseChipMenu(chip);   // setPopoverInert restores focus to the chip when it was inside the menu
    if (chip.escRefocus) btn.focus();
  });
  return menu;
}

/** @param {LiveChip} chip */
function liveOpenChipMenu(chip) {
  const panel = document.getElementById(chip.menu);
  const btn = document.getElementById(chip.btn);
  if (!panel || !btn) return;
  closeHeaderPopovers();     // mutually exclusive header popovers — see closeHeaderPopovers
  chip.anchor(panel, btn);
  panel.classList.add('open');
  setPopoverInert(panel, true);
  btn.setAttribute('aria-expanded', 'true');
  // The first action that can take focus: focus() on a hidden or disabled one would leave it on the chip.
  Array.from(panel.querySelectorAll('button')).find(action => !action.disabled && action.getClientRects().length)?.focus();
}

/** @param {Pick<LiveChip, 'menu'|'btn'>} chip */
function liveCloseChipMenu(chip) {
  const panel = document.getElementById(chip.menu);
  panel?.classList.remove('open');
  if (panel) setPopoverInert(panel, false, document.getElementById(chip.btn));
  document.getElementById(chip.btn)?.setAttribute('aria-expanded', 'false');
}

// Show and name a chip, or hide it: `view` is null to hide, else { name, tip, label }. No-op on
// web / pre-init (the chip is never injected there).
/** @param {Pick<LiveChip, 'btn'|'name'>} chip @param {LiveChipView|null} view */
function liveRenderSourceChip(chip, view) {
  const btn = document.getElementById(chip.btn);
  if (!btn) return;
  btn.style.display = view ? '' : 'none';
  if (!view) return;
  const nameEl = document.getElementById(chip.name);
  if (nameEl) nameEl.textContent = view.name;   // textContent — board names are user-controlled
  btn.dataset.iconTip = view.tip;
  btn.setAttribute('aria-label', view.label);
}
