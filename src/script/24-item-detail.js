// ============================================================================
// PHASE 2: ITEM DETAIL SIDE PANEL (Aging WIP click-through)
// ============================================================================
// Clicking a bar on the Aging WIP chart opens a slide-in side panel with the
// item's full record: type, status, assignee, dates, active age computed against
// percentile thresholds, and a categorised time-in-status breakdown. The
// "Copy talking points" action puts a markdown-formatted summary of the top
// aged items onto the clipboard — directly useful for standup prep.

// ── Shared panel choreography (every detail/list slide-in builds on these three) ──
// beginDetailPanel resolves the panel + backdrop and, on a FRESH open only, captures the
// opener for focus-restore before the upcoming innerHTML rebuild detaches focus. Returns
// null when the chrome is absent (the caller early-returns).
function beginDetailPanel() {
  const panel = document.getElementById('detailPanel');
  const backdrop = document.getElementById('detailBackdrop');
  if (!panel || !backdrop) return null;
  restoreInspectorEvidence(panel);
  state.epicInspector = null;
  if (!panel.classList.contains('open')) state._panelReturnFocus = document.activeElement;
  return { panel, backdrop };
}
// finishDetailPanel runs right after innerHTML is set: reveal the panel + backdrop, name +
// focus-trap the dialog for AT, and wire the close button.
/** @param {HTMLElement} panel @param {HTMLElement} backdrop @param {string} label */
function finishDetailPanel(panel, backdrop, label) {
  panel.classList.add('open');
  panel.setAttribute('aria-hidden', 'false');
  // aria-hidden alone doesn't pull the panel out of the tab order — mirror
  // 27-tweaks-panel.js's open/close inert toggle so a closed panel's buttons can't be
  // reached by keyboard (axe aria-hidden-focus).
  panel.inert = false;
  backdrop.classList.add('open');
  activatePanelA11y(panel, label);
  /** @type {HTMLElement} */ (document.getElementById('detailClose')).addEventListener('click', closeItemDetail);
}
// Keep the chart canvases, pinned controls and staged evidence in a single location at a time.
/** @param {HTMLElement} panel */
function restoreInspectorEvidence(panel) {
  const snapshot = panel.querySelector('#bugCardSnapshot');
  if (snapshot) {
    if (snapshot.contains(tooltipSystem.currentTrigger)) tooltipSystem.unpin();
    document.getElementById('qualitySnapshotStore')?.append(snapshot);
  }
  panel.querySelector('.quality-coverage')?.remove();
  const body = panel.querySelector('.engineering-inspector');
  if (!body) return;
  if (body.contains(tooltipSystem.currentTrigger)) tooltipSystem.unpin();
  document.getElementById('engineeringEvidence')?.append(...body.children);
  body.remove();
}

/**
 * @typedef {{key: string, filter: EpicFilter, delta: number,
 *   scenario: {memo: EpicForecastMemo|undefined, scope: number, result: EpicSimulation|null}|null}} EpicInspectorState
 */

/** @param {ParentItemRecord} epic @param {number} nowMs */
function openEpicInspector(epic, nowMs) {
  const chrome = beginDetailPanel();
  if (!chrome) return;
  const { panel, backdrop } = chrome;
  state.epicInspector = { key: epic.key, filter: 'all', delta: 0, scenario: null };
  setHtml(panel, html`${detailPanelHeader({ eyebrow: 'Epic Inspector', key: epic.key, summary: epic.summary })}
    <div class="detail-panel-body epic-inspector"></div>`);
  renderEpicInspector(epic, nowMs);
  finishDetailPanel(panel, backdrop, `Epic Inspector, ${epic.key}`);
}

/** @param {ParentItemRecord[]} epics @param {number} nowMs @param {NodeListOf<HTMLButtonElement>} [openers] */
function syncEpicInspector(epics, nowMs, openers) {
  const inspector = state.epicInspector;
  if (!inspector) return;
  const index = epics.findIndex(epic => epic.key === inspector.key);
  if (index < 0) {
    closeItemDetail();
    return;
  }
  state._panelReturnFocus = openers?.[index] ?? null;
  renderEpicInspector(epics[index], nowMs);
}

/** @param {ParentItemRecord} epic @param {EpicInspectorState} inspector */
function epicInspectorSimulation(epic, inspector) {
  const { pool, result } = epic.forecast;
  if (!pool || inspector.delta === 0) {
    inspector.scenario = null;
    return result;
  }
  const scope = epic.remaining + inspector.delta;
  const memo = state.parentForecastMemo.get(epic.key);
  if (inspector.scenario?.memo !== memo || inspector.scenario?.scope !== scope) {
    inspector.scenario = { memo, scope, result: simulateEpicFinish(scope, pool) };
  }
  return inspector.scenario.result;
}

/** @param {EpicSimulation} result @param {number} nowMs */
function epicFinishHistogram(result, nowMs) {
  const max = Math.max(1, ...result.bins.map(bin => bin.count));
  const bars = result.bins.map(({ day, last, count }) => {
    const from = fmtFullDate(epicFinishDate(nowMs, day));
    const until = last > day ? fmtFullDate(epicFinishDate(nowMs, last)) : null;
    const label = until ? `${from} to ${until}` : from;
    return { from, until, count, label };
  });
  const last = bars[bars.length - 1];
  const censored = result.runawayFraction > 0
    ? `${(result.runawayFraction * 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}% of trials did not finish within ${MC_HORIZON_DAYS} days.`
    : '';
  return html`<div class="epic-histogram" role="img" aria-label="Finish date histogram. ${bars.filter(({ count }) => count > 0).map(({ label, count }) => `${label}, ${count} finishes`).join('; ')}. ${censored}">
    <div class="epic-histogram-bars" aria-hidden="true">
      ${bars.map(({ label, count }) => html`<span title="${label} · ${count} trial finishes" style="height:${100 * count / max}%"></span>`)}
    </div>
    <div class="epic-histogram-labels" aria-hidden="true"><span>${bars[0].from}</span>${bars.length > 1 || last.until ? html`<span>${last.until || last.from}</span>` : ''}</div>
  </div>${censored ? html`<p>${censored}</p>` : ''}`;
}

/** @param {ParentItemRecord} epic @param {EpicInspectorState} inspector @param {number} nowMs */
function epicInspectorForecast(epic, inspector, nowMs) {
  const { forecast, remaining } = epic;
  const confidence = state.epicConfidence;
  if (!forecast.pool) return html`<p>${forecast.reason}</p>${forecast.facts.map(fact => html`<p>${fact}</p>`)}`;
  const result = epicInspectorSimulation(epic, inspector);
  const days = epicFinishDays(result, confidence);
  const scope = remaining + inspector.delta;
  const baseline = epicFinishDays(forecast.result, confidence);
  const shift = days !== null && baseline !== null ? days - baseline : null;
  const impact = inspector.delta === 0 ? 'Try adding or removing remaining work.'
    : shift === null ? 'A date comparison is unavailable at this confidence.'
      : shift === 0 ? `The ${confidence}% finish date stays the same.`
        : Math.sign(shift) !== Math.sign(inspector.delta)
          ? 'Simulation variation can produce different finish dates across runs.'
          : `The ${confidence}% finish date moves ${Math.abs(shift)} ${Math.abs(shift) === 1 ? 'day' : 'days'} ${shift > 0 ? 'later' : 'earlier'}.`;
  return html`
    <p class="epic-forecast-headline">
      <strong>${days === null ? 'Finish date unavailable' : fmtFullDate(epicFinishDate(nowMs, days))}</strong>
      ${confidence}% confidence · ${scope} ${inspector.delta === 0 ? 'loaded' : 'simulated'} children remaining
    </p>
    ${result ? html`<div class="period-toggle epic-percentiles" role="group" aria-label="Select confidence percentile">
      ${EPIC_CONFIDENCES.map(level => {
        const rank = epicFinishDays(result, level);
        return html`<button type="button" class="${level === confidence ? 'active' : ''}" data-epic-action="confidence-${level}" data-epic-confidence="${level}"
          aria-pressed="${level === confidence}"><span>${level}% chance</span>
          ${rank === null ? html`<strong>Beyond horizon</strong><span>${MC_HORIZON_DAYS}-day limit</span>`
            : html`<strong>${fmtFullDate(epicFinishDate(nowMs, rank))}</strong><span>On or before</span>`}
        </button>`;
      })}
    </div>
    ${days === null ? html`<p>Review the remaining scope and child delivery history.</p>` : ''}
    ${epicFinishHistogram(result, nowMs)}` : html`<p class="epic-forecast-error">${inspector.delta === 0 ? forecast.reason
      : `Scenario forecast unavailable within the ${MC_HORIZON_DAYS}-day horizon. Adjust the change in scope or review the child delivery history.`}</p>`}
    <div class="epic-scope">
      <span>If scope changes</span>
      <button type="button" class="btn btn-ghost" data-epic-action="remove" aria-label="Remove one child from scope" ${scope <= EPIC_MIN_SCOPE ? html`disabled` : ''}>−</button>
      <span class="epic-scope-value">${inspector.delta > 0 ? '+' : ''}${inspector.delta}</span>
      <button type="button" class="btn btn-ghost" data-epic-action="add" aria-label="Add one child to scope" ${inspector.delta >= EPIC_SCOPE_MAX_INCREASE ? html`disabled` : ''}>+</button>
    </div>
    <p>${impact}</p>
    ${forecast.facts.map(fact => html`<p>${fact}</p>`)}
    <p>Forecasts use ${MC_SIM_COUNT.toLocaleString()} trials from this epic’s own child delivery history. Scope changes here only affect this simulation.</p>`;
}

/** @param {ParentItemRecord} epic @param {EpicFilter} filter */
function epicInspectorChildren(epic, filter) {
  const counts = epic.counts;
  if (!counts) return html`<p>Child identities are ambiguous. Load unique item identities and reload.</p>`;
  const options = /** @type {const} */ ([
    ['all', 'All', epic.children.length], ['open', counts.unknown ? 'Known open' : 'Open', epic.remaining],
    ['active', 'Active', counts.inProgress], ['done', 'Done', counts.done],
  ]);
  const visible = epic.children.filter(child => filter === 'all'
    || (filter === 'open' && (child.state === 'inProgress' || child.state === 'notStarted'))
    || (filter === 'active' && child.state === 'inProgress') || (filter === 'done' && child.state === 'done'));
  return html`
    <div class="epic-filters" role="group" aria-label="Filter epic children">
      ${epicFilterButtons(options, filter)}
    </div>
    ${counts.unknown ? html`<p>Known open leaves out ${epicUnknownText(counts)}. Check status history and completion settings.</p>` : ''}
    ${visible.length ? html`<ul class="epic-children" role="list">
      ${visible.map(child => html`<li>
        <span class="epic-child-icon epic-work-tone" data-child-state="${child.state}" aria-hidden="true">${child.state === 'done' ? icon('check') : ''}</span>
        <div class="epic-child-name"><strong>${child.summary || child.key}</strong>${child.summary !== child.key && child.summary ? html`<span>${child.key}</span>` : ''}</div>
        <div class="epic-child-status"><span>${EPIC_CHILD_LABELS[child.state]}</span>
          ${child.age !== null ? html`<span>${parentDaysText(child.age)}</span>` : child.state === 'inProgress' ? html`<span>Age unavailable</span>` : ''}
        </div>
      </li>`)}
    </ul>` : html`<p>No loaded children match this filter.</p>`}`;
}

