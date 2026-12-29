// ============================================================================
// BOARD SWITCHER — the header's list of the boards saved on this device
// ============================================================================
// Desktop only: mountBoardSwitcher runs under IS_DESKTOP, so the web build's DOM has neither the trigger nor the panel.
// The list is state.boardCopies, which refreshBoardCopies keeps. Picking a board loads it fresh when its source is
// signed in and the copy holds the details to load it again, and otherwise opens its saved copy; a source that cannot
// be reached falls back to that copy inside the load itself. Picking the saved copy on screen tries to load it fresh
// now (01i-board-sync.js), with the panel kept open. Every stored string reaches the page through `html`.

/** @type {Record<LiveSavedPullKey, string>} */
const BOARD_SWITCHER_SOURCES = { jira: 'Jira', 'github-project': 'GitHub Project', 'github-repository': 'GitHub repository' };
const BOARD_SWITCHER_NO_RESTORE = 'Opens its saved copy. Load this board once from the Jira screen to load it fresh from here.';

// The rows the panel shows, by the index their buttons carry, and a sentence an action left, shown until the panel
// closes in place of the list's own status.
/** @type {LiveSavedPullRecord[]} */
let boardSwitcherRows = [];
/** @type {{text: string, error: boolean}|null} */
let boardSwitcherNotice = null;

// A board as its row names it: a Jira board by its board, which its pull's name leads with "live: ", a Project by its
// name, and a set of repositories by their names.
/** @param {LiveSavedPullRecord} copy */
function boardSwitcherName(copy) {
  if (copy.source === 'github-repository') return copy.repositories.join(', ') || copy.name;
  return copy.source === 'jira' ? copy.name.replace(/^live: /, '') : copy.name;
}

// What the current row says: a fresh board shows now, and a saved copy says whether it loads fresh, by itself or when
// picked.
/** @param {LiveSavedPullRecord} copy */
function boardSwitcherCurrentDetail(copy) {
  if (liveSavedPullOnScreen()?.id !== copy.id) return 'Showing now';
  if (boardSyncLive()) return `Saved copy shown. It loads fresh by itself once ${BOARD_SYNC_SOURCES[copy.source]} can be reached. Pick it to try now.`;
  return boardSyncLoadable() ? 'Saved copy shown. Pick it to load it fresh.' : 'Saved copy shown.';
}

/** @param {LiveSavedPullRecord} copy @param {number} index @param {boolean} current */
function boardSwitcherRow(copy, index, current) {
  const name = boardSwitcherName(copy);
  const body = html`<span class="board-switcher-name">${name}</span><span class="board-switcher-meta"><span class="board-switcher-source">${BOARD_SWITCHER_SOURCES[copy.source]}</span><span class="board-switcher-detail">${copy.account}</span></span>${
    copy.source === 'github-project' && copy.repositories.length ? html`<span class="board-switcher-detail">${copy.repositories.join(', ')}</span>` : null
  }<span class="board-switcher-detail">${current ? boardSwitcherCurrentDetail(copy) : `Saved ${liveSavedPullWhen(copy.pulledAt)}`}</span>${
    copy.restore === null ? html`<span class="board-switcher-detail">${BOARD_SWITCHER_NO_RESTORE}</span>` : null}`;
  const pick = html`<button type="button" class="board-switcher-pick${current ? ' board-switcher-current' : ''}" data-index="${index}"${
    current ? html` aria-current="true"` : null}>${body}</button>`;
  return html`<li class="board-switcher-row">${current && boardSyncLoadable()?.id !== copy.id
    ? html`<div class="board-switcher-current" aria-current="true">${body}</div>` : pick}<button type="button" class="btn btn-ghost btn-danger board-switcher-delete" data-index="${index}" aria-label="Delete saved copy of ${name}">Delete</button></li>`;
}

/** @param {BoardCopiesListing|null} listing @param {number} otherAccount @param {boolean} unverifiedProjects
 * @returns {{text: string, error: boolean}} */
