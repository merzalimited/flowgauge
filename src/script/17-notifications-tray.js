// ============================================================================
// NOTIFICATIONS TRAY
// ============================================================================
// The advisory banners (missing-data, workflow-config, and the other data-shape
// caveats — getActiveAdvisories() is the single registry) are dismissible: an X
// collapses each into a header BELL with a count; the bell opens a panel listing the
// advisories waiting there, each with "Show". The signal is never fully hidden
// (bell + count persist), and a new CSV returns it to its fresh-load default (both
// deviation sets cleared in beginNewDataset) — the "no silent caveats" honesty contract. The bell and
// panel live OUTSIDE #dashboardContent (which refresh() rebuilds via innerHTML), so they
// survive every re-render. The registry below is the single source of truth, so the
// count self-heals when an advisory's condition disappears (e.g. a flagged status is
// re-categorised) without any explicit cleanup.
//
// FRESH-LOAD DEFAULT (import-overload UX). A messy import can raise several advisories at
// once; stacking them all inline is the "riddled with notifications" problem. So only the
// board-setup review (board-disclosure, renderBoardDisclosure — the prominent, non-blocking
// first-load verify action) starts inline; every other advisory starts in the bell with a
// visible count (discoverable, not hidden — honesty holds) and "Show" expands it
// inline. The default is the ADVISORIES entry's `startsInline` flag (16z-advisory-registry.js),
// the single source, so there's no parallel Set to keep in sync. An entry's `tier`
// classifies it and orders it on phone; it does not decide the default.
// isNotifCollapsed(id) is the single resolver of "is this advisory in the bell right now",
// and every advisory self-heals to its default on a new dataset (both deviation sets
// cleared in beginNewDataset) and on a vanished condition (pruned in renderNotifBell).

// True when advisory `id` is currently collapsed into the bell rather than rendered inline.
// A startsInline advisory is inline UNLESS the user dismissed it (opt-out); every other
// advisory is in the bell UNLESS the user expanded it (opt-in). defineAdvisory's render
// gates on this, so a bell-first advisory stays in the bell until expanded.
/** @param {AdvisoryId} id @returns {boolean} */
function isNotifCollapsed(id) {
  if (advisoryById(id)?.startsInline) return state.dismissedNotifs.has(id);
  return !state.expandedNotifs.has(id);
}

// Move advisory `id` between inline and the bell, writing the deviation-from-default into
// its own set (a startsInline advisory records "dismissed", every other records "expanded").
// One helper so dismissNotif / revealAdvisories and the banner X / "Show" all stay symmetric.
/** @param {AdvisoryId} id @param {boolean} collapsed */
function setNotifCollapsed(id, collapsed) {
  if (advisoryById(id)?.startsInline) {
    if (collapsed) state.dismissedNotifs.add(id); else state.dismissedNotifs.delete(id);
  } else {
    if (collapsed) state.expandedNotifs.delete(id); else state.expandedNotifs.add(id);
  }
}

// A reload of the SAME data (a date-order re-read, a live Refresh) snapshots both deviation
// sets before beginNewDataset clears them and puts them back after, so each note stays where
// the reader put it; renderNotifBell's prune still drops any whose condition the reload cleared.
/** @returns {AdvisoryChoices} */
function captureNotifChoices() {
  return { expanded: new Set(state.expandedNotifs), dismissed: new Set(state.dismissedNotifs) };
}

/** @param {AdvisoryChoices} choices */
function restoreNotifChoices(choices) {
  choices.expanded.forEach(id => state.expandedNotifs.add(id));
  choices.dismissed.forEach(id => state.dismissedNotifs.add(id));
}

// Advisories whose underlying condition currently holds, in refresh() order.
// Iterates the single ADVISORIES table (16z-advisory-registry.js) — the table's
// own order IS the refresh() render order, so this and renderAdvisoryBanners()
// stay in lockstep by construction.
/** @returns {ActiveAdvisory[]} */
function getActiveAdvisories() {
  /** @type {ActiveAdvisory[]} */
  const out = [];
  for (const a of ADVISORIES) {
    const d = a.tray();
    if (d) out.push({ id: a.id, label: d.label });
  }
  return out;
}

// Tucked-away advisories = active ∩ currently-collapsed (recomputed, never frozen). The
// collapse test is default-aware, so a bell-first advisory rides the bell until expanded.
function getTuckedAdvisories() {
  return getActiveAdvisories().filter(a => isNotifCollapsed(a.id));
}

/** @param {AdvisoryId} id */
function dismissNotif(id) {
  setNotifCollapsed(id, true);
  closeNotifPanel();
  refresh();
  // Focus the now-visible bell so keyboard focus doesn't fall to <body>.
  document.getElementById('notifBell')?.focus();
}

// Active advisories that limit any of `measures`, in registry order. Activeness, never the bell:
// a limitation holds whether its banner is inline, waiting in the bell or dismissed.
/** @param {readonly LimitedMeasure[]} measures @returns {ActiveAdvisory[]} */
function getLimitationsFor(measures) {
  return getActiveAdvisories().filter(a => advisoryById(a.id)?.limits?.().some(m => measures.includes(m)));
}

