// Charts that expose a per-chart date control. Single source of truth shared by
// the render wiring and the wire-time sanity check — keeps the stringly-typed
// chartId from drifting between the markup (data-chart-date) and the JS.
// id → display name (matches the chart card titles; the names label the
// active-scope chips). The id list is DERIVED so a new chart can't be added
// to one registry and missed in the other.
/** @type {Record<string, string>} */
const PER_CHART_DATE_NAMES = {
  throughput: 'Throughput',
  leadTime: 'Lead Time',
  cycleTime: 'Cycle Time',
  cfd: 'Cumulative Flow',
  blockerClustering: 'Blocker Clustering',
};
const PER_CHART_DATE_IDS = Object.keys(PER_CHART_DATE_NAMES);
// Charts whose window NEVER follows the global date filter: with no override they use this
// preset (the blocked-episodes card, whose cohort is a period of blocker history, not
// the dashboard's delivery window). The label, the popover highlight and the clear button's
// text all read this one table, so the default cannot drift between them.
/** @type {Record<string, string|undefined>} */
const PER_CHART_DATE_DEFAULTS = { blockerClustering: '30d' };

// One call per chart renderer: refresh the header control's label/active state
// AND return the rows that chart should draw from. Replaces the repeated
// updateChartDateControl(id) + getChartRows(id) pair so the id is written once.
/** @param {string} chartId @returns {NormalizedIssue[]} */
function beginChartRender(chartId) {
  updateChartDateControl(chartId);
  return getChartRows(chartId);
}

// One fixed-format date for every scope label ('01 Mar 26') — the global Date
// pill, the per-chart chips, and the chart header buttons all sit in the same
// eyeline, so they must format identically; fixed en-GB is also deterministic
// across machine locales (tests/CI).
/** @param {Date|null} d @returns {string} */
function formatScopeDate(d) {
  return d ? d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '…';
}

// Human label for a chart's current window — drives the header button text.
/** @param {string} chartId @returns {string} */
function chartDateLabel(chartId) {
  const w = state.chartDateRanges[chartId];
  // No override → a defaulted chart reads its own preset; every other chart follows the
  // global filter. Say so honestly: "Global" when a global date window is active, "All
  // dates" when none is.
  if (!w) {
    const def = PER_CHART_DATE_DEFAULTS[chartId];
    if (def) return /** @type {{label: string}} */ (CHART_DATE_PRESETS.find(p => p.key === def)).label;
    return (state.dateRange.from || state.dateRange.to) ? 'Global' : 'All dates';
  }
  // A preset window labels from the single-source table; a custom range (preset 'custom'
  // / absent) falls through to its bounds.
  const preset = w.preset && CHART_DATE_PRESETS.find(p => p.key === w.preset);
  if (preset) return preset.label;
  return `${formatScopeDate(w.from)} – ${formatScopeDate(w.to)}`;
}

// ── Per-chart date popover UI ─────────────────────────────────────────
// One shared #chartDatePopover, repositioned and re-bound on each open. Setting
// a window writes state.chartDateRanges[chartId] and calls refresh() (same path
// as the global date filter), so the owning chart re-reads via getChartRows.
/** @type {{chartId: string|null, opener: HTMLElement|null}} */
const chartDateBinding = {
  chartId: null,  // chartId the popover is currently bound to, or null
  opener: null,   // the .chart-date-btn that opened it, for focus restore
};

/** @param {string} chartId */
function updateChartDateControl(chartId) {
  const btn = /** @type {HTMLElement|null} */ (document.querySelector(`.chart-date-btn[data-chart-date="${chartId}"]`));
  if (!btn) return;
  const win = chartWindow(chartId);
  const active = !!win;
  const control = btn.closest('.chart-date-control');
  const clearBtn = control && /** @type {HTMLElement|null} */ (control.querySelector(`[data-chart-date-clear="${chartId}"]`));
  const labelText = chartDateLabel(chartId);
  btn.classList.toggle('is-active', active);
  if (control) control.classList.toggle('is-active', active);
  btn.setAttribute('aria-expanded', chartDateBinding.chartId === chartId ? 'true' : 'false');
  const label = btn.querySelector('.cdb-label');
  if (label) label.textContent = active ? `${labelText} · this chart only` : labelText;
  const caret = /** @type {HTMLElement|null} */ (btn.querySelector('.cdb-caret'));
  if (caret) caret.hidden = active;
  if (clearBtn) clearBtn.hidden = !active;
  if (active) {
    btn.setAttribute('aria-label', `${PER_CHART_DATE_NAMES[chartId]} date window: ${labelText}, this chart only`);
  } else {
    btn.removeAttribute('aria-label');
  }
}

