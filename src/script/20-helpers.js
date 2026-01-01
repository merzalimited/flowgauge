// ============================================================================
// HELPERS
// ============================================================================
/** @param {number} n @param {string} w */
function plural(n, w) { return `${n} ${w}${n === 1 ? '' : 's'}`; }
// Arithmetic mean of a numeric array. Empty array -> NaN (0/0); every call site is length-guarded by
// its caller or non-empty by construction, so NaN is never reached in practice.
/** @param {readonly number[]} arr */
function mean(arr) { return arr.reduce((s, x) => s + x, 0) / arr.length; }
// Shared date-label formatters — one source for the formats that were duplicated as
// inline lambdas across the item-detail, CFD, MC, and snapshot renderers. Keeping a
// single copy each means a tweak (locale, year width) can't silently diverge between
// two views.
/** @param {Date|null|undefined} d */
function fmtFullDate(d) { return d ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—'; }
/** @param {Date|null|undefined} d */
function fmtShortDate(d) { return d ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' }) : '—'; }
// LOCAL date parts (via localDateInputValue), not toISOString(): bucketDate() normalises
// to local midnight, whose epoch falls on the PREVIOUS UTC day in any UTC+ timezone, so
// toISOString() would label every period one day early.
/** @param {Date|string|number} d */
function fmtLocalDate(d) { const dt = new Date(d); return isNaN(+dt) ? '—' : localDateInputValue(dt); }
// A live-board column with no current tickets carries the TRUE Jira category but zero
// data to mis-categorise — callers skip it so an empty column isn't flagged as noise.
// Gated on fromBoardColumn, which only the live board path sets, so CSV imports are
// unaffected (`!!` only normalises an already-truthy flag).
/** @param {{fromBoardColumn?: unknown, count?: number}} s */
function isEmptyLiveBoardColumn(s) { return !!s.fromBoardColumn && (s.count || 0) === 0; }
// A control's icon, drawn from the sprite that opens <body> (docs/DESIGN-SYSTEM.md, Icons). Decorative by
// construction: the control carries the name.
/** @param {string} name @param {string} [size] */
function icon(name, size) {
  return html`<svg class="icon${size === 'sm' ? ' icon-sm' : ''}" aria-hidden="true"><use href="#icon-${name}"/></svg>`;
}
// The clipboard icon every copy control shares (chart cards, the GitHub sign-in code), and the check
// every copy control shows after a copy. Decorative: each button carries its own accessible name.
const COPY_ICON = icon('copy');
const COPY_DONE_ICON = icon('check');

// The header meta line (#fileStatus). With a loaded dataset it splits into a
// fixed stats prefix (e.g. "510 issues · 2405 rows") and an "eject chip" carrying
// the dataset's name with an eject button that clears the board — the affordance
// for clearing the board (the destructive action hangs
// off the name it acts on). Called from every load path (CSV / snapshot /
// desktop live board) so the chip is consistent; the eject is wired once via a
// delegated click listener on #fileStatus (see 25-init.js). Error / no-data states
// pass no name and stay plain text — there's nothing to eject. Built with DOM nodes
// (the name is user-supplied, so textContent, never innerHTML).
// `eject` overrides the button's title/aria-label: the live path words its eject as
// Change board — unloading a live board keeps the session, so the CSV copy's
// "start over" would overstate what the click does. It also titles the browser tab
// with the loaded source's name, or plain "Flowgauge" when no name is given.
const FILE_EJECT_COPY = { title: 'Eject this dataset — load a different file or board', label: 'Eject dataset — start over' };
/** The eject button's tip: its title and the full, possibly clipped line. @param {string} title @param {string} stats @param {string} name */
function ejectTipText(title, stats, name) {
  return `${title} (${stats ? `${stats} · ` : ''}${name})`;
}

/** @param {string} stats @param {string|null} [name] @param {{title: string, label: string}} [eject] */
function setFileStatus(stats, name, eject = FILE_EJECT_COPY) {
  document.title = name ? `${loadedSourceName()} · Flowgauge` : 'Flowgauge';
  const el = document.getElementById('fileStatus');
  if (!el) return;
  el.textContent = '';
  if (!name) { el.textContent = stats; return; }
  if (stats) {
    const s = document.createElement('span');
    s.className = 'file-status__stats';
    s.textContent = stats;
    // Pointer-only tooltip = the full stats text, which a tight header ellipsizes once the name has given way. The
    // separator is its own element: real text, so the line copies whole, and outside the stats span, so
    // the tip repeats the visible text.
    s.dataset.iconTip = stats;
    const sep = document.createElement('span');
    sep.className = 'file-status__sep';
    sep.textContent = ' · ';
    el.append(s, sep);
  }
  const chip = document.createElement('span');
  chip.className = 'file-chip';
  const nameEl = document.createElement('span');
  nameEl.className = 'file-chip__name';
  nameEl.textContent = name;
  // Pointer-only tooltip on the NAME = the full dataset name (the chip ellipsizes on a tight
  // header, so this reveals what's clipped). The eject tooltip goes on the BUTTON
  // (below), not the wrapper — the name isn't a click target, so a wrapper-wide
  // "eject" tooltip over non-interactive text would mislead.
  nameEl.dataset.iconTip = name;
  const ejectBtn = document.createElement('button');
  ejectBtn.type = 'button';
  ejectBtn.className = 'file-chip__eject';
  // Keyboard users never reach the name or stats, so the eject tip carries the full, possibly clipped line.
  ejectBtn.dataset.ejectTitle = eject.title;
  ejectBtn.dataset.iconTip = ejectTipText(eject.title, stats, name);
  ejectBtn.setAttribute('aria-label', eject.label);
  setHtml(ejectBtn, icon('eject'));
  chip.append(nameEl, ejectBtn);
  el.appendChild(chip);
}

/** @param {string} msg */
function showError(msg) {
  const main = /** @type {HTMLElement} */ (document.getElementById('main'));
  for (const existing of main.querySelectorAll('.error-banner')) {
    if (/** @type {Element} */ (existing.querySelector('.error-banner-message')).textContent === msg) existing.remove();
  }
  const banner = document.createElement('div');
  banner.className = 'error-banner';
  banner.setAttribute('role', 'alert');
  const message = document.createElement('span');
  message.className = 'error-banner-message';
  message.textContent = msg;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'btn btn-icon error-banner-dismiss';
  dismiss.dataset.iconTip = 'Dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss error');
  setHtml(dismiss, icon('close'));
  dismiss.addEventListener('click', () => {
    const hadFocus = banner.contains(document.activeElement);
    banner.remove();
    if (hadFocus) /** @type {HTMLElement|null} */ (main.querySelector('.error-banner-dismiss'))?.focus();
  });
  banner.append(message, dismiss);
  main.insertBefore(banner, main.firstChild);
}