// One "Limited data" chip for the figure at `surface`, naming every active advisory that limits its
// measures; '' when none does. A click reveals them (17a-header-popovers.js) and Back returns here.
/** @param {string} surface @param {readonly LimitedMeasure[]} measures @returns {SafeHtml} */
function limitationChipHtml(surface, measures) {
  const limits = getLimitationsFor(measures);
  if (limits.length === 0) return html``;
  const text = limits.length === 1 ? 'Limited data' : `Limited data (${limits.length})`;
  const name = `${text}: ${limits.map(a => a.label).join('; ')}. Show on the page`;
  return html`<div class="limit-row"><button type="button" class="limit-chip" data-limit-surface="${surface}" data-limit-ids="${limits.map(a => a.id).join(' ')}" aria-label="${name}">${icon('info', 'sm')}<span>${text}</span></button></div>`;
}

// Bring advisories `ids` (registry order) back inline and put the first one in front of the reader:
// the panel closes, the banner scrolls to just under the sticky chrome and takes focus, and a
// "Back to where you were" action returns the reader's scroll place and focus, to the limitation
// chip at `returnSurface` when one opened it. The action lives only until the next render
// (refresh() rebuilds the banner), so it never outlives its place.
/** @param {AdvisoryId[]} ids @param {string} [returnSurface] */
function revealAdvisories(ids, returnSurface) {
  const paneTop = document.querySelector('#dashboardContent .tab-pane.active')?.getBoundingClientRect().top;
  ids.forEach(id => setNotifCollapsed(id, false));
  closeNotifPanel();
  refresh();   // banners return inline; renderNotifBell() re-syncs the bell/panel
  const slotId = advisoryById(ids[0])?.slotId;
  const target = slotId ? document.getElementById(slotId)?.firstElementChild : null;
  if (!(target instanceof HTMLElement)) return;
  target.classList.add('is-revealed');
  target.tabIndex = -1;
  target.scrollIntoView({ block: 'start', behavior: 'instant' });
  target.focus({ preventScroll: true });
  if (paneTop === undefined) return;
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'btn btn-ghost pb-action';
  back.textContent = 'Back to where you were';
  back.addEventListener('click', () => {
    const top = document.querySelector('#dashboardContent .tab-pane.active')?.getBoundingClientRect().top ?? paneTop;
    window.scrollTo({ top: window.scrollY + top - paneTop, behavior: 'instant' });
    // Never let focus fall to <body>: the chip that opened it, else the bell when it is still shown,
    // else the Filters toggle beside it.
    const chip = returnSurface ? document.querySelector(`[data-limit-surface="${CSS.escape(returnSurface)}"]`) : null;
    const bell = document.getElementById('notifBell');
    (chip instanceof HTMLElement ? chip : bell && bell.style.display !== 'none' ? bell : document.getElementById('filtersToggle'))?.focus({ preventScroll: true });
    back.remove();
  });
  (target.querySelector('.pb-actions') ?? target).prepend(back);
}

function renderNotifBell() {
  const btn = document.getElementById('notifBell');
  const countEl = document.getElementById('notifCount');
  if (!btn || !countEl) return;
  // Prune deviations whose advisory is no longer active, so a caveat that later re-arises
  // returns to its FRESH-LOAD DEFAULT (startsInline inline, every other in the bell) rather
  // than staying silently pre-suppressed or pre-expanded. Both sets, symmetrically.
  const activeIds = new Set(getActiveAdvisories().map(a => a.id));
  for (const id of [...state.dismissedNotifs]) {
    if (!activeIds.has(id)) state.dismissedNotifs.delete(id);
  }
  for (const id of [...state.expandedNotifs]) {
    if (!activeIds.has(id)) state.expandedNotifs.delete(id);
  }
  const n = getTuckedAdvisories().length;
  btn.style.display = n > 0 ? '' : 'none';
  countEl.textContent = String(n);
  // "waiting", not "dismissed" or "tucked away": a bell-first advisory rides the bell WITHOUT
  // the user ever putting it there, so naming the count after a user action would mislabel it.
  btn.setAttribute('aria-label', `Notifications: ${n} note${n === 1 ? '' : 's'} waiting`);
  if (n === 0) { closeNotifPanel(); return; }
  // Keep an open panel in sync across a refresh (restore / condition change).
  if (document.getElementById('notifPanel')?.classList.contains('open')) renderNotifList();
}

function renderNotifList() {
  const list = document.getElementById('notifList');
  if (!list) return;
  const tucked = getTuckedAdvisories();
  if (tucked.length === 0) { setHtml(list, html`<div class="notif-empty">No notes waiting here.</div>`); return; }
  setHtml(list, html`${tucked.map(a => html`
    <div class="notif-row">
      <span class="notif-label">${a.label}</span>
      <button class="btn btn-ghost notif-restore" type="button" data-notif-id="${a.id}" aria-label="Show on the page: ${a.label}">Show</button>
    </div>`)}`);
}