/** @param {ParentItemRecord} epic @param {number} nowMs */
function renderEpicInspector(epic, nowMs) {
  const body = document.querySelector('#detailPanel .epic-inspector');
  const inspector = state.epicInspector;
  if (!body || !inspector) return;
  const scroll = body.scrollTop;
  const focused = document.activeElement;
  const action = focused?.getAttribute('data-epic-action');
  const filter = focused?.getAttribute('data-epic-filter');
  inspector.delta = epic.forecast.pool ? Math.max(EPIC_MIN_SCOPE - epic.remaining, inspector.delta) : 0;
  const readout = body.querySelector('[role="status"]');
  setHtml(body, html`
    <section class="epic-inspector-card" aria-labelledby="epicProgressHeading">
      <h3 id="epicProgressHeading">Progress</h3>
      ${epicProgress(epic, true)}
      ${[epic.parentState, epic.time, epic.comparison, epic.changes].filter(Boolean).map(fact => html`<p>${fact}</p>`)}
      <p>Counts direct linked children in the full loaded dataset. The source may contain more children.</p>
    </section>
    <section class="epic-inspector-card" aria-labelledby="epicForecastHeading">
      <h3 id="epicForecastHeading">Finish forecast</h3>
      ${epicInspectorForecast(epic, inspector, nowMs)}
    </section>
    <section class="epic-inspector-card" aria-labelledby="epicChildrenHeading">
      <h3 id="epicChildrenHeading">Children</h3>
      ${epicInspectorChildren(epic, inspector.filter)}
    </section>
    <div class="visually-hidden" role="status"></div>`);
  if (readout) {
    body.querySelector('[role="status"]')?.replaceWith(readout);
    const forecastReadout = body.querySelector('.epic-forecast-error') ?? body.querySelector('.epic-forecast-headline');
    readout.textContent = forecastReadout?.textContent?.trim() ?? '';
  }
  if (focused && (action || filter) && !document.contains(focused)) {
    const id = action || filter || '';
    const selector = action ? 'data-epic-action' : 'data-epic-filter';
    const replacement = /** @type {HTMLButtonElement|null} */ (body.querySelector(`[${selector}="${CSS.escape(id)}"]`));
    const alternate = action === 'add' ? 'remove' : 'add';
    const promote = /** @type {HTMLButtonElement|null} */ (body.querySelector(`[data-epic-action="${alternate}"]`));
    (replacement && !replacement.disabled ? replacement : promote || document.getElementById('detailClose'))?.focus({ preventScroll: true });
  }
  body.scrollTop = scroll;
  body.querySelectorAll('button').forEach(node => {
    const button = /** @type {HTMLButtonElement} */ (node);
    button.addEventListener('click', () => {
      const action = button.dataset.epicAction;
      if (button.dataset.epicFilter) {
        inspector.filter = /** @type {EpicFilter} */ (button.dataset.epicFilter);
      } else if (action === 'add' || action === 'remove') {
        inspector.delta += action === 'add' ? 1 : -1;
      } else if (action?.startsWith('confidence-')) {
        state.epicConfidence = /** @type {EpicConfidence} */ (Number(action.slice('confidence-'.length)));
        renderParentItems();
        return;
      }
      renderEpicInspector(epic, nowMs);
    });
  });
}

/** @param {HTMLButtonElement} button */
function openEngineeringInspector(button) {
  const chrome = beginDetailPanel();
  if (!chrome) return;
  const { panel, backdrop } = chrome;
  const id = /** @type {string} */ (button.dataset.inspect);
  const key = (button.querySelector('.engineering-label') || button).textContent || '';
  const eyebrow = button.closest('.engineering-production, .engineering-rest') ? 'Production delivery (DORA)' : 'Engineering flow';
  const summary = id === 'productionInfo' ? 'GitHub production deployments'
    : id === 'deploymentFrequencyCard' ? engineeringShownMember().nameWithOwner
      : id === 'reviewResponseCard' || id === 'changeLeadCard' ? engineeringPooledMembers().map(member => member.nameWithOwner).join(', ')
        : '';
  setHtml(panel, html`${detailPanelHeader({ eyebrow, key, summary })}<div class="detail-panel-body engineering-inspector"></div>`);
  const body = /** @type {HTMLElement} */ (panel.querySelector('.engineering-inspector'));
  const ids = id === 'productionInfo' ? [id, 'deploymentFrequencyCard', 'changeLeadCard'] : [id];
  for (const card of ids) body.append(/** @type {HTMLElement} */ (document.getElementById(card)));
  finishDetailPanel(panel, backdrop, key);
  resizeEngineeringCharts(body);
}

// wireBlockedItemClicks binds each rendered .blocked-item row (in items order) to onPick.
// (The app wiring is index-based; the per-row data-key="<issue key>" attribute is NOT read
// here but IS a stable test affordance — the drill-in specs read it to assert WHICH item a
// click opened. Keep it — eslint/app-only "dead" reads don't see the test-suite reader.)
// Index-based — the buttons render via items.map, so DOM order === items order — which drops
// the per-panel key-matching (and the (row.key||'') drift it had grown between panels).
/** @template T @param {HTMLElement} panel @param {readonly T[]} items @param {(item: T) => void} onPick */
function wireBlockedItemClicks(panel, items, onPick) {
  panel.querySelectorAll('.blocked-item').forEach((btn, i) => {
    btn.addEventListener('click', () => { const it = items[i]; if (it) onPick(it); });
  });
}

// The `.detail-panel-header` block six panel renderers repeat: eyebrow/key/summary
// + the close button.
/** @param {{eyebrow: string, key: string, summary: string}} header */
function detailPanelHeader({ eyebrow, key, summary }) {
  return html`
    <div class="detail-panel-header">
      <div style="min-width:0; flex:1;">
        <div class="detail-panel-eyebrow">${eyebrow}</div>
        <div class="detail-panel-key">${key}</div>
        <div class="detail-panel-summary">${summary}</div>
      </div>
      <button class="btn btn-icon" id="detailClose" type="button" aria-label="Close">${icon('close')}</button>
    </div>
  `;
}

// The header + `.detail-panel-body` + empty-state + `.blocked-list` of `.blocked-item`
// rows the panel renderers repeat. rowSpec(item) returns RAW { dataKey, badge, summary,
// meta, tools } — dataKey/badge/summary/each meta segment and every tools string are
// escaped ONCE here, by the html template (the point of this helper: one markup path instead
// of copies across every call site). dataKey is ALWAYS shown as the row's key text; the
// `data-key="…"` ATTRIBUTE itself is only emitted when noDataKeyAttr isn't set
// (the scatter item lists, openChartPeriodsPanel and openBugStatusesPanel set it — their rows
// are index-wired only, no per-row attribute, though the key still displays).
// tools (optional) is a STRUCTURED spec, never markup, rendered as a `.blocked-item-tools`
// SIBLING after the row button (never inside it: nested interactive content is invalid and the
// row click would fire): { chips: [{ text, note, title, kind: 'label'|'dep'|'tag', remove: { episodeId, tag, itemKey } }],
// add: { episodeId, itemKey } }. Panel-level `vocabulary` (string[]) renders the shared
// <datalist> the add inputs list, and `note` a one-line caveat under the list.
/**
 * @typedef {{kind: string, text: string, note?: string, title?: string, remove?: {episodeId: string, tag: string, itemKey: string}}} ListRowChip
 * @typedef {{chips?: ListRowChip[], add?: {episodeId: string, itemKey: string}|null}} ListRowTools
 * @typedef {{dataKey: string|null|undefined, badge?: string, summary?: string|null, meta?: string[], tools?: ListRowTools}} ListRowSpec
 */
/**
 * @template T
 * @param {{eyebrow: string, key: string, summary: string, emptyMessage: string, items: readonly T[], rowSpec: (item: T) => ListRowSpec,
 *   noDataKeyAttr?: boolean, vocabulary?: string[]|null, note?: string}} spec
 */
function renderListPanel({ eyebrow, key, summary, emptyMessage, items, rowSpec, noDataKeyAttr = false, vocabulary = null, note = '' }) {
  return html`
    ${detailPanelHeader({ eyebrow, key, summary })}
    <div class="detail-panel-body">
      ${items.length ? listPanelItems(items, rowSpec, noDataKeyAttr) : html`<div class="detail-empty">${emptyMessage}</div>`}
      ${note ? html`<div class="cause-tag-panel-note">${note}</div>` : ''}
      ${Array.isArray(vocabulary) ? html`<datalist id="causeTagVocab">${vocabulary.map(v => html`<option value="${v}"></option>`)}</datalist>` : ''}
    </div>
  `;
}

/** @template T @param {readonly T[]} items @param {(item: T) => ListRowSpec} rowSpec @param {boolean} [noDataKeyAttr] */
function listPanelItems(items, rowSpec, noDataKeyAttr = false) {
  const rows = items.map(it => {
    const { dataKey, badge, summary: rowSummary, meta, tools } = rowSpec(it);
    const metaHtml = (meta || []).map((seg, i) => html`${i ? html`<span>·</span>` : ''}<span>${seg}</span>`);
    return html`
      <button class="blocked-item" type="button"${!noDataKeyAttr && dataKey != null ? html` data-key="${dataKey}"` : ''}>
        <div class="blocked-item-top">
          <span class="blocked-item-key">${dataKey || '—'}</span>
          <span class="blocked-item-age">${badge || ''}</span>
        </div>
        <div class="blocked-item-summary">${rowSummary || '(no summary)'}</div>
        <div class="blocked-item-meta">${metaHtml}</div>
      </button>
      ${tools ? rowToolsHtml(tools) : ''}
    `;
  });

  return html`<div class="blocked-list">${rows}</div>`;
}
// The tools strip under one list row (see renderListPanel). Every string is escaped here, by the html template.
/** @param {ListRowTools} tools */
function rowToolsHtml({ chips = [], add = null }) {
  const chipHtml = chips.map(ch => html`<span class="cause-chip cause-chip-${ch.kind}"${ch.title ? html` title="${ch.title}"` : ''}>${ch.text}${ch.note ? html` <small>${ch.note}</small>` : ''}${ch.remove
    ? html`<button type="button" class="cause-chip-remove" data-episode-id="${ch.remove.episodeId}" data-remove-tag="${ch.remove.tag}" aria-label="Remove tag ${ch.remove.tag} from ${ch.remove.itemKey}">${icon('close', 'sm')}</button>`
    : ''}</span>`);
  const addHtml = add ? html`<form class="cause-tag-add" data-episode-id="${add.episodeId}">
      <input type="text" list="causeTagVocab" maxlength="${CAUSE_TAG_MAX_LENGTH}" placeholder="Add a cause tag" aria-label="Add a cause tag to ${add.itemKey}" autocomplete="off">
      <button class="btn btn-ghost" type="submit">Add</button>
    </form>` : '';
  return html`<div class="blocked-item-tools">${chipHtml}${addHtml}</div>`;
}