function boardSwitcherStatus(listing, otherAccount, unverifiedProjects) {
  if (boardSwitcherNotice) return boardSwitcherNotice;
  if (!listing) return { text: '', error: false };
  if ('failed' in listing) {
    return { text: `The boards saved on this device could not be read (${listing.failed}). Restart the app to try again.`, error: true };
  }
  const unreadable = listing.unreadable.length;
  if (unreadable === 1) return { text: '1 saved board on this device could not be read, so it is not listed.', error: false };
  if (unreadable > 1) return { text: `${unreadable} saved boards on this device could not be read, so they are not listed.`, error: false };
  if (unverifiedProjects) return { text: 'Saved Projects that need a verified GitHub account are hidden. Check your GitHub sign-in.', error: false };
  if (otherAccount === 1) return { text: '1 board saved under another account is not listed while you are signed in. Disconnect deletes it.', error: false };
  if (otherAccount > 1) return { text: `${otherAccount} boards saved under another account are not listed while you are signed in. Disconnect deletes them.`, error: false };
  if (!listing.copies.length) {
    return { text: 'No boards are saved on this device yet. Load a Jira board, GitHub Project or GitHub repository and it is listed here.', error: false };
  }
  return { text: '', error: false };
}

/** @param {HTMLElement} panel */
function boardSwitcherFocusFirst(panel) {
  const target = panel.querySelector('.board-switcher-pick') || document.getElementById('boardSwitcherConnect');
  /** @type {HTMLElement|null} */ (target)?.focus();
}

// Paint the trigger's count and the panel from state.boardCopies. A board is current while the rows it was loaded
// with are still the dataset's. Focus that was in the panel stays in it.
function renderBoardSwitcher() {
  const panel = document.getElementById('boardSwitcherPanel');
  if (!panel) return;
  const listing = state.boardCopies;
  const copies = listing && 'copies' in listing ? listing.copies : [];
  boardSwitcherRows = copies.filter(copy => liveSavedPullAccountFits(liveSavedPullSourceOf(copy.source).source, copy));
  const otherAccount = copies.length - boardSwitcherRows.length;
  const unverifiedProjects = !!state.githubLogin && state.githubUserId === null
    && copies.some(copy => copy.source === 'github-project' && copy.githubUserId !== undefined);
  const count = /** @type {HTMLElement} */ (document.getElementById('boardSwitcherCount'));
  count.textContent = boardSwitcherRows.length ? String(boardSwitcherRows.length) : '';
  count.hidden = !boardSwitcherRows.length;
  const shown = state.boardShown && state.boardShown.rawRows === state.rawRows ? state.boardShown.id : null;
  const hadFocus = panel.contains(document.activeElement);
  const list = /** @type {HTMLElement} */ (panel.querySelector('.board-switcher-list'));
  setHtml(list, html`${boardSwitcherRows.map((copy, index) => boardSwitcherRow(copy, index, copy.id === shown))}`);
  list.hidden = !boardSwitcherRows.length;
  const status = boardSwitcherStatus(listing, otherAccount, unverifiedProjects);
  const statusEl = /** @type {HTMLElement} */ (panel.querySelector('.board-switcher-status'));
  statusEl.textContent = status.text;
  statusEl.classList.toggle('is-error', status.error);
  /** @type {HTMLElement} */ (document.getElementById('boardSwitcherDeleteUnreadable')).hidden =
    !(listing && 'unreadable' in listing && listing.unreadable.length);
  if (hadFocus && !panel.contains(document.activeElement)) boardSwitcherFocusFirst(panel);
  githubPaintProjectName();
}

/** @param {{text: string, error: boolean}} notice */
function boardSwitcherSay(notice) {
  boardSwitcherNotice = notice;
  renderBoardSwitcher();
}

function openBoardSwitcher() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('boardSwitcherPanel'));
  const btn = /** @type {HTMLElement} */ (document.getElementById('boardSwitcherBtn'));
  closeHeaderPopovers();
  renderBoardSwitcher();
  anchorPopoverToButton(panel, btn, 320);
  panel.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  setPopoverInert(panel, true);
  boardSwitcherFocusFirst(panel);
}

// No-op on the web build, where the switcher is never mounted.
function closeBoardSwitcher() {
  const panel = document.getElementById('boardSwitcherPanel');
  if (!panel) return;
  panel.classList.remove('open');
  boardSwitcherNotice = null;
  /** @type {HTMLElement} */ (document.getElementById('boardSwitcherBtn')).setAttribute('aria-expanded', 'false');
  setPopoverInert(panel, false, document.getElementById('boardSwitcherBtn'));
}

// The restore validator owns whether the copy still has usable details to load.
/** @param {LiveSavedPullRecord} copy @returns {SavedBoardReloadTerminal} */
function boardSwitcherRefuse(copy) {
  const sentence = `The saved details for loading ${boardSwitcherName(copy)} again could not be read. Load it from this screen, or delete its saved copy from Boards.`;
  liveSavedPullSetStatus(copy.source, sentence);
  return { kind: 'refused', sentence };
}

