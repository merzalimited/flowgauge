// ============================================================================
// INFERRED-STATUS BADGE
// ============================================================================
// Detects whether the user has confirmed any workflow status categories. If not,
// shows a small "inferred" pill in the viewmode strip that opens the override
// panel on click. Once the user has touched the panel at all (saving any override,
// even setting one to its inferred default), the badge flips to "categorised"
// in green and serves as a positive confirmation indicator.
function hasUserConfirmedStatusCategories() {
  try {
    // Single-source marker (set ONLY inside persistWorkflowDefinition — a genuine
    // stage-editor save or "looks right" CTA) is the ONE confirm signal. Raw presence
    // of workflowDefStorageKey or statusOverridesStorageKey is NOT trusted: a snapshot
    // restore, the curated sample, and legacy migration all raw-write those keys
    // (normalizeRows) without the user ever confirming anything.
    return !!localStorage.getItem(state.workflowConfirmedStorageKey);
  } catch (e) { return false; }
}

// Reveal the Workflow Status Categories override panel: open the (two-deep)
// disclosures and scroll the grid into view. Shared by the inferred-status badge
// and the suspicious-category nudge's "Review" CTA so the navigation is identical.
// ── Filters drawer (non-modal left slide-in) ──────────────────────────────
function openFiltersDrawer() {
  const drawer = document.getElementById('controlsCollapsible');
  if (!drawer) return;
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  drawer.inert = false;
  state.filtersDrawerOpen = true;
  document.getElementById('filtersToggle')?.setAttribute('aria-expanded', 'true');
  document.getElementById('filtersClose')?.focus();
}
function closeFiltersDrawer() {
  const drawer = document.getElementById('controlsCollapsible');
  if (drawer) {
    if (drawer.contains(document.getElementById('breakdownLegend'))) closeBreakdownMenu();
    drawer.classList.remove('open'); drawer.setAttribute('aria-hidden', 'true'); drawer.inert = true;
    tooltipSystem.unpinWithin(drawer);
  }
  state.filtersDrawerOpen = false;
  document.getElementById('filtersToggle')?.setAttribute('aria-expanded', 'false');
}
function toggleFiltersDrawer() {
  const drawer = document.getElementById('controlsCollapsible');
  if (!drawer) return;
  if (drawer.classList.contains('open')) closeFiltersDrawer();
  else openFiltersDrawer();
}

// ── Stage-editor modal (focused, with backdrop + focus trap) ───────────────
// The editor grid (#overrideGrid)
// lives in the modal; populate it fresh on open so a stale grid from a prior
// dataset is never shown.

// Single source of truth for the stage row's edge-fade affordance. Toggles
// .scroll-left / .scroll-right on the .stage-scroll-wrap from the .stage-editor's
// LIVE scroll geometry: a fade shows only when there's actually clipped content on
// that side (so the right fade vanishes at scroll-end, never dimming the last
// column). `root` is whatever element contains the pair (#overrideGrid or the
// modal). A no-op until the row is laid out (scrollWidth 0 while display:none).
/** @param {Element|null} root */
function updateStageOverflowAffordance(root) {
  if (!root) return;
  const se = root.querySelector('.stage-editor');
  const sw = root.querySelector('.stage-scroll-wrap');
  if (!se || !sw) return;
  const overflow = se.scrollWidth - se.clientWidth > 1;       // >1: ignore sub-pixel rounding
  const atStart = se.scrollLeft <= 1;
  const atEnd = se.scrollWidth - se.clientWidth - se.scrollLeft <= 1;
  sw.classList.toggle('scroll-left', overflow && !atStart);
  sw.classList.toggle('scroll-right', overflow && !atEnd);
}