// "At a glance" Status category: show Jira's OWN raw category wording when the effective
// category still matches the raw mapping; otherwise show the effective category's label.
// It diverges from the raw text whenever the effective category can't be expressed by Jira's
// raw column — a stage-editor re-categorisation, OR (on a transition import) an inferred
// wait/abandoned, since Jira's 3-bucket Status Category has no wait/cancelled and the raw
// column is often blank there anyway. The common To-Do / In-Progress / Done case keeps Jira's
// own wording, so there's no surprise "To Do"→"Backlog" relabel of an un-recategorised status.
/** @param {NormalizedIssue} row */
function statusCategoryLabel(row) {
  if (state.githubRepository) return 'Unavailable';
  const effCat = effectiveStatusCategory(row);
  return (effCat && effCat !== mapJiraStatusCategory(row.statusCategory))
    ? CFD_CATEGORY_LABEL[/** @type {keyof typeof CFD_CATEGORY_LABEL} */ (effCat)]
    : (row.statusCategory || '—');
}

/**
 * @typedef {{p50: number|null, p85: number|null, p95: number|null, unit?: DurationUnit}} ItemDetailPercentiles
 * @typedef {{context?: string, leadTimeDays?: number|null, cycleTimeDays?: number|null}} ItemDetailOptions
 */
/** @param {NormalizedIssue} row @param {ItemDetailPercentiles|null} [agePercentiles] @param {ItemDetailOptions} [opts] */
function openItemDetail(row, agePercentiles, opts = {}) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;
  const repository = !!state.githubRepository;

  // opts.context: 'aging' (default — in-flight WIP), 'leadtime' (delivered item
  //   from the Lead Time scatter), or 'cycletime' (delivered item from the
  //   Cycle Time scatter), or 'abandoned' (a cancelled item: its facts and status
  //   history with no headline number, because abandoned work is counted, never
  //   timed; the panel names the date the item was abandoned). Controls the eyebrow/section labels and which metric drives the
  //   headline number + percentile band classification.
  // opts.leadTimeDays / opts.cycleTimeDays: pre-computed headline value. We
  //   accept it directly rather than recomputing so the panel always agrees
  //   with the chart point the user clicked.
  const ctxKind = opts.context === 'leadtime' ? 'leadtime'
                : opts.context === 'cycletime' ? 'cycletime'
                : opts.context === 'abandoned' ? 'abandoned'
                : 'aging';
  let headlineDays = null;
  let includesLive = false;
  let recorded = true;
  if (ctxKind === 'leadtime') {
    headlineDays = opts.leadTimeDays != null ? opts.leadTimeDays : null;
  } else if (ctxKind === 'cycletime' && !repository) {
    headlineDays = opts.cycleTimeDays != null ? opts.cycleTimeDays : null;
  } else if (ctxKind === 'aging' && !repository) {
    const age = getCommitmentAge(row, new Date());
    headlineDays = age.days;
    includesLive = age.includesLive;
    recorded = age.recorded;
  }
  const ageDefect = ctxKind === 'aging' && !recorded ? timeInStatusDefect(row, 'todo') : null;

  // Determine threshold band for the headline colour and label. For aging
  // WIP, "past 95th" reads as a warning (item is taking longer than 95% of
  // historicals did to complete). For a delivered item it's a factual band —
  // the same colours work for both since they communicate the same
  // statistical position.
  // hasCohortBand: only band against percentiles when we actually have a cohort
  // AND a headline value. Several real drill-in paths pass agePercentiles=null on
  // purpose (blocked-cluster aging, period-list lead rows, alarm-driven
  // aging) — without this gate the defaults below would paint a 200-day item a
  // false green "within 50th percentile". When there's no cohort, the chip
  // degrades to a neutral "no cohort to compare" state (rendered at the chip site).
  // An all-null bands object passes !! but has no cohort; require a real band.
  const hasCohortBand = headlineDays != null && !!agePercentiles
    && (agePercentiles.p50 != null || agePercentiles.p85 != null || agePercentiles.p95 != null);
  let bandClass = 'green', bandLabel = 'within 50th percentile';
  if (hasCohortBand) {
    const { p50, p85, p95 } = agePercentiles;
    if (p95 && /** @type {number} */ (headlineDays) >= p95) { bandClass = 'red'; bandLabel = 'past 95th percentile'; }
    else if (p85 && /** @type {number} */ (headlineDays) >= p85) { bandClass = 'amber'; bandLabel = 'past 85th percentile'; }
    else if (p50 && /** @type {number} */ (headlineDays) >= p50) { bandClass = 'blue'; bandLabel = 'between 50th–85th'; }
  }

  const eyebrowText = repository && ctxKind !== 'leadtime' ? 'Repository issue' : (ctxKind === 'leadtime' || ctxKind === 'cycletime') ? 'Delivered item'
                    : ctxKind === 'abandoned' ? 'Abandoned item'
                    : 'Aging WIP item';
  const sectionHeading = ctxKind === 'leadtime' ? 'Lead time'
                       : ctxKind === 'cycletime' ? 'Cycle time'
                       : 'Active age';
  const distLabel = ctxKind === 'leadtime' ? 'Team lead time distribution'
                  : ctxKind === 'cycletime' ? 'Team cycle time distribution'
                  : 'Team SLE distribution';

  // Delivered items (Lead/Cycle scatter) get a "Copy details" affordance —
  // a markdown summary of this single ticket for pasting into a retro doc,
  // ticket comment, or message. Distinct from aging WIP's "Copy talking
  // points", which summarises the whole top-N aging cohort for standup prep.
  const isDelivered = ctxKind === 'leadtime' || ctxKind === 'cycletime';
  // A Lead or Cycle Time panel follows its own card and tile unit; an aging panel follows the
  // aging bands it was handed; every other clock reads days.
  const durationUnit = ctxKind === 'cycletime' ? durationDisplayUnit(getCycleTimeSeries().series)
                     : ctxKind === 'leadtime' ? durationDisplayUnit(getLeadTimeSeries().series)
                     : ctxKind === 'aging' ? agePercentiles?.unit || 'days'
                     : 'days';
  const itemDetailText = isDelivered
    ? buildItemDetailText(row, sectionHeading, headlineDays, hasCohortBand ? bandLabel : null, agePercentiles, durationUnit)
    : null;

  // Time-in-status breakdown — ordered by workflow STAGE (To Do → … → Done) so the
  // timeline reads in flow order, not by time in status magnitude (which read random). The
  // TiS key (status name on transitions, numeric TiS id on snapshot) resolves
  // through state.stageIndexOf, built in that same id-space. Ties (same stage) and
  // any status not in a stage fall back to descending time in status. The list follows the
  // user's stage-editor order automatically.
  const stageIndexOf = state.stageIndexOf || (() => null);
  const totalLongerThanItem = isStoredTimeInStatusTotalLongerThanItem(row);
  const tisRows = Object.entries(row.timeInStatus || {})
    .map(([id, ms]) => {
      const cat = state.statusCategoriesById[id] || 'active';
      const name = state.statusIdNames[id] || `Status #${id}`;
      const defect = timeInStatusValueDefect(row, ms, totalLongerThanItem);
      return { id, cat, name, defect, days: defect ? null : ms / MS_PER_DAY, stageIdx: stageIndexOf(id) };
    })
    .sort((a, b) => {
      if (a.stageIdx != null && b.stageIdx != null && a.stageIdx !== b.stageIdx) return a.stageIdx - b.stageIdx;
      if (a.stageIdx != null && b.stageIdx == null) return -1;  // placed statuses before unplaced
      if (a.stageIdx == null && b.stageIdx != null) return 1;
      return /** @type {number} */ (b.days) - /** @type {number} */ (a.days);                                    // same stage / both unplaced → time in status
    });
  const tisDefectNotes = TIME_IN_STATUS_DEFECTS
    .map(defect => ({ defect, n: tisRows.filter(r => r.defect === defect).length }))
    .filter(x => x.n > 0)
    .map(x => `${plural(x.n, 'status time')} not shown: ${timeInStatusDefectWhy(x.defect, x.n === 1 ? 'that status' : 'each of those statuses')}. ${timeInStatusDefectNextAction(x.defect)}`);

  // If the item is currently in an active-category status, the live time isn't
  // included in any TiS row (Jira only records completed visits). Show it as a
  // synthetic row pinned at the top.
  let liveTimeRow = null;
  // Route through the ONE category resolver instead of literal-matching the English label
  // "in progress": Jira's status-category KEY is locale-agnostic ('indeterminate' = In
  // Progress) and the displayed name is localizable/renameable, so a snapshot serialized
  // with the raw "Indeterminate" category (or a translated name) was silently missing its
  // live "(currently)" tick. effectiveStatusCategory maps the raw category for snapshot rows,
  // so 'active' covers In Progress AND Indeterminate (it never returns 'wait' on a snapshot).
  const effCat = effectiveStatusCategory(row);
  const inActiveCat = effCat === 'active';
  const statusCatLabel = statusCategoryLabel(row);
  // Snapshot/[CHART] rows only record COMPLETED visits, so the live tick in the
  // current status is missing and we synthesise it here. Transition rows (row.flow)
  // already fold the open interval up to `now` into their tisRows time in status, so adding a
  // synthetic live row on top would double-count — suppress it for flow-backed rows.
  // A delivered item's clock is terminal; the live row belongs only to
  // the aging (in-flight) context. 'leadtime'/'cycletime'/'abandoned' are all terminal
  // contexts (the item already delivered or was cancelled) — a ticking "(currently)"
  // row would contradict every one of them, not just 'abandoned'.
  if (inActiveCat && row.statusCategoryChanged && !row.flow && ctxKind === 'aging') {
    const liveDays = (Date.now() - row.statusCategoryChanged.getTime()) / MS_PER_DAY;
    if (liveDays > 0) {
      liveTimeRow = {
        // Value is category-entry time, so the label must be the
        // category, not the status (per-status entry isn't available on !row.flow rows).
        name: `${statusCatLabel} (currently)`,
        cat: 'active',
        days: liveDays,
        live: true,
      };
    }
  }

  const notDeliveredCause = githubCancellationReason(row);
  const fmtDate = fmtFullDate;
  const fmtDays = (/** @type {number|null} */ d) => d == null ? '—' : (d < 1 ? `${fmtDuration(d, 'hours')}h` : `${d.toFixed(1)}d`);
  const fmtPct = (/** @type {number|null} */ v) => (v != null ? fmtDuration(v, durationUnit) + durationUnit[0] : '—');

  setHtml(panel, html`
    ${detailPanelHeader({ eyebrow: eyebrowText, key: row.key || '—', summary: row.summary || '(no summary)' })}
    <div class="detail-panel-body">
      ${repository && ctxKind !== 'leadtime' ? html`<div class="detail-section"><h4>${ctxKind === 'cycletime' ? 'Cycle Time' : 'Work Item Age'}</h4><p class="card-empty">Unavailable. ${GITHUB_REPOSITORY_NO_STAGES}</p></div>` : ctxKind === 'abandoned' ? '' : html`<div class="detail-section" style="margin-top:0;">
        <h4>${sectionHeading}</h4>
        <div class="detail-age-headline">
          <div>
            <span class="detail-age-value">${headlineDays != null ? fmtDuration(headlineDays, durationUnit) : '—'}<span style="font-size:var(--fs-md); color:var(--text-dim); margin-left:var(--space-1);">${durationUnit}</span></span>
            ${!hasCohortBand ? html`<span class="detail-age-band neutral">no cohort to compare</span>`
              : html`<span class="detail-age-band ${bandClass}">${bandLabel}</span>`}
          </div>
          <div class="detail-age-context">
            ${agePercentiles ? `${distLabel}: 50th ${fmtPct(agePercentiles.p50)} · 85th ${fmtPct(agePercentiles.p85)} · 95th ${fmtPct(agePercentiles.p95)}` : ''}
            ${includesLive ? html`<br><em>Age runs from when work started; the clock is still ticking.</em>` : ''}
            ${ctxKind === 'leadtime' && completionPrecedesCreated(row) ? html`<br><em>Lead Time not computable: the completion date is earlier than the Created date. Check those dates in the source, then reload the data.</em>` : ''}
            ${ctxKind === 'aging' && !recorded ? html`<br><em>${ageDefect
              ? `Commitment age not computable: ${timeInStatusDefectWhy(ageDefect, 'a To Do status')}. ${timeInStatusDefectNextAction(ageDefect)}`
              : 'Commitment age not computable: time-in-status data is missing or inconsistent, or no status is categorised as To Do.'}</em>` : ''}
          </div>
        </div>
      </div>`}

      <div class="detail-section"${ctxKind === 'abandoned' ? html` style="margin-top:0;"` : html``}>
        <h4>At a glance</h4>
        <div class="detail-stat-row">
          <span class="detail-stat-label">Type</span>
          <span class="detail-stat-value">${row.type || '—'}</span>
        </div>
        <div class="detail-stat-row">
          <span class="detail-stat-label">Status</span>
          <span class="detail-stat-value">${repository ? 'Unavailable' : html`${row.status || '—'} <span class="muted">· ${statusCatLabel}</span>`}</span>
        </div>
        ${notDeliveredCause ? html`<div class="detail-stat-row">
          <span class="detail-stat-label">Not delivered</span>
          <span class="detail-stat-value">${notDeliveredCause}</span>
        </div>` : ''}
        <div class="detail-stat-row">
          <span class="detail-stat-label">Priority</span>
          <span class="detail-stat-value">${row.priority || '—'}</span>
        </div>
        <div class="detail-stat-row">
          <span class="detail-stat-label">Assignee</span>
          <span class="detail-stat-value">${row.assignee || '(unassigned)'}</span>
        </div>
        <div class="detail-stat-row">
          <span class="detail-stat-label">Reporter</span>
          <span class="detail-stat-value">${row.reporter || '—'}</span>
        </div>
        <div class="detail-stat-row">
          <span class="detail-stat-label">Created</span>
          <span class="detail-stat-value">${fmtDate(row.created)} <span class="muted">· ${row.created ? (repository ? 'Calendar age since filed: ' : '') + Math.floor((Date.now() - row.created.getTime()) / MS_PER_DAY) + (repository ? ' days' : ' days ago') : ''}</span></span>
        </div>
        ${repository && getCompletionDate(row) ? html`<div class="detail-stat-row"><span class="detail-stat-label">Closed</span><span class="detail-stat-value">${fmtDate(getCompletionDate(row))}</span></div>` : ''}
        ${ctxKind === 'abandoned' && !repository ? html`
          <div class="detail-stat-row">
            <span class="detail-stat-label">Abandoned</span>
            <span class="detail-stat-value">${fmtDate(getCompletionDateOrUpdated(row))}</span>
          </div>
        ` : ''}
        <div class="detail-stat-row">
          <span class="detail-stat-label">Updated</span>
          <span class="detail-stat-value">${fmtDate(row.updated)}</span>
        </div>
        ${row.flagged ? html`
          <div class="detail-stat-row">
            <span class="detail-stat-label">${isGithubRow(row) ? 'Blocked mark' : 'Flagged'}</span>
            <span class="detail-stat-value">${isGithubRow(row) ? 'blocked label' : 'Impediment'}</span>
          </div>
        ` : ''}
      </div>

      ${repository ? html`<div class="detail-section"><h4>Stage measurements</h4>${['Cycle Time', 'Work Item Age', 'Active Time', 'Wait Time'].map(label => html`<div class="detail-stat-row"><span class="detail-stat-label">${label}</span><span class="detail-stat-value">Unavailable</span></div>`)}<p class="card-empty">${GITHUB_REPOSITORY_NO_STAGES}</p></div><div class="detail-section"><h4>Time in status</h4><p class="card-empty">Unavailable. ${GITHUB_REPOSITORY_NO_STAGES}</p></div>` : (tisRows.length > 0 || liveTimeRow) ? html`
        <div class="detail-section">
          <h4>Time in status</h4>
          ${liveTimeRow ? html`
            <div class="detail-tis-row">
              <div class="detail-tis-name">
                <span class="detail-tis-dot ${liveTimeRow.cat}"></span>
                <div>
                  <div>${liveTimeRow.name}</div>
                  <div class="detail-tis-cat">${liveTimeRow.cat}</div>
                </div>
              </div>
              <div class="detail-tis-value">${fmtDays(liveTimeRow.days)}<span class="live">live</span></div>
            </div>
          ` : ''}
          ${tisRows.map(r => html`
            <div class="detail-tis-row">
              <div class="detail-tis-name">
                <span class="detail-tis-dot ${r.cat === 'abandoned' ? 'abandon' : r.cat}"></span>
                <div>
                  <div>${r.name}</div>
                  <div class="detail-tis-cat">${r.cat}</div>
                </div>
              </div>
              <div class="detail-tis-value">${fmtDays(r.days)}</div>
            </div>
          `)}
          ${tisDefectNotes.map(note => html`<div class="detail-age-context"><em>${note}</em></div>`)}
        </div>
      ` : ''}

      ${(row.labels && row.labels.length) || (row.components && row.components.length) || (row.sprints && row.sprints.length) ? html`
        <div class="detail-section">
          <h4>Tags</h4>
          ${row.labels && row.labels.length ? html`
            <div class="detail-stat-row">
              <span class="detail-stat-label">Labels</span>
              <span class="detail-stat-value">${row.labels.join(', ')}</span>
            </div>
          ` : ''}
          ${row.components && row.components.length ? html`
            <div class="detail-stat-row">
              <span class="detail-stat-label">Components</span>
              <span class="detail-stat-value">${row.components.join(', ')}</span>
            </div>
          ` : ''}
          ${row.sprints && row.sprints.length ? html`
            <div class="detail-stat-row">
              <span class="detail-stat-label">Sprints</span>
              <span class="detail-stat-value">${row.sprints.join(', ')}</span>
            </div>
          ` : ''}
        </div>
      ` : ''}

      ${ctxKind === 'aging' ? html`
      <div class="detail-actions">
        <button class="btn btn-primary" id="copyTalkingPoints" type="button">Copy talking points</button>
        <span class="copy-feedback" id="copyFeedback">Copied to clipboard</span>
      </div>
      <details class="talking-preview">
        <summary>${icon('chevron-right', 'sm')}Preview what gets copied</summary>
        <pre id="talkingPointsPreview"></pre>
      </details>
      ` : ''}

      ${isDelivered ? html`
      <div class="detail-actions">
        <button class="btn btn-primary" id="copyItemDetails" type="button">Copy details</button>
        <span class="copy-feedback" id="copyItemFeedback">Copied to clipboard</span>
      </div>
      <details class="talking-preview">
        <summary>${icon('chevron-right', 'sm')}Preview what gets copied</summary>
        <pre id="itemDetailsPreview"></pre>
      </details>
      ` : ''}
    </div>
  `);

  finishDetailPanel(panel, backdrop, 'Item details');

  const cp = document.getElementById('copyTalkingPoints');
  if (cp) cp.addEventListener('click', () => copyTalkingPoints(agePercentiles));
  // Populate the disclosure preview with the same text the clipboard will
  // receive. Setting textContent (not innerHTML) keeps it safe for arbitrary
  // ticket summaries.
  const preview = document.getElementById('talkingPointsPreview');
  if (preview) preview.textContent = buildTalkingPointsText(agePercentiles);

  // Delivered-item "Copy details" wiring. itemDetailText was built once at
  // render time so the clipboard and the preview share a single source of
  // truth (same pattern as the aging path above).
  const cd = document.getElementById('copyItemDetails');
  if (cd) cd.addEventListener('click', () => copyTextToClipboard(/** @type {string} */ (itemDetailText), document.getElementById('copyItemFeedback')));
  const itemPreview = document.getElementById('itemDetailsPreview');
  if (itemPreview) itemPreview.textContent = itemDetailText || '';
}