const BOARD_SWITCHER_BUSY = 'Another load is running. Try again when it finishes.';

// Open can fall back to the saved copy. Keep leaves the copy already on screen in place if the first read is unreachable.
/** @param {LiveSavedPullRecord} copy @param {SavedBoardReloadMode} [mode] @param {BoardSync} [startupSync]
 * @returns {Promise<SavedBoardReloadOutcome>} */
async function boardSwitcherLoadFresh(copy, mode = 'open', startupSync) {
  if (copy.source === 'jira') {
    pickConnectSource('liveConnectPanel');
    const guarded = await withLiveLoadResult(async () => {
      const isCurrent = liveCurrentLoad(JIRA_SOURCE);
      const surface = LIVE_PROGRESS_TARGETS.connect;
      try {
        const request = await JIRA_SOURCE.restoreRequest(/** @type {Partial<JiraRestoreRecord>} */ (copy.restore), isCurrent);
        if (!isCurrent()) return { kind: /** @type {const} */ ('superseded') };
        if (request === null) return boardSwitcherRefuse(copy);
        return await liveIngestOutcome(JIRA_SOURCE, request, surface, isCurrent, true, mode);
      } catch (e) {
        if (!isCurrent()) return { kind: /** @type {const} */ ('superseded') };
        return { kind: /** @type {const} */ ('refused'), sentence: liveShowJiraReadFailure(surface, e) };
      }
    });
    return guarded?.value ?? { kind: 'busy' };
  }
  pickConnectSource('githubConnectPanel');
  if (copy.source === 'github-project') {
    const request = GITHUB_SOURCE.restoreRequest(/** @type {Partial<GithubRestoreRecord>} */ (copy.restore));
    if (request === null) return boardSwitcherRefuse(copy);
    githubSetProjectAddress(request.projectRef);
    return githubLoadProject(mode, startupSync ? { sync: startupSync } : undefined);
  }
  const restore = /** @type {GithubRepositoryRestoreRecord} */ (copy.restore);
  const request = GITHUB_REPOSITORY_SOURCE.restoreRequest(restore);
  if (request === null) return boardSwitcherRefuse(copy);
  const guarded = await githubWithLoadGuard(() => githubStartRepositoryLoad(restore.repositories, request, mode));
  return guarded?.value ?? { kind: 'busy' };
}

// A pick of the saved copy on screen tries it now and keeps the panel open, which says how it went; a board that loads
// fresh closes it.
/** @param {LiveSavedPullRecord} copy */
async function boardSwitcherTryShown(copy) {
  const name = boardSwitcherName(copy);
  const loadingNotice = { text: `Loading ${name} fresh…`, error: false };
  boardSwitcherSay(loadingNotice);
  const tried = await boardSyncTry(copy);
  if (tried.outcome === 'superseded') {
    if (boardSwitcherNotice === loadingNotice) closeBoardSwitcher();
    return;
  }
  if (tried.outcome === 'left') { closeBoardSwitcher(); return; }
  /** @type {Record<Exclude<BoardSyncOutcome, 'left'|'superseded'>, {text: string, error: boolean}>} */
  const notices = {
    unreachable: { text: `${BOARD_SYNC_SOURCES[copy.source]} cannot be reached yet. The saved copy stays, and the board loads fresh by itself once it can.`, error: false },
    failed: { text: `${name} could not be loaded fresh. Pick it again to see why.`, error: true },
    refused: { text: tried.sentence, error: true },
    declined: { text: tried.sentence, error: true },
    busy: { text: BOARD_SWITCHER_BUSY, error: false },
  };
  boardSwitcherSay(notices[tried.outcome]);
}

function boardSwitcherLoadBusy() {
  const sync = state.boardSync;
  if (!state.liveLoading && (!sync?.running || sync.startupProject)) return false;
  boardSwitcherSay({ text: BOARD_SWITCHER_BUSY, error: false });
  return true;
}

function boardSwitcherConnect() {
  if (boardSwitcherLoadBusy()) return;
  closeBoardSwitcher();
  ejectLoadedDataset({ keepRestore: true });
}