function openStageEditorModal() {
  const modal = document.getElementById('stageEditorModal');
  if (!modal) return;
  state._stageModalReturnFocus = headerActionTrigger(document.activeElement);
  closeToolsPanel();
  renderStatusOverridePanel();
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  document.getElementById('stageEditorBackdrop')?.classList.add('open');
  // Now that the modal is visible (display:flex) the row has real geometry — compute
  // the fades, and keep them live across window resizes for as long as the modal is open.
  updateStageOverflowAffordance(modal);
  // Only this file writes _stageOverflowResize, always as a resize listener.
  if (state._stageOverflowResize) window.removeEventListener('resize', /** @type {() => void} */ (state._stageOverflowResize)); // re-open without close
  state._stageOverflowResize = () => updateStageOverflowAffordance(modal);
  window.addEventListener('resize', /** @type {() => void} */ (state._stageOverflowResize), { passive: true });
  activatePanelA11y(modal, 'Edit workflow stages');
}
function closeStageEditorModal() {
  const modal = document.getElementById('stageEditorModal');
  if (modal) { modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
  document.getElementById('stageEditorBackdrop')?.classList.remove('open');
  if (state._stageOverflowResize) {
    window.removeEventListener('resize', /** @type {() => void} */ (state._stageOverflowResize));
    state._stageOverflowResize = null;
  }
  const ret = /** @type {(Element & {focus?: () => void})|null|undefined} */ (state._stageModalReturnFocus);
  state._stageModalReturnFocus = null;
  if (ret && typeof ret.focus === 'function' && document.contains(ret)) ret.focus();
}

function openPrivacyModal() {
  const modal = document.getElementById('privacyModal');
  if (!modal || modal.classList.contains('open')) return;
  if (document.getElementById('stageEditorModal')?.classList.contains('open')) return;
  state._privacyReturnFocus = document.activeElement;
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  document.getElementById('privacyBackdrop')?.classList.add('open');
  activatePanelA11y(modal, 'Privacy and terms');
}
const licenseViewLoad = { request: 0 };
function closePrivacyModal() {
  const modal = document.getElementById('privacyModal');
  if (modal) { modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
  document.getElementById('privacyBackdrop')?.classList.remove('open');
  licenseViewLoad.request++;
  hideLicenseView();
  const ret = /** @type {(Element & {focus?: () => void})|null|undefined} */ (state._privacyReturnFocus);
  state._privacyReturnFocus = null;
  if (ret && typeof ret.focus === 'function' && document.contains(ret)) ret.focus();
}
// The licence opens inside the modal rather than navigating: a desktop window has no back
// button, and res.text() always decodes UTF-8 where a charset-less text/plain page does not.
/** @param {HTMLElement} opener @param {string} file @param {string} what */
async function openLicenseView(opener, file, what) {
  const request = ++licenseViewLoad.request;
  let body;
  try {
    const res = await fetch(file);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    body = await res.text();
  } catch (e) {
    body = `Couldn't load ${what} (${/** @type {Error} */ (e).message}). The ${file} file ships alongside the app.`;
  }
  // A response to a request from an earlier opening leaves the modal on the terms.
  if (request !== licenseViewLoad.request) return;
  state._licenseReturnFocus = opener;
  // Static markup in src/shell/03-shell.html.
  /** @type {HTMLElement} */ (document.getElementById('licenseText')).textContent = body;
  /** @type {HTMLElement} */ (document.querySelector('#privacyModal .privacy-modal-body:not(#licenseView)')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('licenseView')).hidden = false;
  /** @type {HTMLElement} */ (document.getElementById('licenseBack')).focus();
}
function hideLicenseView() {
  // Static markup in src/shell/03-shell.html.
  /** @type {HTMLElement} */ (document.getElementById('licenseView')).hidden = true;
  /** @type {HTMLElement} */ (document.querySelector('#privacyModal .privacy-modal-body:not(#licenseView)')).hidden = false;
}
function closeLicenseView() {
  hideLicenseView();
  // Reached only from the open licence view, shown after openLicenseView stored its opener.
  /** @type {HTMLElement} */ (state._licenseReturnFocus).focus();
}

function renderInferredBadge() {
  const slot = document.getElementById('inferredHeaderSlot');
  if (!slot) return;
  const confirmed = hasUserConfirmedStatusCategories();
  // While the board-setup disclosure shows the first-load summary it already carries the
  // "review your categorisation" message, so suppress the redundant UNCONFIRMED pill (the
  // strip's "Review setup" + the Filters drawer are the editor re-entry). The confirmed
  // green pill is never suppressed: confirming clears the disclosure, then the pill returns.
  if (!confirmed && boardDisclosureActive()) { slot.innerHTML = ''; return; }
  const detected = state.detectedStatusIds;
  // Exclude empty live board columns (0 tickets, fromBoardColumn): the badge counts
  // statuses that carry DATA needing a category check, not the board's empty columns
  // (which arrive pre-categorised from Jira). Gated on fromBoardColumn → CSV unchanged.
  const total = detected.filter(s => !(s.fromBoardColumn && (s.count || 0) === 0)).length;
  if (total === 0) { slot.innerHTML = ''; return; }

  const label = confirmed
    ? `${total} categorised`
    : `${total} statuses inferred`;
  const title = confirmed
    ? `You've reviewed your workflow status categories. Click to revisit them.`
    : `${total} workflow statuses were auto-detected. Active Time, Flow Efficiency, and the Aging WIP cohort depend on these being correctly categorised as To Do / Active / Wait / Done / Abandoned. Click to review and confirm.`;
  setHtml(slot, html`
    <button class="inferred-badge ${confirmed ? 'confirmed' : ''}" id="inferredBadge" type="button" data-icon-tip="${title}">
      ${label}
    </button>
  `);
  /** @type {HTMLElement} */ (document.getElementById('inferredBadge')).addEventListener('click', openStageEditorModal);
}