// Opens the side panel with the list of currently flagged or blocked
// items. Click-through from the "Currently blocked" KPI tile. Reuses the
// same panel chrome as openItemDetail so the affordance is consistent, but
// shows a stack of compact item rows instead of one item's full record —
// the "what's stuck right now" view, sorted oldest first.
// Helpers for the Quality cluster's open-bug surfaces. getOpenBugs() is the ONE
// open-bug set (date-independent, Issue-Type carve-out), shared by the "Open bugs
// now" tile count, the by-status snapshot chart, and the drill-in panel below — so
// all three always agree. openBugStatusName mirrors the chart's status bucketing
// exactly, so a bar's drill-in lists precisely the bugs that bar counts.
// Open = not delivered and not cancelled. isCancelled is the one cancelled predicate, the
// same set as the abandoned/discarded union once a row is classifiable, and it holds even
// before the split is.
// GITHUB: a CLOSED issue is never an open bug, the same rule isWIP applies to the same
// rows — a close reason Flowgauge recognises as neither delivery nor cancellation still leaves
// the issue closed, so it belongs in no cohort rather than in this one with an aging clock.
/** @returns {NormalizedIssue[]} */
function getOpenBugs() {
  return getFilteredRowsIgnoringDate('type')
    .filter(isBug)
    .filter(isOpenBug);
}

/** @param {NormalizedIssue} row @returns {boolean} */
function isOpenBug(row) {
  return !(isGithubRow(row) && row.github.state !== 'OPEN') && !isCompleted(row) && !isCancelled(row);
}
/** @param {NormalizedIssue} b */
function openBugStatusName(b) { return (b.status || '').trim() || '(no status)'; }

function getClosedBugs(flow = selectedBugFlow()) {
  return flow.closed;
}

/** @param {NormalizedIssue} row */
function openQualityItem(row) {
  if (isCompleted(row)) openItemDetail(row, null, { context: 'leadtime', leadTimeDays: row.leadTime });
  else openItemDetail(row, null, { context: isCancelled(row) ? 'abandoned' : 'aging' });
}

/** @param {string} title @param {readonly NormalizedIssue[]} rows */
function qualityItemGroup(title, rows) {
  return html`<div class="detail-section"><h4>${title} · ${rows.length}</h4>
    ${rows.length ? listPanelItems(rows, row => ({
      dataKey: row.key, summary: row.summary, badge: row.type || 'Type missing',
      meta: [row.status || 'Status unavailable', row.created ? `Created ${formatScopeDate(row.created)}` : 'Created date missing'],
    })) : html`<div class="detail-empty">No items in this group.</div>`}
  </div>`;
}