/** @param {LiveSavedPullRecord} copy */
async function boardSwitcherPick(copy) {
  if (boardSwitcherLoadBusy()) return;
  if (boardSyncLoadable()?.id === copy.id) {
    await boardSwitcherTryShown(copy);
    return;
  }
  closeBoardSwitcher();
  const signedIn = copy.source === 'jira' ? state.liveCredentialStatus?.connected === true : !!state.githubLogin;
  if (!signedIn || copy.restore === null) {
    await liveOpenSavedPull(copy.id);
    return;
  }
  ejectLoadedDataset({ keepRestore: true });
  await boardSwitcherLoadFresh(copy);
}

/** @param {LiveSavedPullRecord} copy */
async function boardSwitcherDelete(copy) {
  const error = await liveDeleteSavedPull(copy.id);
  if (error !== null) boardSwitcherSay({ text: `Could not delete the copy saved on this device (${error}). Press Delete again, or Disconnect.`, error: true });
}

async function boardSwitcherDeleteUnreadable() {
  const listing = state.boardCopies;
  if (!listing || !('unreadable' in listing)) return;
  const outcomes = await Promise.allSettled(listing.unreadable.map(id => deleteBoardCopy(id)));
  const refused = outcomes.find(outcome => outcome.status === 'rejected');
  if (refused) {
    const error = savedPullErrorName(/** @type {PromiseRejectedResult} */ (refused).reason);
    boardSwitcherSay({ text: `Could not delete the copy saved on this device (${error}). Press Delete again, or Disconnect.`, error: true });
  }
}

// The trigger leads the header's dataset group, before #fileStatus; the panel follows the Tools panel, outside
// .sticky-top, whose backdrop-filter would capture its fixed position.
function mountBoardSwitcher() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'boardSwitcherBtn';
  btn.className = 'btn btn-ghost snapshot-btn board-switcher-btn';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', 'boardSwitcherPanel');
  btn.setAttribute('aria-labelledby', 'boardSwitcherLabel boardSwitcherCount');
  btn.dataset.iconTip = 'Switch between the boards saved on this device';
  setHtml(btn, html`${icon('layers')}<span class="sb-label" id="boardSwitcherLabel">Boards</span><span class="count" id="boardSwitcherCount" hidden></span>${icon('chevron-down')}`);
  /** @type {HTMLElement} */ (document.querySelector('.upload-zone')).prepend(btn);

  const panel = document.createElement('div');
  panel.id = 'boardSwitcherPanel';
  panel.className = 'snapshot-panel board-switcher-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Boards on this device');
  setHtml(panel, html`
    <ul class="board-switcher-list" hidden></ul>
    <p class="board-switcher-status" role="status"></p>
    <div class="board-switcher-actions">
      <button type="button" id="boardSwitcherConnect" class="btn btn-ghost">Connect a source</button>
      <button type="button" id="boardSwitcherDeleteUnreadable" class="btn btn-ghost btn-danger" hidden>Delete unreadable copies</button>
    </div>`);
  /** @type {HTMLElement} */ (document.getElementById('toolsPanel')).after(panel);
  setPopoverInert(panel, false);

  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (panel.classList.contains('open')) closeBoardSwitcher();
    else openBoardSwitcher();
  });
  panel.addEventListener('click', e => {
    const control = e.target instanceof Element ? /** @type {HTMLElement|null} */ (e.target.closest('button')) : null;
    if (!control) return;
    if (control.id === 'boardSwitcherConnect') { boardSwitcherConnect(); return; }
    if (control.id === 'boardSwitcherDeleteUnreadable') { boardSwitcherDeleteUnreadable(); return; }
    const copy = boardSwitcherRows[Number(control.dataset.index)];
    if (!copy) return;
    if (control.classList.contains('board-switcher-delete')) boardSwitcherDelete(copy);
    else boardSwitcherPick(copy);
  });
  // Click-away and focus leaving, both by exclusion (the trigger and the panel), and Escape close it.
  // The event's path, not the target's place now: a press inside may repaint the list and detach its target.
  document.addEventListener('click', e => {
    if (!panel.classList.contains('open')) return;
    const path = e.composedPath();
    if (path.includes(panel) || path.includes(btn)) return;
    closeBoardSwitcher();
  });
  document.addEventListener('focusin', e => {
    if (panel.classList.contains('open') && !panel.contains(/** @type {Node|null} */ (e.target)) && !btn.contains(/** @type {Node|null} */ (e.target))) closeBoardSwitcher();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.classList.contains('open')) closeBoardSwitcher();   // setPopoverInert returns focus to the trigger
  });
}
