// ============================================================================
// TWEAKS PANEL
// ============================================================================
// Floating panel exposing the analysis thresholds. Lives at
// bottom-right; opened by the in-page Tweaks button. Each tweak persists to
// localStorage on change, so it survives reload for the current user.
(function tweaksPanelInit() {
  const panel = document.getElementById('tweaksPanel');
  const body  = document.getElementById('tweaksBody');
  const closeBtn = document.getElementById('tweaksClose');
  const resetBtn = document.getElementById('tweaksReset');
  if (!panel || !body) return;

  // Closed ⇒ inert + focus-return via the shared setPopoverInert.
  // setPopoverInert doesn't touch the `.open` class — the CSS slide/fade keys
  // off it — so that line stays here.
  const setTweaksOpen = (/** @type {boolean} */ open) => {
    if (open) closeToolsPanel();
    panel.classList.toggle('open', open);
    setPopoverInert(panel, open, document.getElementById('tweaksBtn'));
  };

  // Tweak spec — one row per knob. `path` supports either a flat state key
  // ('mcWarnPeriods') or a dotted array index ('blockerAgeBuckets.0'). A row with
  // `choices` offers only those day counts as a segmented toggle; every other row is a slider.
  // "Period" in help text means the unit chosen by the Throughput toggle
  // (Day / Week). The help text uses the live word so the user always reads
  // the unit they're actually working in.
  const periodWord = () => state.throughputPeriod === 'day' ? 'days' : 'weeks';
  /** @typedef {{path: string, label: string, help: string|(() => string), choices?: number[], unit?: string|(() => string), min?: number, max?: number, step?: number}} TweakRow */
  /** @type {{section: string, rows: TweakRow[]}[]} */
  const TWEAK_SPEC = [
    {
      section: 'Comparisons',
      rows: [
        { path: 'trendWindowDays',
          label: 'Comparison window',
          choices: [14, 28],
          help: 'Trend arrows and the Throughput tile compare the last this-many days with the same number before. Both choices are whole weeks, so each window holds the same mix of weekdays and weekends.' },
      ],
    },
    {
      section: 'Throughput chart',
      rows: [
        { path: 'throughputMaDays',
          label: 'Moving average',
          choices: [7, 14, 21, 28],
          help: 'Days averaged by the Throughput chart\u2019s moving-average line. Whole weeks keep the line steady when the pace is steady.' },
      ],
    },
    {
      section: 'Abandoned tile',
      rows: [
        { path: 'abandonedConcentrationThreshold',
          label: 'Concentration cutoff',
          unit: '%', min: 30, max: 70, step: 5,
          help: 'When at least this share of abandoned items has the same Type or Label, highlight that group in the Abandoned summary.' },
      ],
    },
    {
      section: 'Net Flow',
      rows: [
        { path: 'dcGreenRatio',
          label: 'Healthy at ratio \u2265',
          unit: '\u00d7', min: 0.80, max: 1.20, step: 0.05,
          help: 'Treat a delivery-to-arrival ratio at or above this value as healthy.' },
        { path: 'dcAmberRatio',
          label: 'Act below ratio',
          unit: '\u00d7', min: 0.50, max: 0.95, step: 0.05,
          help: 'Below this delivery-to-arrival ratio, flag that deliveries are falling behind arrivals.' },
        { path: 'dcWindow',
          label: 'Window',
          unit: () => ' ' + periodWord(), min: 1, max: 12, step: 1,
          help: () => `Compare deliveries and arrivals over this many recent ${periodWord()}, counted per day.` },
      ],
    },
    {
      section: 'Monte Carlo guard',
      rows: [
        { path: 'mcDisablePeriods',
          label: 'Disable below',
          unit: ' days', min: 7, max: 28, step: 1,
          help: 'Hide the forecast below this many days of covered history. Forecasts always use daily throughput, whatever the Throughput Day / Week setting.' },
        { path: 'mcWarnPeriods',
          label: 'Warn below',
          unit: ' days', min: 14, max: 56, step: 1,
          help: 'Below this many days of covered history, warn that the forecast range may be wide. A forecast is still hidden if either minimum-history or completed-item checks fail.' },
      ],
    },
    {
      section: 'Blocker age buckets',
      rows: [
        { path: 'blockerAgeBuckets.0',
          label: 'First boundary',
          unit: ' days', min: 1, max: 7, step: 1,
          help: 'Group currently blocked items by age since creation. The first group contains items younger than this many days.' },
        { path: 'blockerAgeBuckets.1',
          label: 'Second boundary',
          unit: ' days', min: 3, max: 14, step: 1,
          help: 'The second group starts at the first boundary and contains items younger than this many days.' },
        { path: 'blockerAgeBuckets.2',
          label: 'Third boundary',
          unit: ' days', min: 7, max: 30, step: 1,
          help: 'Items this old or older go in the final group for escalation. Age is measured from creation, not from when blocking began.' },
      ],
    },
  ];

  // Helpers to read / write a state field by path. Supports dotted paths into
  // array indices so blockerAgeBuckets[0..2] each appear as their own slider.
  const coerceKey = (/** @type {string} */ k) => isNaN(parseInt(k)) ? k : parseInt(k);
  const getByPathFrom = (/** @type {unknown} */ root, /** @type {string} */ p) => {
    let cur = root;
    for (const k of p.split('.')) {
      if (cur == null) return undefined;
      cur = /** @type {Record<string|number, unknown>} */ (cur)[coerceKey(k)];
    }
    return cur;
  };
  /** @param {string} p */
  function getByPath(p) { return getByPathFrom(state, p); }
  /** @param {string} p @param {unknown} val */
  function setByPath(p, val) {
    const parts = p.split('.');
    /** @type {Record<string|number, unknown>} */ 
    let cur = state;
    for (let i = 0; i < parts.length - 1; i++) cur = /** @type {Record<string|number, unknown>} */ (cur[coerceKey(parts[i])]);
    cur[coerceKey(parts[parts.length - 1])] = val;
  }
  // Default value for a path — read from the canonical TWEAK_DEFAULTS. Used
  // for the "is this changed?" detection AND for the Reset button.
  /** @param {string} p */
  function getDefault(p) { return getByPathFrom(TWEAK_DEFAULTS, p); }

  // Format a value for the row's right-aligned readout. Ratios show 2 decimal
  // places; integers show no decimals; percentages also no decimals.
  /** @param {TweakRow} row @param {unknown} v */
  function fmtValue(row, v) {
    if (typeof v !== 'number') return String(v);
    if (/** @type {number} */ (row.step) < 1) return v.toFixed(2);
    return String(v);
  }

  // Persistence: localStorage holds the user's overrides.
  const LS_KEY = 'flowDash.tweaks.v1';
  // The three blockerAgeBuckets boundaries have overlapping slider ranges
  // (1-7 / 3-14 / 7-30), so a hand-edited/stale blob (or a drag) can produce an INVERTED
  // order (e.g. [7,3,14]) that misassigns items to the wrong bucket. Clamp each later
  // boundary UP to the earlier one so the order stays monotonic non-decreasing (a clamp to
  // equal boundaries leaves a zero-width bucket — a harmless redundant row, not the
  // misassigning inversion). ONE guarded helper for both the load path and the live-drag
  // path so the `typeof number` guard (NaN-safety) can't drift between the two sites.
  /** @param {unknown} arr */
  function clampBlockerAgeBuckets(arr) {
    if (!(Array.isArray(arr) && arr.length === 3 && arr.every(v => typeof v === 'number'))) return;
    arr[1] = Math.max(arr[1], arr[0]);
    arr[2] = Math.max(arr[2], arr[1]);
  }

  // Cross-field invariants the live sliders enforce (MC: warn ≥ disable, or the
  // warn tier is unreachable; Net Flow: amber ≤ green, or the red/green bands
  // invert). Re-assert them after restoring persisted values so a hand-edited or
  // corrupt localStorage blob can't load a state the sliders would never allow.
  function clampTweakInvariants() {
    if (typeof state.mcWarnPeriods === 'number' && typeof state.mcDisablePeriods === 'number'
        && state.mcWarnPeriods < state.mcDisablePeriods) {
      state.mcWarnPeriods = state.mcDisablePeriods;
    }
    if (typeof state.dcAmberRatio === 'number' && typeof state.dcGreenRatio === 'number'
        && state.dcAmberRatio > state.dcGreenRatio) {
      state.dcAmberRatio = state.dcGreenRatio;
    }
    // Re-assert bucket ordering on restore (see clampBlockerAgeBuckets).
    clampBlockerAgeBuckets(state.blockerAgeBuckets);
  }
  function loadPersistedTweaks() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        // The restore reads only the row paths persistTweaks writes, so nothing else in storage reaches state,
        // and a choice row takes only a value from its own list, else its default.
        TWEAK_SPEC.forEach(section => {
          section.rows.forEach(r => {
            if (!Object.hasOwn(parsed, r.path)) return;
            const stored = parsed[r.path];
            setByPath(r.path, r.choices && !r.choices.includes(stored) ? getDefault(r.path) : stored);
          });
        });
        clampTweakInvariants();
      }
    } catch (e) { /* ignore corrupt storage */ }
  }
  function persistTweaks() {
    try {
      /** @type {Record<string, unknown>} */
      const dump = {};
      TWEAK_SPEC.forEach(section => {
        section.rows.forEach(r => { dump[r.path] = getByPath(r.path); });
      });
      localStorage.setItem(LS_KEY, JSON.stringify(dump));
    } catch (e) { /* quota / private mode \u2014 ignore */ }
  }

  loadPersistedTweaks();

  // unit / help can be either a string or a function that returns a string
  // (used so Window / MC bounds can show the current Throughput period word).
  const resolve = (/** @type {string|(() => string)|undefined} */ v) => typeof v === 'function' ? v() : (v || '');
  // A choice row's control: the segmented period-toggle pattern, one button per listed value,
  // so only a value from the row's own list reaches the markup.
  const choiceToggle = (/** @type {TweakRow} */ r, /** @type {unknown} */ val) => html`<div class="period-toggle" role="group" aria-label="${r.label}">${/** @type {number[]} */ (r.choices).map(c => {
    const on = c === val;
    return html`<button type="button" data-path="${r.path}" data-choice="${c}"${on ? html` class="active"` : ''} aria-pressed="${on}">${c} days</button>`;
  })}</div>`;
  // Build the panel body. Re-runs after a Reset, so we can't cache row nodes.
  function buildBody() {
    setHtml(/** @type {HTMLElement} */ (body), html`${TWEAK_SPEC.map(section => html`
      <div class="tweaks-section">
        <div class="tweaks-section-title">${section.section}</div>
        ${section.rows.map(r => {
          const val = getByPath(r.path);
          const def = getDefault(r.path);
          const changed = val !== def;
          return html`<div class="tweak-row" data-path="${r.path}">
            <div class="tweak-row-head">
              <span class="tweak-row-label">${r.label}${changed ? html`<span class="tweak-row-changed">edited</span>` : ''}</span>
              ${r.choices ? '' : html`<span class="tweak-row-value">${fmtValue(r, val)}${resolve(r.unit)}</span>`}
            </div>
            ${r.choices ? choiceToggle(r, val) : html`<input type="range" min="${r.min}" max="${r.max}" step="${r.step}" value="${val}" data-path="${r.path}" aria-label="${r.label}">`}
            ${r.help ? html`<div class="tweak-row-help">${resolve(r.help)}</div>` : ''}
          </div>`;
        })}
      </div>
    `)}`);
  }
  buildBody();
  // Expose rebuild so external code (e.g. the Throughput-period toggle) can
  // refresh the panel's period-word readouts without poking around inside
  // this IIFE. Cheap and idempotent.
  window.__tweaksRebuild = () => { buildBody(); };

  // Live update: every range input drives state + persistence + render.
  // We keep refresh() debounced (rAF) because dragging a slider fires many
  // input events per second and each refresh re-runs the entire dashboard.
  let refreshScheduled = false;
  body.addEventListener('input', e => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    if (input.tagName !== 'INPUT' || input.type !== 'range') return;
    const path = input.dataset.path;
    if (!path) return;
    const numeric = input.step.includes('.') ? parseFloat(input.value) : parseInt(input.value);
    setByPath(path, numeric);
    // Cross-field sanity (MC guard): warn must sit at or above disable, or the warn
    // tier silently becomes unreachable (everything below warn would already be
    // disabled). Dragging either slider past the other drags the sibling along; the
    // debounced rebuild below re-syncs the sibling's slider UI, and persistTweaks
    // below saves the sibling's new value with it.
    if (path === 'mcDisablePeriods' && typeof state.mcWarnPeriods === 'number' && state.mcWarnPeriods < numeric) {
      setByPath('mcWarnPeriods', numeric);
    } else if (path === 'mcWarnPeriods' && typeof state.mcDisablePeriods === 'number' && state.mcDisablePeriods > numeric) {
      setByPath('mcDisablePeriods', numeric);
    } else if (path === 'dcGreenRatio' && typeof state.dcAmberRatio === 'number' && state.dcAmberRatio > numeric) {
      // Net Flow: red threshold (amber) must stay at or below the green threshold,
      // or the banding inverts. Drag green down past amber → amber follows it down.
      setByPath('dcAmberRatio', numeric);
    } else if (path === 'dcAmberRatio' && typeof state.dcGreenRatio === 'number' && state.dcGreenRatio < numeric) {
      setByPath('dcGreenRatio', numeric);
    }
    // blockerAgeBuckets boundaries also need cross-field ordering on drag (see
    // clampBlockerAgeBuckets). Its own branch — the array-wide clamp doesn't fit the
    // single-sibling shape above.
    if (path.startsWith('blockerAgeBuckets.')) {
      clampBlockerAgeBuckets(state.blockerAgeBuckets);
    }
    // Update the row's value readout immediately; full body rebuild happens
    // on debounce + refresh() so the "edited" pill flicks on cleanly.
    const row = input.closest('.tweak-row');
    const valEl = row && row.querySelector('.tweak-row-value');
    if (valEl) {
      const rowSpec = TWEAK_SPEC.flatMap(s => s.rows).find(r => r.path === path);
      if (rowSpec) {
        const unitStr = resolve(rowSpec.unit);
        valEl.textContent = `${fmtValue(rowSpec, numeric)}${unitStr}`;
      }
    }
    persistTweaks();
    if (!refreshScheduled) {
      refreshScheduled = true;
      requestAnimationFrame(() => {
        refreshScheduled = false;
        buildBody();           // refresh the "edited" pills
        if (state.rows && state.rows.length > 0) refresh();
      });
    }
  });

  // A choice button sets its row to that value, saves it and re-renders, keeping focus on the
  // chosen button across the panel rebuild. A press on the value already chosen does nothing.
  body.addEventListener('click', e => {
    const btn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('button[data-choice]'));
    if (!btn) return;
    const path = /** @type {string} */ (btn.dataset.path);
    const value = Number(btn.dataset.choice);
    if (getByPath(path) === value) return;
    setByPath(path, value);
    persistTweaks();
    buildBody();
    /** @type {HTMLElement} */ (body.querySelector(`button[data-path="${path}"][data-choice="${value}"]`)).focus();
    if (state.rows && state.rows.length > 0) refresh();
  });

  // Reset: revert every path to its TWEAK_DEFAULTS value and clear localStorage.
  // Null-guard each button independently — the panel and body alone are
  // enough for the tweaks to function; if either control button gets removed
  // from the template later, the rest of the IIFE should still complete its
  // setup (loadPersistedTweaks, the Escape and Tools listeners, etc.).
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      TWEAK_SPEC.forEach(section => {
        section.rows.forEach(r => setByPath(r.path, getDefault(r.path)));
      });
      try { localStorage.removeItem(LS_KEY); } catch (e) {}
      buildBody();
      if (state.rows && state.rows.length > 0) refresh();
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', () => setTweaksOpen(false));
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.classList.contains('open')) setTweaksOpen(false);   // setPopoverInert restores focus to the visible Tools trigger
  });

  // Tools re-entry dismisses Tweaks before the disclosure's bubbling opener runs.
  /** @type {HTMLElement} */ (document.getElementById('toolsBtn')).addEventListener('click', () => {
    if (panel.classList.contains('open')) setTweaksOpen(false);
  }, { capture: true });
  // The in-page Tools action opens the panel and moves focus to its Close button.
  const inPageBtn = document.getElementById('tweaksBtn');
  if (inPageBtn) {
    inPageBtn.addEventListener('click', () => {
      setTweaksOpen(true);
      /** @type {HTMLElement} */ (closeBtn).focus();
    });
  }
})();