/** @param {QualityRateCard} card */
function qualityRateExplanation(card) {
  const { rate } = card;
  const sensitivity = rate && 'partial' in rate
    ? `The lower bound counts ${rate.numerator} confirmed. If all ${rate.unavailableCount} missing items qualify, the upper bound is ${rate.upperPercent.toFixed(1)}%.`
    : '';
  return html`<div class="detail-section">
    <h4>${card.label} · ${qualityRateValue(card)}</h4>
    <p>${card.coverage}.</p>
    ${sensitivity ? html`<p>${sensitivity}</p>` : ''}
    <p>${card.note}</p>
  </div>`;
}

/** @param {string} action */
function openQualityCoveragePanel(action) {
  const chrome = beginDetailPanel();
  if (!chrome) return;
  const { panel, backdrop } = chrome;
  const { rates, context, scope, evidence, intake, flow } = qualitySignalsHtml();
  const card = rates.find(entry => entry.id === action);
  const key = card?.label || 'Data coverage';
  const selected = card ? [card] : rates;
  const groups = selected.flatMap(entry => [
    { title: entry.id === 'bug-rate' ? 'Known bugs created' : 'Confirmed returns', rows: entry.known },
    { title: entry.id === 'bug-rate' ? 'Missing issue type' : 'Incomplete history', rows: entry.missing },
  ]);
  if (card?.id !== 'returned') groups.push({ title: 'Undated possible bugs', rows: intake.undated });
  groups.push({ title: 'Delivery candidates with missing dates', rows: context.undatedDeliveries },
    { title: 'Delivered items', rows: context.completed });
  const summary = `${scope} · ${context.completed.length} delivered${context.reason ? ' with usable dates' : ''}`;
  setHtml(panel, html`${detailPanelHeader({ eyebrow: 'Quality', key, summary })}
    <div class="detail-panel-body quality-coverage">
      ${selected.map(qualityRateExplanation)}
      ${!card ? html`<p>${qualityFlowScope(flow)}</p>` : ''}
      ${!card && !document.getElementById('engineeringEvidence') ? evidence : ''}
      ${groups.filter(group => group.rows.length).map(group => qualityItemGroup(group.title, group.rows))}
    </div>`);
  finishDetailPanel(panel, backdrop, key);
  wireBlockedItemClicks(panel, groups.flatMap(group => group.rows), openQualityItem);
}

/** @param {QualityWeek} week @param {QualityFigures['flow']} flow */
function openBugWeekPanel(week, flow) {
  const chrome = beginDetailPanel();
  if (!chrome) return;
  const { panel, backdrop } = chrome;
  const key = qualityWeekDates(week);
  const summary = week.openingStock == null ? bugBacklogGap(flow)
    : `Opening stock ${week.openingStock} · Closing stock ${week.closingStock}`;
  setHtml(panel, html`${detailPanelHeader({ eyebrow: 'Weekly bug flow', key, summary })}
    <div class="detail-panel-body">
      ${qualityItemGroup('Opened', week.opened)}
      ${qualityItemGroup('Closed', week.closed)}
      ${week.otherExits.length ? qualityItemGroup('Other exits', week.otherExits) : ''}
    </div>`);
  finishDetailPanel(panel, backdrop, key);
  wireBlockedItemClicks(panel, [...week.opened, ...week.closed, ...week.otherExits], openQualityItem);
}

/** @param {QualityFigures['flow']} flow */
function openBugWeeksPanel(flow) {
  const chrome = beginDetailPanel();
  if (!chrome) return;
  const { panel, backdrop } = chrome;
  setHtml(panel, renderListPanel({
    eyebrow: 'Quality', key: 'Weekly bug flow', emptyMessage: '',
    summary: ['Choose a week to inspect its items.', bugBacklogGap(flow)].filter(Boolean).join(' '),
    items: flow.weeks, noDataKeyAttr: true,
    rowSpec: week => ({
      dataKey: qualityWeekDates(week), badge: week.partial ? 'Partial week' : '',
      summary: `${week.opened.length} opened · ${week.closed.length} closed · ${plural(week.otherExits.length, 'other exit')}`,
      meta: [week.closingStock == null ? 'Backlog unavailable' : `${week.closingStock} open at end`],
    }),
  }));
  finishDetailPanel(panel, backdrop, 'Weekly bug flow');
  wireBlockedItemClicks(panel, flow.weeks, week => openBugWeekPanel(week, flow));
}

function openBugFlowPanel() {
  const chrome = beginDetailPanel();
  if (!chrome) return;
  const { panel, backdrop } = chrome;
  const { flow, scope } = qualitySignalsHtml();
  const net = flow.opened.length - flow.closed.length;
  const key = 'Bugs opened vs closed';
  setHtml(panel, html`${detailPanelHeader({ eyebrow: 'Quality', key, summary: scope })}
    <div class="detail-panel-body">
      <div class="detail-section"><h4>Full window</h4>
        <p>Opened ${flow.opened.length} · Closed ${flow.closed.length} · Net ${net > 0 ? '+' : ''}${net}</p>
        <p>${plural(flow.otherExits.length, 'other exit')} reduce the backlog separately from deliveries.</p>
        ${flow.openingStock == null ? '' : html`<p>Start ${flow.openingStock} · Peak ${flow.peak} · End ${flow.closingStock}</p>`}
        <p>${qualityFlowScope(flow)}</p>
        <p>When more bugs open than close, the backlog can grow. Check other exits and inspect the busiest weeks before taking on new work.</p>
      </div>
    </div>`);
  finishDetailPanel(panel, backdrop, key);
}

// Slide-in list of open bugs, optionally narrowed to one status, each row drilling
// into the single-item detail view. Deliberately parallels openBlockedItemsPanel
// (the flagged-WIP list) for the bug cluster; an open bug is in-flight work, so the
// 'aging' detail context applies. Opened from the "Open bugs now" tile (all open
// bugs) and from a click on a by-status bar (that status only).
// Compact age formatter shared by the list panels: floored minutes under an hour, hours under
// a day, floored days above. A positive duration never reads zero ("<1m"); exactly zero reads "0h".
// (openItemDetail's own fmtDays uses 1-decimal precision — a deliberately different format.)
/** @param {number|null|undefined} d */
function fmtAgeDaysCompact(d) {
  if (d == null) return '—';
  if (d > 0 && d * 24 < 1) {
    const minutes = Math.floor(d * 1440);
    return minutes === 0 ? '<1m' : `${minutes}m`;
  }
  return d < 1 ? `${(d * 24).toFixed(0)}h` : `${Math.floor(d)}d`;
}

/** @param {{status?: string|null}} [opts] */
function openBugListPanel(opts = {}) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;

  const statusFilter = opts.status || null;
  const now = new Date();
  const items = getOpenBugs()
    .filter(b => statusFilter == null || openBugStatusName(b) === statusFilter)
    .map(b => ({ row: b, ageDays: b.created ? (now.getTime() - b.created.getTime()) / MS_PER_DAY : null }))
    .sort((a, b) => (b.ageDays || 0) - (a.ageDays || 0));

  const fmtDays = fmtAgeDaysCompact;
  const eyebrow = statusFilter ? `Open bugs · ${statusFilter}` : 'Open bugs now';
  const flow = selectedBugFlow();
  const rowNote = bugRowNote(flow, items.map(item => item.row), !statusFilter);
  const emptyNote = statusFilter ? '' : noOpenBugsNote(flow);

  setHtml(panel, renderListPanel({
    eyebrow,
    key: `${plural(items.length, 'bug')}${statusFilter ? ' · current status' : ''}`,
    summary: [state.githubRepository ? 'Calendar age since filed · click any bug for the full detail view' : 'Oldest first · click any bug for the full detail view',
      rowNote ? `${rowNote}. Load unique item identities and reload.` : ''].filter(Boolean).join(' · '),
    emptyMessage: emptyNote || 'No open bugs in the current filter.',
    items,
    note: state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : '',
    rowSpec: it => ({
      dataKey: it.row.key || '',
      badge: it.ageDays != null ? `${state.githubRepository ? 'Calendar age since filed: ' : ''}${fmtDays(it.ageDays)}${state.githubRepository ? '' : ' old'}` : '',
      summary: it.row.summary,
      meta: [
        state.githubRepository ? 'Status unavailable' : it.row.status || '—',
        it.row.assignee ? it.row.assignee : 'unassigned',
        ...(it.row.priority ? [it.row.priority] : []),
      ],
    }),
  }));

  if (!statusFilter) {
    const body = /** @type {HTMLElement} */ (panel.querySelector('.detail-panel-body'));
    const categories = document.createElement('p');
    categories.textContent = qualityOpenCategories(items.map(item => item.row), emptyNote).note;
    body.prepend(categories, /** @type {HTMLElement} */ (document.getElementById('bugCardSnapshot')));
  }
  finishDetailPanel(panel, backdrop, statusFilter ? `Open bugs in ${statusFilter}` : 'Open bugs');
  if (!statusFilter) renderBugStatusChart();
  wireBlockedItemClicks(panel, items, it => openItemDetail(it.row, null, { context: 'aging' }));
}

// Slide-in list of CLOSED bugs (delivered) within the current date window — the windowed
// counterpart to openBugListPanel. Each row drills into the item-detail view in the
// DELIVERED 'leadtime' context (a closed bug is finished work, not in-flight), passing the
// row's precomputed lead time as the headline. Opened from the "Bugs closed" tile; uses
// getClosedBugs() so the list matches the tile's count.
function openClosedBugListPanel() {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;

  const fmtDays = fmtAgeDaysCompact;
  // LOCAL date parts (fmtLocalDate), not toISOString() — a UTC slice reads one day early
  // east of UTC and disagreed with the throughput panel, which buckets by local day.
  const fmtDate = fmtLocalDate;
  // Most-recently-closed first — the natural "what did we just fix" reading order.
  const flow = selectedBugFlow();
  const items = getClosedBugs(flow)
    .map(b => ({ row: b, end: +/** @type {Date} */ (getCompletionDate(b)), leadTime: b.leadTime }))
    .sort((a, b) => b.end - a.end);

  setHtml(panel, renderListPanel({
    eyebrow: 'Bugs closed',
    key: `${plural(items.length, 'bug')} · in the date window`,
    summary: 'Most recently closed first · click any bug for the full detail view',
    emptyMessage: 'No bugs closed in the current date window.',
    items,
    note: state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : '',
    rowSpec: it => ({
      dataKey: it.row.key || '',
      badge: it.leadTime != null ? `${fmtDays(it.leadTime)} lead` : '',
      summary: it.row.summary,
      meta: [
        `closed ${fmtDate(it.end)}`,
        ...(it.row.resolution ? [it.row.resolution] : []),
        ...(it.row.assignee ? [it.row.assignee] : []),
      ],
    }),
  }));

  const body = /** @type {HTMLElement} */ (panel.querySelector('.detail-panel-body'));
  const keyGap = bugKeyGap(flow);
  insertHtml(body, 'afterbegin', html`<div class="detail-section">
    <h4>Weekly closures</h4>
    <p>${qualityClosedPace(flow)} · Peak ${flow.peakClosed} in one week</p>
    ${keyGap ? html`<p>${keyGap}</p>` : ''}
    ${flow.dropped ? html`<p>${flow.dropped} earlier weeks omitted. Totals include them.</p>` : ''}
    <details><summary>Weekly totals</summary>
      ${flow.weeks.map(week => html`<p>${qualityWeekDates(week)} · ${week.closed.length} closed</p>`)}
    </details>
  </div>`);
  finishDetailPanel(panel, backdrop, 'Bugs closed in the date window');
  // Delivered context: the bug's lead time + "Delivered item" framing, not the WIP/aging
  // view (a closed bug isn't aging). it.leadTime is the precomputed headline.
  wireBlockedItemClicks(panel, items, it => openItemDetail(it.row, null, { context: 'leadtime', leadTimeDays: it.leadTime }));
}