function closeChartDatePopover() {
  const pop = document.getElementById('chartDatePopover');
  const wasInside = pop && pop.contains(document.activeElement);
  if (pop) pop.hidden = true;
  if (chartDateBinding.chartId) {
    const btn = document.querySelector(`.chart-date-btn[data-chart-date="${chartDateBinding.chartId}"]`);
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  // Restore focus to the opener only if focus was inside the popover (Escape /
  // apply / preset). On a click-outside, leave focus where the user clicked.
  if (wasInside && chartDateBinding.opener) chartDateBinding.opener.focus();
  chartDateBinding.chartId = null;
  chartDateBinding.opener = null;
}

/** @param {string} chartId @param {HTMLElement} btn */
function openChartDatePopover(chartId, btn) {
  const pop = document.getElementById('chartDatePopover');
  if (!pop) return;
  // A direct chart-to-chart switch (click chart B's date button while
  // chart A's popover is open) must reset chart A's opener button first — otherwise
  // its aria-expanded="true" is never cleared and both buttons read expanded.
  if (chartDateBinding.chartId && chartDateBinding.chartId !== chartId) closeChartDatePopover();
  chartDateBinding.chartId = chartId;
  chartDateBinding.opener = btn;
  const w = state.chartDateRanges[chartId];
  /** @param {Date|null} d */
  const toInput = (d) => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
  /** @type {HTMLInputElement} */ (document.getElementById('cdpFrom')).value = (w && w.from) ? toInput(w.from) : '';
  /** @type {HTMLInputElement} */ (document.getElementById('cdpTo')).value = (w && w.to) ? toInput(w.to) : '';
  // A defaulted chart highlights its default preset when no override exists and relabels
  // the shared clear button to say where clearing returns it; every other chart shows no
  // highlight and the static "Reset to global". Set on EVERY open: the popover is one
  // shared element, so a label left over from the previous chart would be false here.
  const def = PER_CHART_DATE_DEFAULTS[chartId] || null;
  pop.querySelectorAll('[data-cdp-preset]').forEach(b => {
    const key = b.getAttribute('data-cdp-preset');
    b.setAttribute('aria-pressed', String(w ? w.preset === key : def === key));
  });
  /** @type {HTMLElement} */ (document.getElementById('cdpClear')).textContent = def
    ? `Back to ${/** @type {{label: string}} */ (CHART_DATE_PRESETS.find(p => p.key === def)).label}`
    : 'Reset to global';
  pop.hidden = false;                       // show first so offsetWidth is measurable
  const r = btn.getBoundingClientRect();
  const left = Math.max(8, window.scrollX + r.right - pop.offsetWidth);
  pop.style.top = `${window.scrollY + r.bottom + 6}px`;
  pop.style.left = `${left}px`;
  btn.setAttribute('aria-expanded', 'true');
  const firstFocusable = /** @type {HTMLElement|null} */ (pop.querySelector('button, input'));   // move focus in (role=dialog)
  if (firstFocusable) firstFocusable.focus();
}

/** @param {string} chartId @param {ForecastDateWindow|null} win @param {string|null} presetKey */
function applyChartWindow(chartId, win, presetKey) {
  if (presetKey === 'all') {
    // Explicit "show everything, ignore the global date filter" — a bound-less
    // override, deliberately distinct from "Reset to global" (which deletes it).
    state.chartDateRanges[chartId] = { from: null, to: null, preset: 'all' };
  } else if (!win || (!win.from && !win.to)) {
    delete state.chartDateRanges[chartId];   // reset → follow the global filter
  } else {
    state.chartDateRanges[chartId] = { from: win.from || null, to: win.to || null, preset: presetKey };
  }
  closeChartDatePopover();
  refresh();
}

/** @param {string} chartId */
function focusChartDateOpener(chartId) {
  const opener = /** @type {HTMLElement|null} */ (document.querySelector(`.chart-date-btn[data-chart-date="${chartId}"]`));
  if (opener) opener.focus();
}

function wireChartDatePopover() {
  if (state._cdpWired) return;               // renderDashboard runs per upload; attach once
  state._cdpWired = true;
  const pop = document.getElementById('chartDatePopover');
  if (!pop) return;

  // Render the preset buttons from the single-source table (labels live there, not in
  // markup). Done before the click-wiring below, which picks them up via [data-cdp-preset].
  const presetHost = document.getElementById('cdpPresets');
  if (presetHost) {
    setHtml(presetHost, html`${CHART_DATE_PRESETS
      .map(p => html`<button class="btn btn-ghost" type="button" data-cdp-preset="${p.key}" aria-pressed="false">${p.label}</button>`)}`);
  }

  // Loud guard against the stringly-typed chartId drifting from the markup: a
  // mismatch silently no-ops (getChartRows falls back to global, the button
  // never activates), so surface it at wire time instead.
  PER_CHART_DATE_IDS.forEach(id => {
    if (!document.querySelector(`.chart-date-btn[data-chart-date="${id}"]`))
      console.warn(`[per-chart date] registered chartId "${id}" has no control button in the DOM`);
  });
  document.querySelectorAll('.chart-date-btn').forEach(b => {
    const id = b.getAttribute('data-chart-date');
    if (!PER_CHART_DATE_IDS.includes(/** @type {string} */ (id)))
      console.warn(`[per-chart date] control button has unregistered chartId "${id}"`);
  });

  // Open / toggle on a chart's header button (bubble phase).
  document.addEventListener('click', (e) => {
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    const clearBtn = e.target.closest('.chart-date-clear');
    if (clearBtn) {
      const chartId = /** @type {string} */ (clearBtn.getAttribute('data-chart-date-clear'));
      applyChartWindow(chartId, null, null);
      focusChartDateOpener(chartId);
      return;
    }
    const btn = /** @type {HTMLElement|null} */ (e.target.closest('.chart-date-btn'));
    if (!btn) return;
    const chartId = /** @type {string} */ (btn.getAttribute('data-chart-date'));
    if (chartDateBinding.chartId === chartId) closeChartDatePopover();
    else openChartDatePopover(chartId, btn);
  });
  // Click-outside close runs in the CAPTURE phase so a bubble-phase
  // stopPropagation elsewhere (the tooltip popover's [data-tip] handler) can't
  // suppress it and leave two popovers open at once.
  document.addEventListener('click', (e) => {
    if (!chartDateBinding.chartId) return;
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    if (e.target.closest('#chartDatePopover') || e.target.closest('.chart-date-control')) return;
    closeChartDatePopover();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && chartDateBinding.chartId) closeChartDatePopover(); });

  // Focus trap: shared with the item-detail/blocked panel and the stage-editor modal
  // (24-item-detail.js). wireChartDatePopover runs once (state._cdpWired guard above).
  pop.addEventListener('keydown', _trapPanelFocus);

  pop.querySelectorAll('[data-cdp-preset]').forEach(b => {
    b.addEventListener('click', () => {
      if (!chartDateBinding.chartId) return;
      const key = b.getAttribute('data-cdp-preset');
      applyChartWindow(chartDateBinding.chartId, presetWindow(/** @type {string} */ (key)), key);   // presetWindow('all')=null; applyChartWindow keys off 'all'
    });
  });
  /** @type {HTMLElement} */ (document.getElementById('cdpApply')).addEventListener('click', () => {
    if (!chartDateBinding.chartId) return;
    const fromV = /** @type {HTMLInputElement} */ (document.getElementById('cdpFrom')).value;
    const toV = /** @type {HTMLInputElement} */ (document.getElementById('cdpTo')).value;
    // Parse BOTH bounds in local time so they round-trip with the date inputs,
    // which openChartDatePopover reads/writes using local Y-M-D parts.
    const from = fromV ? new Date(fromV + 'T00:00:00') : null;
    const to = toV ? new Date(toV + 'T23:59:59.999') : null;
    applyChartWindow(chartDateBinding.chartId, (from || to) ? { from, to } : null, 'custom');
  });
  /** @type {HTMLElement} */ (document.getElementById('cdpClear')).addEventListener('click', () => {
    if (chartDateBinding.chartId) applyChartWindow(chartDateBinding.chartId, null, null);
  });
}
