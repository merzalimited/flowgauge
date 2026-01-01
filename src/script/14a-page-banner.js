// Shared utilities for all three advisory banner renderers below.
//
// Factory: returns the a11y-safe expand-toggle handler for a .page-banner.
// Using a direct class-flip (not an innerHTML rewrite) means:
//   • the focused button survives (a full re-render drops it to <body>)
//   • the role="status" aria-live region doesn't re-announce the whole banner
// The handler looks up elements by id at call-time, so it's independent of
// the DOM snapshot at construction time.
/** @param {BannerId} bannerId @param {BannerStateKey} stateKey @param {string} collapsedLabel */
function makeBannerExpandHandler(bannerId, stateKey, collapsedLabel) {
  const base = bannerId.slice(0, -'Banner'.length);
  const expandBtnId = base + 'Expand';
  return function() {
    const expanded = !state[stateKey];
    state[stateKey] = expanded;
    document.getElementById(bannerId)?.classList.toggle('expanded', expanded);
    const btn = document.getElementById(expandBtnId);
    if (btn) {
      btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      btn.textContent = expanded ? 'Less' : collapsedLabel;
    }
  };
}

// Renders a dismissible .page-banner into the slot and wires up handlers.
// ID derivation: strip the 'Banner' suffix from bannerId to get the base prefix,
// then append 'Dismiss', 'Expand', and 'Detail' (e.g. 'cfdAdvisoryBanner' → 'cfdAdvisory').
//   bannerId      — id on the .page-banner div
//   variantClass  — extra CSS class ('info' | '', default '')
//   notifId       — key passed to dismissNotif()
//   stateKey      — key in state holding the expanded bool
//   iconSvg       — `icon('NAME')` markup, drawn inside the `.pb-icon` span
//   headline      — .pb-headline PLAIN TEXT (escaped by html — pass raw, never pre-escape)
//   bodyLines     — .pb-line contents (SafeHtml — may include safe markup like <strong>)
//   detailHtml    — .pb-detail markup (null → no expand button)
//   expandLabel   — collapsed label ('Why?' / 'How do I fix this?')
//   primaryActions — markup for extra action buttons inserted before the expand btn
/** @param {HTMLElement} slot @param {PageBannerOptions} options */
function renderPageBanner(slot, {
  bannerId, variantClass = '', notifId, stateKey,
  iconSvg, headline, bodyLines = [], detailHtml = null,
  expandLabel = 'Why?', primaryActions = html``,
}) {
  const base = bannerId.slice(0, -'Banner'.length);
  const detailId = base + 'Detail';
  const dismissId = base + 'Dismiss';
  const expandId = base + 'Expand';
  const expandedClass = state[stateKey] ? ' expanded' : '';
  const cls = 'page-banner' + (variantClass ? ' ' + variantClass : '') + expandedClass;
  setHtml(slot, html`
    <div class="${cls}" id="${bannerId}" role="status" aria-live="polite">
      <span class="pb-icon">${iconSvg}</span>
      <div class="pb-body">
        <div class="pb-headline">${headline}</div>
        ${bodyLines.map(l => html`<div class="pb-line">${l}</div>`)}
        ${detailHtml !== null ? html`<div class="pb-detail" id="${detailId}">${detailHtml}</div>` : ''}
      </div>
      <div class="pb-actions">
        ${primaryActions}
        ${detailHtml !== null ? html`<button class="btn btn-ghost pb-action" id="${expandId}" type="button" aria-controls="${detailId}" aria-expanded="${state[stateKey] ? 'true' : 'false'}">${state[stateKey] ? 'Less' : expandLabel}</button>` : ''}
        <button class="btn btn-icon" id="${dismissId}" type="button" aria-label="Dismiss — move to notifications" title="Dismiss to notifications">${icon('close')}</button>
      </div>
    </div>
  `);
  document.getElementById(dismissId)?.addEventListener('click', () => dismissNotif(notifId));
  if (detailHtml !== null) {
    const expandBtn = document.getElementById(expandId);
    if (expandBtn) expandBtn.addEventListener('click', makeBannerExpandHandler(bannerId, stateKey, expandLabel));
  }
}