// Slide-in list behind a clicked Throughput or Abandoned bar —
// the items completed/abandoned in that period, each drilling into the item-detail
// view. One panel for both charts because the shape is identical (period bucket →
// item list); only the cohort, the lead-time badge (throughput only; abandoned work
// is counted, never timed, so its rows carry the cancellation date and no duration),
// and the drill context differ.
// Recomputes the cohort from the SAME sources the chart renderers bucket from
// (getCompleted(getChartRows('throughput')) / state.filtered + isAbandoned dated by
// getCompletionDateOrUpdated), so the list always matches the bar's count
// — the openBugListPanel pattern.
/** @param {string} kind @param {number} bucketKey @returns {void} */
function openPeriodListPanel(kind, bucketKey) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;

  const period = state.throughputPeriod;
  const inBucket = (/** @type {Date|null|undefined} */ d) => d && bucketDate(d, period).getTime() === bucketKey;
  /** @type {{row: NormalizedIssue, date: Date|null|undefined, days?: number|null}[]} */
  let items;
  if (kind === 'throughput') {
    // Same cohort + date rule as throughputBucketsForRows: completed rows from the
    // chart's row set (per-chart window honoured), bucketed on getCompletionDate.
    const completed = getCompleted(getChartRows('throughput'));
    const split = throughputTypeSplit(completed);
    items = (split ? split.shown.flatMap(g => g.rows) : completed)
      .map(r => ({ row: r, date: getCompletionDate(r), days: r.leadTime }))
      .filter(x => inBucket(x.date));
  } else {
    // Same cohort + date resolver as renderAbandonedChart, so the list matches the bar.
    items = state.filtered
      .filter(r => isAbandoned(r))
      .map(r => ({ row: r, date: getCompletionDateOrUpdated(r) }))
      .filter(x => inBucket(x.date));
  }
  items.sort((a, b) => (+/** @type {Date} */ (b.date)) - (+/** @type {Date} */ (a.date)));

  const fmtDays = fmtAgeDaysCompact;
  const fmtDate = fmtLocalDate; // LOCAL date parts, not toISOString() — see helper
  const periodLabel = periodBucketLabel(bucketKey);
  const isTput = kind === 'throughput';
  const noun = isTput ? 'completed' : 'abandoned';

  setHtml(panel, renderListPanel({
    eyebrow: `${isTput ? 'Throughput' : 'Abandoned'} · ${periodLabel}`,
    key: `${plural(items.length, 'item')} ${noun}`,
    summary: 'Most recent first · click any item for the full detail view',
    emptyMessage: `No items ${noun} in this period.`,
    items,
    note: state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : '',
    rowSpec: it => ({
      dataKey: it.row.key || '',
      badge: isTput && it.days != null ? `${fmtDays(it.days)} lead` : '',
      summary: it.row.summary,
      meta: [
        `${noun} ${fmtDate(/** @type {Date} */ (it.date))}`,
        it.row.type || '—',
        it.row.assignee ? it.row.assignee : 'unassigned',
      ],
    }),
  }));

  finishDetailPanel(panel, backdrop, `Items ${noun} in the ${periodLabel} period`);
  // Completed items get the DELIVERED view with the same precomputed lead time the list
  // shows; abandoned items (a date, no duration) get the honest 'abandoned' context — neither
  // "Delivered" (a lie) nor 'aging' (a cancelled item's clock isn't ticking).
  wireBlockedItemClicks(panel, items, it => {
    if (isTput) openItemDetail(it.row, null, { context: 'leadtime', leadTimeDays: it.days });
    else openItemDetail(it.row, null, { context: 'abandoned' });
  });
}

// A Throughput or Abandoned bar's period as the period panels word it: the day, or the
// week it starts, from LOCAL date parts.
/** @param {number} bucketKey */
function periodBucketLabel(bucketKey) {
  return `${state.throughputPeriod === 'day' ? '' : 'week of '}${fmtLocalDate(bucketKey)}`;
}

// Every bar a Throughput or Abandoned chart draws, zero bars included, in chart order: the
// keyboard and touch route to the period list a bar click opens. `periods` is the chart's own
// [{ key: bucket start ms, count }], so each row's count is its bar's.
/** @param {string} kind @param {{key: number, count: number}[]} periods @returns {void} */
function openChartPeriodsPanel(kind, periods) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;
  const isTput = kind === 'throughput';
  const chart = isTput ? 'Throughput' : 'Abandoned over time';
  const noun = plural(periods.length, 'period');

  setHtml(panel, renderListPanel({
    eyebrow: chart,
    key: noun,
    summary: 'Period by period as on the chart. Choose a period for its items.',
    emptyMessage: '',
    items: periods,
    noDataKeyAttr: true,
    rowSpec: p => ({
      dataKey: periodBucketLabel(p.key),
      badge: plural(p.count, 'item'),
      summary: isTput ? 'Delivered in this period' : 'Abandoned in this period',
    }),
  }));

  finishDetailPanel(panel, backdrop, `${noun} in ${chart}`);
  wireBlockedItemClicks(panel, periods, p => openPeriodListPanel(kind, p.key));
}

// Every bar of the open bug backlog by status, in chart order: the keyboard and touch route to
// the open-bug list a bar click opens. `statuses` is the chart's own [{ name, count }].
/** @param {{name: string, count: number}[]} statuses */
function openBugStatusesPanel(statuses) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;
  const chart = 'Open bug backlog by status';
  const rowNote = bugRowNote(selectedBugFlow(), getOpenBugs(), true);

  setHtml(panel, renderListPanel({
    eyebrow: chart,
    key: plural(statuses.reduce((sum, s) => sum + s.count, 0), 'open bug'),
    summary: ['Status by status as on the chart. Choose a status for its bugs.',
      rowNote ? `${rowNote}. Load unique item identities and reload.` : ''].filter(Boolean).join(' '),
    emptyMessage: '',
    items: statuses,
    noDataKeyAttr: true,
    rowSpec: s => ({
      dataKey: s.name,
      badge: plural(s.count, 'open bug'),
      summary: 'Open bugs in this status',
    }),
  }));

  finishDetailPanel(panel, backdrop, `Statuses in ${chart}`);
  wireBlockedItemClicks(panel, statuses, s => openBugListPanel({ status: s.name }));
}

// The item rows the Lead and Cycle scatter lists share. Each row drills into the normal
// single-item detail with its OWN exact value (never a cluster's mean) and the SAME pooled
// visible-selection percentiles the direct scatter click passes (the
// scatter-detail-percentiles contract) — unlike the period panels, which pass null.
// `header(metric)` returns the panel's { eyebrow, key, summary, label }.
/**
 * @typedef {ScatterPoint & {row: NormalizedIssue}} ScatterItem
 * @param {{items: ScatterItem[], context: string, percentiles: ScatterPercentiles,
 *   header: (metric: string) => {eyebrow: string, key: string, summary: string, label: string}}} list
 */
function openScatterItemList({ items, context, percentiles, header }) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;

  const isCycle = context === 'cycletime';
  const metric = isCycle ? 'Cycle Time' : 'Lead Time';
  const noun = isCycle ? 'cycle' : 'lead';
  const unit = durationDisplayUnit((isCycle ? getCycleTimeSeries() : getLeadTimeSeries()).series);
  const fmtDate = fmtLocalDate; // LOCAL date parts, not toISOString() — see helper
  const { eyebrow, key, summary, label } = header(metric);

  setHtml(panel, renderListPanel({
    eyebrow,
    key,
    summary,
    emptyMessage: '',
    items,
    noDataKeyAttr: true,
    rowSpec: it => ({
      dataKey: it.row.key || '',
      badge: `${fmtDuration(it.y, unit)}${unit[0]} ${noun}`,
      summary: it.row.summary,
      meta: [
        `completed ${fmtDate(it.x)}`,
        it.row.type || '—',
        it.row.assignee ? it.row.assignee : 'unassigned',
      ],
    }),
  }));

  finishDetailPanel(panel, backdrop, label);
  wireBlockedItemClicks(panel, items, it => openItemDetail(it.row, percentiles, isCycle
    ? { context: 'cycletime', cycleTimeDays: it.y }
    : { context: 'leadtime', leadTimeDays: it.y }));
}

// Scoped list for a multi-item scatter cluster dot: the items
// stacked at one (day, duration) position on the Lead or Cycle scatter.
/** @param {{items: ScatterPoint[]|undefined, context: string, percentiles: ScatterPercentiles, groupLabel: string}} cluster */
function openScatterClusterPanel({ items, context, percentiles, groupLabel }) {
  if (!items || items.length === 0) return;
  const dayLabel = fmtLocalDate(items[0].x);
  openScatterItemList({
    items: /** @type {ScatterItem[]} */ (items), context, percentiles,
    header: metric => ({
      eyebrow: `${metric} · co-located items${groupLabel ? ` · ${groupLabel}` : ''}`,
      key: `${items.length} items · ${dayLabel}`,
      summary: 'Stacked at the same point · click any item for the full detail view',
      label: `${items.length} co-located ${metric} items on ${dayLabel}`,
    }),
  });
}

// Every item a Lead or Cycle scatter plots, clusters flattened, oldest completion first: the
// keyboard and touch route to the item detail a dot click opens.
/** @param {{items: ScatterPoint[], context: string, percentiles: ScatterPercentiles}} list */
function openScatterItemsPanel({ items, context, percentiles }) {
  const sorted = /** @type {ScatterItem[]} */ ([...items]).sort((a, b) => +a.x - +b.x);
  const noun = plural(sorted.length, 'item');
  openScatterItemList({
    items: sorted, context, percentiles,
    header: metric => ({
      eyebrow: metric,
      key: `${noun} delivered`,
      summary: 'Oldest completion first, as on the chart. Choose an item for its full detail.',
      label: `${noun} in ${metric}`,
    }),
  });
}

// Every item the Aging chart plots, listed stage by stage as on the chart: the keyboard and
// touch route to the item detail that a canvas dot click opens. Each row names its full stage,
// which a narrow tick may have cut.
/** @param {AgingPoint[]} points @param {AgingReferenceBands} bands @returns {void} */
function openAgingItemsPanel(points, bands) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;
  const heading = `${points.length} started and unfinished ${points.length === 1 ? 'item' : 'items'}`;
  const parked = agingParkedSentence(points.filter(p => isParkedAgingItem(p.row)).length);

  setHtml(panel, renderListPanel({
    eyebrow: 'Aging items',
    key: heading,
    summary: `${parked ? `${parked} ` : ''}Stage by stage as on the chart. Choose an item for its full detail.`,
    emptyMessage: '',
    items: points,
    note: calendarAgeDefectNotes(points.filter(p => p.estimated).map(p => p.row)).join(' '),
    rowSpec: p => {
      const shown = p._clipped ? 'days' : bands.unit;
      return {
        dataKey: p.key,
        badge: `${fmtDuration(p._rawY, shown)}${shown[0]}`,
        summary: p.row.summary,
        meta: [p.colName, p.estimated ? 'calendar age since created' : 'since work started', p.row.assignee || 'unassigned'],
      };
    },
  }));

  finishDetailPanel(panel, backdrop, heading);
  wireBlockedItemClicks(panel, points, p => openItemDetail(p.row, bands));
}

/** @param {{filter?: (row: NormalizedIssue) => boolean, eyebrow?: string, subtitle?: string, emptyMessage?: string}} [opts] */
function openBlockedItemsPanel(opts = {}) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;

  const now = new Date();
  // Build the base set of currently-flagged WIP, then apply the optional
  // subset filter from opts.filter so callers can drill into specific
  // clusters (age bucket / status / label) without rebuilding the panel.
  const filterFn = typeof opts.filter === 'function' ? opts.filter : () => true;
  const items = flaggedWipRows(state.filtered)
    .filter(r => filterFn(r))
    .map(r => {
      const wia = state.githubRepository ? null : workItemAgeDays(r, now);                              // since commitment (canon)
      const calAgeRaw = r.created ? (now.getTime() - r.created.getTime()) / MS_PER_DAY : null; // honest fallback ONLY
      const calAge = calAgeRaw != null && calAgeRaw >= 0 ? calAgeRaw : null; // skew (future-dated created) → not-computable, never a "-Nd" badge
      const stageDays = state.githubRepository ? null : timeInCurrentStageDays(r, now);                 // time in current stage (resolver rejects skew)
      const perStatus = hasPerStatusTiming(r);
      return { row: r, wia, calAge, stageDays, perStatus, sortAge: wia != null ? wia : (calAge || 0) };
    })
    .sort((a, b) => b.sortAge - a.sortAge);

  const fmtDays = fmtAgeDaysCompact;

  setHtml(panel, renderListPanel({
    eyebrow: opts.eyebrow ? opts.eyebrow : (state.githubRepository ? 'Currently blocked · OPEN issues with a blocked label' : state.githubProject ? 'Currently blocked · OPEN issues with the blocked label' : 'Currently blocked \u00b7 flagged "Impediment"'),
    key: `${plural(items.length, 'item')}${opts.subtitle ? ` \u00b7 ${opts.subtitle}` : ''}`,
    summary: state.githubRepository ? 'Calendar age since filed · click any item for the full record' : 'Oldest by work item age \u00b7 click any item for the full record',
    emptyMessage: opts.emptyMessage ? opts.emptyMessage : ((state.githubProject || state.githubRepository) ? 'No selected OPEN issues are blocked.' : 'Nothing currently flagged \u2014 the "Impediment" lane is clear.'),
    items,
    rowSpec: it => ({
      dataKey: it.row.key || '',
      badge: (it.wia != null ? `${fmtDays(it.wia)} age` : (it.calAge != null ? `${fmtDays(it.calAge)} ${state.githubRepository ? 'calendar age since filed' : 'since created'}` : '—'))
        + (it.stageDays != null ? ` · ${fmtDays(it.stageDays)} in ${it.perStatus ? 'status' : 'stage'}` : ''),
      summary: it.row.summary,
      meta: [
        it.row.type || '—',
        state.githubRepository ? 'Status unavailable' : it.row.status || '—',
        it.row.assignee ? it.row.assignee : 'unassigned',
        ...(it.row.priority ? [it.row.priority] : []),
      ],
    }),
    note: state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : calendarAgeDefectNotes(items.filter(it => it.wia == null && it.calAge != null).map(it => it.row)).join(' '),
  }));

  finishDetailPanel(panel, backdrop, 'Currently blocked items');
  // Inner click: open the single-item view for the chosen blocked item. We don't pass
  // agePercentiles — for an alarm-driven drill-in the band classification isn't the focus;
  // what matters is the item's full record + time-in-status breakdown.
  wireBlockedItemClicks(panel, items, it => openItemDetail(it.row, null, { context: 'aging' }));
}

// The blocked-episodes card's drill-in: one cluster's episodes, or the
// episodes that waited on one blocking ticket, longest first, delivered items included.
// `source` names which ({ kind: 'cluster' | 'blocker', key }); the episodes are resolved from
// the clustering the card last rendered (state.blockerClustering), so a tag edit that
// re-renders the card can re-resolve the same panel in place. Openness and "began before
// window" come from the episode itself (clusterBlockedEpisodes), never re-derived here. A
// delivered item opens in the lead-time context, an in-flight one in the aging context, like
// the scatter drill-ins. Under each row, the episode's causes as chips (a Jira label, a
// "waited on" link, a tag added here with its remove button) and the add-a-tag control.
/** @typedef {{kind: string, key: string}} BlockedEpisodesSource */
/** @param {BlockedEpisodesSource} source @returns {BlockedEpisode[]} */
function resolveBlockedEpisodesSource(source) {
  const bc = state.blockerClustering;
  if (!bc) return [];
  const list = source.kind === 'blocker' ? bc.blockers : bc.clusters;
  const hit = (list || []).find(x => x.key === source.key);
  return hit ? hit.episodes : [];
}
/** @param {{source: BlockedEpisodesSource, windowLabel: string}} request */
function openBlockedEpisodesPanel({ source, windowLabel }) {
  const ctx = beginDetailPanel();
  if (!ctx) return;
  const { panel, backdrop } = ctx;
  const items = [...resolveBlockedEpisodesSource(source)].sort((a, b) => b.days - a.days);
  const fmtDay = (/** @type {number} */ ms) => formatScopeDate(new Date(ms));
  // A live-shaped dataset (no CSV text) whose tags have no store key is a snapshot with no
  // board identity (saved before cause tags existed, or re-saved from one that was): tags
  // still work, for this session only, and ride any snapshot saved from here.
  const sessionOnly = state.currentCsvText == null && !state.causeTagsKey;

  setHtml(panel, renderListPanel({
    eyebrow: source.kind === 'blocker' ? `Blocked episodes · waited on ${source.key}` : `Blocked episodes · ${source.key}`,
    key: `${plural(items.length, 'episode')} · ${windowLabel}`,
    summary: 'Longest first · click any item for the full record · tag each episode with its cause',
    emptyMessage: 'No blocked episodes in this cluster.',
    items,
    rowSpec: e => ({
      dataKey: e.row.key || '',
      badge: `${fmtBlockedDays(e.days)} blocked${e.open ? (isGithubRow(e.row) ? ' · capped' : ' · still blocked') : ''}`,
      summary: e.row.summary,
      meta: [
        e.row.type || '—',
        e.row.status || '—',
        `${fmtDay(e.start)} to ${e.open ? (isGithubRow(e.row) ? fmtDay(e.end) + ' (capped)' : 'still blocked') : fmtDay(e.end)}`,
        ...(e.beganBeforeWindow ? ['began before window'] : []),
      ],
      tools: causeTagTools(e),
    }),
    vocabulary: causeTagVocabulary(state.causeTags),
    note: sessionOnly ? 'This snapshot carries no board identity (it was saved before cause tags existed, or descends from one that was), so tags added now apply for this session only; save a snapshot to keep them with it.' : '',
  }));

  finishDetailPanel(panel, backdrop, 'Blocked episodes');
  wireBlockedItemClicks(panel, items, e => openItemDetail(e.row, null,
    isCompleted(e.row) ? { context: 'leadtime', leadTimeDays: e.row.leadTime } : { context: 'aging' }));
  wireCauseTagControls(panel, source, windowLabel);
}

// The structured tools spec for one episode row (rendered and escaped by renderListPanel).
/** @param {BlockedEpisode} e @returns {ListRowTools} */
function causeTagTools(e) {
  const itemKey = e.row.key || '';
  /** @type {ListRowChip[]} */
  const chips = [];
  blockedCauseLabels(e.row).forEach(l => chips.push({ kind: 'label', text: l, note: isGithubRow(e.row) ? 'GitHub label' : 'Jira label' }));
  (e.dependsOn || []).forEach(d => chips.push({ kind: 'dep', text: `waited on ${d.key}`, note: 'Jira link', title: d.summary }));
  (e.tags || []).forEach(tag => chips.push({ kind: 'tag', text: tag, note: 'tagged here', remove: { episodeId: e.id, tag, itemKey } }));
  return { chips, add: { episodeId: e.id, itemKey } };
}
// The vocabulary the add control offers: every tag in use on this dataset, no separate list.
/** @param {Record<string, string[]>} causeTags */
function causeTagVocabulary(causeTags) {
  /** @type {Set<string>} */
  const all = new Set();
  Object.values(causeTags || {}).forEach(list => (Array.isArray(list) ? list : []).forEach(tag => all.add(tag)));
  return [...all].sort((a, b) => a.localeCompare(b));
}
// One click listener (remove) and one submit listener (add) on the freshly rendered panel
// body, so an in-place re-render never double-binds. The add path refuses an empty,
// reserved or duplicate tag with an inline note and no write.
/** @param {HTMLElement} panel @param {BlockedEpisodesSource} source @param {string} windowLabel */
function wireCauseTagControls(panel, source, windowLabel) {
  const body = panel.querySelector('.detail-panel-body');
  if (!body) return;
  const setNote = (/** @type {HTMLElement} */ form, /** @type {string} */ text) => {
    let note = form.querySelector('.cause-tag-note');
    if (!note) { note = document.createElement('span'); note.className = 'cause-tag-note'; form.appendChild(note); }
    note.textContent = text;
  };
  body.addEventListener('click', ev => {
    const btn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (ev.target).closest('[data-remove-tag]'));
    if (!btn) return;
    applyCauseTagChange(/** @type {string} */ (btn.dataset.episodeId), { remove: btn.dataset.removeTag }, source, windowLabel);
  });
  body.addEventListener('submit', ev => {
    const form = /** @type {HTMLElement|null} */ (/** @type {Element} */ (ev.target).closest('.cause-tag-add'));
    if (!form) return;
    ev.preventDefault();   // a form with no action would navigate the page and drop the dataset
    const input = form.querySelector('input');
    const tag = normalizeCauseTag(input ? input.value : '');
    if (tag == null) { setNote(form, `Tags are up to ${CAUSE_TAG_MAX_LENGTH} characters; "${DEPENDENCY_KEY}" and "${NO_CAUSE_KEY}" are reserved.`); return; }
    const id = /** @type {string} */ (form.dataset.episodeId);
    const current = state.causeTags[id] || [];
    if (current.includes(tag)) { setNote(form, `"${tag}" is already on this episode.`); return; }
    applyCauseTagChange(id, { add: tag }, source, windowLabel);
  });
}
// Apply one change ({ add } or { remove }) to one episode's tags: state first (the change
// applies for this session whatever the store does), then the per-episode delta write-through,
// then refresh() because BOTH readers of the clustering must move together (refresh runs
// renderCoachBadge, so the coach count and pane, and on the Risk tab renderBlockerClustering,
// which rewrites state.blockerClustering; renderKPIs alone reaches neither), then the open
// panel is re-rendered in place from the same source and focus returns to the edited
// episode's input rather than jumping to the close button. refresh() also rebuilds the card's
// rows, detaching the row that opened the panel, so the panel's return-focus target is
// re-resolved to the rebuilt row with the same key (or the card's first row, or the card,
// when that cluster no longer exists) so closing the panel still lands a keyboard user on it.
/** @param {string} episodeId @param {{add?: string, remove?: string}} change @param {BlockedEpisodesSource} source @param {string} windowLabel */
function applyCauseTagChange(episodeId, change, source, windowLabel) {
  const current = state.causeTags[episodeId] || [];
  const next = change.add != null
    ? (current.includes(change.add) ? current : [...current, change.add])
    : current.filter(tag => tag !== change.remove);
  if (next.length) state.causeTags[episodeId] = next; else delete state.causeTags[episodeId];
  if (state.causeTagsKey) persistCauseTagChange(state.causeTagsKey, episodeId, change);
  const opener = /** @type {HTMLElement|null} */ (state._panelReturnFocus);
  const openerSel = opener && opener.dataset && opener.dataset.clusterKey != null
    ? `.blocker-cluster-row[data-cluster-kind="${CSS.escape(opener.dataset.clusterKind || '')}"][data-cluster-key="${CSS.escape(opener.dataset.clusterKey)}"]`
    : null;
  refresh();
  if (opener && !document.contains(opener)) {
    state._panelReturnFocus = (openerSel && document.querySelector(openerSel))
      || document.querySelector('#blockerClusteringCard .blocker-cluster-row')
      || document.getElementById('blockerClusteringCard');
  }
  openBlockedEpisodesPanel({ source, windowLabel });
  const input = /** @type {HTMLElement|null} */ (document.querySelector(`#detailPanel .cause-tag-add[data-episode-id="${CSS.escape(episodeId)}"] input`));
  if (input) input.focus();
}

// Focus management for the slide-in detail/blocked panel, which is a modal overlay
// (full-height aside + dimming backdrop). Shared by the chart-date popover too: move
// focus in on open, trap Tab/Shift-Tab while open, restore focus to the opener on close.
// The panel's innerHTML is rebuilt per open, so the trap re-queries focusables live.
const PANEL_FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
/** @param {Element|null} panel */
function _focusFirstInPanel(panel) {
  const f = /** @type {HTMLElement|null|undefined} */ (panel?.querySelector(PANEL_FOCUSABLE));
  if (f) f.focus();
}
/** @param {KeyboardEvent} e */
function _trapPanelFocus(e) {
  if (e.key !== 'Tab') return;
  const panel = /** @type {HTMLElement|null} */ (e.currentTarget);   // the panel this listener is bound to (any dialog)
  // contains(activeElement) works for BOTH `.open` modals and `[hidden]`-toggled popovers
  // (the chart-date popover never gets `.open`) — closed+inert panels have focus outside,
  // so this is behaviour-preserving for the `.open` modals too.
  if (!panel || !panel.contains(document.activeElement)) return;
  // Only rendered, enabled controls can take focus; one inside a [hidden] container has no client rects.
  const f = [.../** @type {NodeListOf<HTMLElement & {disabled?: boolean}>} */ (panel.querySelectorAll(PANEL_FOCUSABLE))].filter(el => !el.disabled && el.getClientRects().length > 0);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  // A panel that holds focus itself (tabindex="-1") has nothing before it inside: Shift+Tab wraps like from the first.
  const atStart = document.activeElement === first || document.activeElement === panel;
  if (e.shiftKey && atStart) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
// Call right after a panel is populated and opened, passing the panel element. Names the
// dialog for AT, wires the Tab trap once (the element persists across opens), and moves
// focus into the panel. Parameterized so the item-detail panel AND the stage-editor modal
// can share it.
/** @param {(HTMLElement & {_a11yTrapWired?: boolean})|null} panel @param {string} label */
function activatePanelA11y(panel, label) {
  if (!panel) return;
  panel.setAttribute('aria-label', label);
  if (!panel._a11yTrapWired) { panel.addEventListener('keydown', _trapPanelFocus); panel._a11yTrapWired = true; }
  _focusFirstInPanel(panel);
}

function closeItemDetail() {
  state.epicInspector = null;
  const panel = document.getElementById('detailPanel');
  const backdrop = document.getElementById('detailBackdrop');
  if (panel) {
    restoreInspectorEvidence(panel);
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
    // See finishDetailPanel — keep the closed panel's controls out of the
    // tab order (aria-hidden alone leaves them keyboard-reachable).
    panel.inert = true;
  }
  if (backdrop) backdrop.classList.remove('open');
  // Restore focus to whatever opened the panel (keyboard users would otherwise land
  // at the top of the document behind the now-closed overlay).
  const ret = /** @type {HTMLElement|null} */ (state._panelReturnFocus);
  state._panelReturnFocus = null;
  if (ret && typeof ret.focus === 'function' && document.contains(ret)) ret.focus();
}

// Copy the top N aged WIP items as markdown bullets, formatted for paste into
// a standup deck or Slack channel.

// Extracted from copyTalkingPoints so the preview disclosure can render the
// exact text the clipboard will receive — single source of truth.
/** @param {ItemDetailPercentiles|null|undefined} agePercentiles */
function buildTalkingPointsText(agePercentiles) {
  if (state.githubRepository) return `## Aging WIP\n\nWork Item Age unavailable. ${GITHUB_REPOSITORY_NO_STAGES}`;
  const wip = state.filtered.filter(inAgingCohort);
  const now = new Date();
  const aged = agingWipItems(wip, now).slice(0, 5);

  const p85 = agePercentiles?.p85;
  const unit = agePercentiles?.unit || 'days';
  const lines = ['## Aging WIP — Top items'];
  const estimated = aged.filter(a => a.estimated).length;
  if (aged.length) {
    lines.push(estimated === 0 ? '*Ages are since work started.*'
      : estimated === aged.length ? '*Ages are calendar age since created (work start unknown).*'
        : '*Ages are since work started, except where marked calendar age (work start unknown).*');
    calendarAgeDefectNotes(aged.filter(a => a.estimated).map(a => a.row)).forEach(note => lines.push(`*${note}*`));
  }
  if (p85 != null) lines.push(`*Team 85th-percentile threshold: ${fmtDuration(p85, unit)} ${unit}*`);
  lines.push('');
  aged.forEach(a => {
    const overBy = p85 != null ? ` (${fmtDuration(a.age - p85, unit)}${unit[0]} over p85)` : '';
    const basis = a.estimated ? ' calendar age' : '';
    lines.push(`- **${a.key}** · ${fmtDuration(a.age, unit)}${unit[0]}${basis}${overBy} · ${a.status} · ${a.row.assignee || '(unassigned)'}`);
    lines.push(`  ${a.row.summary}`);
  });
  return lines.join('\n');
}

// Markdown summary of a single DELIVERED item (Lead/Cycle scatter click).
// Plain text — rendered into the preview via textContent and copied verbatim,
// so arbitrary ticket summaries are safe (no HTML interpolation).
// metricLabel is 'Lead time' or 'Cycle time'; metricDays is the headline value,
// shown in `unit` ('days' | 'hours') with the percentiles.
/**
 * @param {NormalizedIssue} row @param {string} metricLabel @param {number|null} metricDays @param {string|null} bandLabel
 * @param {ItemDetailPercentiles|null|undefined} agePercentiles @param {DurationUnit} [unit]
 */
function buildItemDetailText(row, metricLabel, metricDays, bandLabel, agePercentiles, unit = 'days') {
  const fmtDate = fmtFullDate;
  const lines = [];
  lines.push(`## ${row.key || '(no key)'} — ${row.summary || '(no summary)'}`);
  const unavailableMetric = state.githubRepository && metricLabel.toLowerCase() !== 'lead time';
  const band = bandLabel && !unavailableMetric ? ` · ${bandLabel}` : '';
  lines.push(`*${metricLabel}: ${unavailableMetric ? 'Unavailable' : metricDays != null ? `${fmtDuration(metricDays, unit)} ${unit}` : '—'}${band}*`);
  if (agePercentiles && !unavailableMetric) {
    const f = (/** @type {number|null} */ v) => (v != null ? fmtDuration(v, unit) + unit[0] : '—');
    lines.push(`*Team distribution: 50th ${f(agePercentiles.p50)} · 85th ${f(agePercentiles.p85)} · 95th ${f(agePercentiles.p95)}*`);
  }
  lines.push('');
  lines.push(`- Type: ${row.type || '—'}`);
  if (state.githubRepository) {
    for (const label of ['Status', 'Cycle Time', 'Work Item Age', 'Active Time', 'Wait Time', 'Time in status']) lines.push(`- ${label}: Unavailable`);
    lines.push(GITHUB_REPOSITORY_NO_STAGES);
  } else lines.push(`- Status: ${row.status || '—'} · ${statusCategoryLabel(row)}`);
  if (row.priority) lines.push(`- Priority: ${row.priority}`);
  lines.push(`- Assignee: ${row.assignee || '(unassigned)'}`);
  lines.push(`- Created: ${fmtDate(row.created)} · Resolved: ${fmtDate(getCompletionDate(row))}`);
  if (row.labels && row.labels.length) lines.push(`- Labels: ${row.labels.join(', ')}`);
  if (row.components && row.components.length) lines.push(`- Components: ${row.components.join(', ')}`);
  if (row.sprints && row.sprints.length) lines.push(`- Sprints: ${row.sprints.join(', ')}`);
  return lines.join('\n');
}

// Low-level clipboard write with graceful degradation: navigator.clipboard isn't available in all
// contexts (insecure origins, some iframes), so fall back to a hidden textarea + execCommand.
// Resolves true on success, false on failure — never rejects. The ONE clipboard primitive, shared by
// copyTextToClipboard (feedback-span flavour) and liveCopyDiagnostics (button-flash flavour) so the
// fallback isn't duplicated or dropped on one path.
/** @param {string} text @returns {Promise<boolean>} */
function writeToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Promise.resolve(ok);
  } catch (e) { return Promise.resolve(false); }
}

// Copy `text`, flashing the inline feedback span `feedbackEl` (may be null) on success/failure.
/** @param {string} text @param {HTMLElement|null} feedbackEl */
function copyTextToClipboard(text, feedbackEl) {
  writeToClipboard(text).then((ok) => {
    if (!feedbackEl) return;
    feedbackEl.textContent = ok ? 'Copied to clipboard' : 'Copy failed — select and copy manually';
    feedbackEl.classList.toggle('failed', !ok);
    feedbackEl.classList.add('show');
    setTimeout(() => feedbackEl.classList.remove('show'), 2400);
  });
}

/** @param {ItemDetailPercentiles|null|undefined} agePercentiles */
function copyTalkingPoints(agePercentiles) {
  copyTextToClipboard(buildTalkingPointsText(agePercentiles), document.getElementById('copyFeedback'));
}
