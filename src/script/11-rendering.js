// ============================================================================
// RENDERING
// ============================================================================
/** @param {string} id @param {{value: string, description?: string}|null} takeaway */
function renderDiagnosticTakeaway(id, takeaway) {
  const holder = document.getElementById(id);
  if (!holder) return;
  holder.replaceChildren();
  holder.hidden = !takeaway;
  if (!takeaway) return;

  const value = document.createElement('div');
  value.className = 'diagnostic-takeaway-value';
  value.textContent = takeaway.value;

  const copy = document.createElement('div');
  copy.className = 'diagnostic-takeaway-copy';
  const description = document.createElement('span');
  description.className = 'diagnostic-takeaway-description';
  description.textContent = takeaway.description ?? null;
  copy.append(description);
  holder.append(value, copy);
}

/** @param {string} chartId @param {string} groupLabel @param {string} tooltip @param {string} clearLabel */
function chartDateControlHTML(chartId, groupLabel, tooltip, clearLabel) {
  return html`<div class="chart-date-control" role="group" aria-label="${groupLabel}">
                <button type="button" class="chart-date-btn" data-chart-date="${chartId}" aria-haspopup="dialog" aria-expanded="false" title="${tooltip}">
                  <span class="cdb-label">All dates</span><span class="cdb-caret" aria-hidden="true">${icon('chevron-down', 'sm')}</span>
                </button>
                <button type="button" class="chart-date-clear" data-chart-date-clear="${chartId}" aria-label="${clearLabel}" hidden>${icon('close', 'sm')}</button>
              </div>`;
}

// Phone breakpoint contract: keep aligned with the matching media query in
// src/style/03b-layout.css.
const phoneContentPriorityMedia = window.matchMedia('(max-width: 700px)');

function restorePhonePriorityAdvisories() {
  const container = document.getElementById('dashboardContent');
  const anchor = document.getElementById('activeFiltersBar');
  if (!container || !anchor) return;
  ADVISORIES.filter(a => a.slotId).forEach(a => {
    const slot = document.getElementById(a.slotId);
    if (slot) container.insertBefore(slot, anchor);
  });
}

// The breakdown lens (label + toggle + legend) is PERSISTENT shell chrome that phone
// widths relocate into the Filters drawer. Put it back in the strip's data cluster
// before anything can rebuild #dashboardContent around it.
function restorePhoneBreakdownLens() {
  const strip = document.getElementById('viewmodeStrip');
  const label = document.getElementById('breakdownLabel');
  const toggle = document.getElementById('breakdownToggle');
  const legend = document.getElementById('breakdownLegend');
  if (!strip || !label || !toggle || !legend) return;
  // Already home: return WITHOUT touching the DOM. This runs on every refresh at every
  // width, so an unconditional reinsert would re-order the strip each time — and it did:
  // pinning the lens straight after the divider shoved the live-board chip, which
  // initLiveBoardControl injects ahead of the lens, back behind it (live-board-control
  // spec, "the chip appears after a live load"). Repositioning is for the return trip
  // from the drawer only.
  if (label.parentElement === strip) return;
  // Back into the left/data cluster, still behind the live-board chip when one exists,
  // so the chip keeps leading that cluster exactly as it does on a page that never
  // narrowed.
  const anchor = document.getElementById('liveBoardBtn') || strip.querySelector('.viewmode-divider');
  if (!anchor) return;
  anchor.after(label);
  label.after(toggle);
  toggle.after(legend);
}

function syncPhoneBreakdownLens() {
  const host = document.getElementById('phoneLensSlot');
  const label = /** @type {HTMLElement} */ (document.getElementById('breakdownLabel'));
  const toggle = /** @type {HTMLElement} */ (document.getElementById('breakdownToggle'));
  const legend = /** @type {HTMLElement} */ (document.getElementById('breakdownLegend'));
  // Ordinary phone refresh must not detach the focused persistent control.
  // renderDashboard restores it explicitly before rebuilding the drawer.
  if (phoneContentPriorityMedia.matches && host && label.parentElement === host) return;
  restorePhoneBreakdownLens();
  if (!phoneContentPriorityMedia.matches || !host) return;
  host.append(label, toggle, legend);
}

function syncPhoneContentPriority() {
  syncPhoneBreakdownLens();
  restorePhonePriorityAdvisories();

  const priority = document.getElementById('phonePriority');
  const cue = document.getElementById('phoneIntegrityCue');
  if (!priority || !cue) return;
  priority.hidden = !phoneContentPriorityMedia.matches;
  if (!phoneContentPriorityMedia.matches) return;

  const activeCount = getActiveAdvisories().length;
  cue.textContent = `Data integrity · ${activeCount} active ${activeCount === 1 ? 'advisory' : 'advisories'}`;

  // Expanded Tier-1 advisories qualify the single headline strip that follows.
  ADVISORIES.filter(a => a.tier === 1 && a.slotId).forEach(a => {
    const slot = document.getElementById(a.slotId);
    if (slot) priority.append(slot);
  });
  // Tier-2 (config SUGGESTIONS, numbers still defensible) sits AFTER the KPIs, so it can't
  // crowd out the Tier-1 detail that qualifies them. .tab-strip sits in the sticky
  // chrome, outside #dashboardContent, so the first tab pane is the in-flow
  // anchor: after the headline strip, ahead of the charts.
  const firstPane = document.querySelector('#dashboardContent .tab-pane');
  if (firstPane) {
    ADVISORIES.filter(a => a.tier === 2 && a.slotId).forEach(a => {
      const slot = document.getElementById(a.slotId);
      if (slot) firstPane.before(slot);
    });
  }
}

phoneContentPriorityMedia.addEventListener('change', syncPhoneContentPriority);

// The sections of the dashboard markup, in the order renderDashboard() joins them. They return
// markup that renderDashboard() sets whole on #dashboardContent. No HTML comments belong inside
// these template literals — the demo build strips HTML comments from the markup but cannot see one
// embedded in a JS string, so it would ship to the public artifact and fail the output check in
// scripts/build-demo.mjs. #phoneLensSlot (in the filters drawer) is the phone-only host for the
// breakdown lens: empty at desktop widths, filled by syncPhoneBreakdownLens.
/** @param {SafeHtml[]} advisorySlots */
function dashboardPriorityHtml(advisorySlots) {
  return html`    <div id="phonePriority" hidden>
      <div id="phoneIntegrityCue" role="status" aria-live="polite" aria-atomic="true"></div>
    </div>
    ${advisorySlots}
    <div id="activeFiltersBar" class="active-filters-bar"></div>`;
}

// The drawer's Source section: the read actions of the loaded source, each with a note on what it re-reads or
// replaces. Rendered from state alone with fixed strings, so opening the drawer reads nothing and no dataset
// text reaches innerHTML.
function sourceSectionHtml() {
  const change = state.liveActive
    ? { label: LIVE_BOARD_ACTION_LABELS.change, note: 'Closes this board and returns to the project and board picker. You stay signed in to Jira.' }
    : state.githubProject
      ? { label: 'Change Project…', note: 'Closes this Project and returns to the start screen, where you can load it again or choose another source.' }
      : state.githubRepository
        ? { label: 'Change repository…', note: 'Closes this repository read and returns to the start screen, where you can read it again or choose another source.' }
        : { label: 'Load another file…', note: 'Closes this dataset and returns to the start screen, where you can load another file.' };
  const refresh = state.liveActive
    ? html`<button class="btn btn-ghost" id="sourceRefreshBtn" type="button" aria-describedby="sourceRefreshNote">${LIVE_BOARD_ACTION_LABELS.refresh}</button>
          <p class="drawer-section__note" id="sourceRefreshNote">Reads this board's issues, history and columns from Jira again. The board stays on screen until the read succeeds; then the column filters and chart date ranges reset. The From and To dates stay.</p>`
    : '';
  // Offered only when the Project read note will render the Map labels editor.
  const labelPlacement = state.githubProject && !state.githubRepository ? /** @type {{placement: GithubTypePlacement}|null|undefined} */ (/** @type {{detect(): unknown}|undefined} */ (advisoryById('github-read-disclosure'))?.detect())?.placement : null;
  const labelTypes = labelPlacement && githubLabelEditorAvailable(labelPlacement)
    ? html`<button class="btn btn-ghost" id="sourceLabelTypesBtn" type="button" aria-describedby="sourceLabelTypesNote">Edit label types…</button>
          <p class="drawer-section__note" id="sourceLabelTypesNote">Opens Map labels in the note on what this Project read measures. Nothing changes until you choose Apply.</p>`
    : '';
  const shown = liveSavedPullOnScreen();
  const deleteSaved = shown
    ? html`<button class="btn btn-ghost btn-danger" id="sourceDeleteSavedBtn" type="button" aria-describedby="sourceDeleteSavedNote">Delete saved copy</button>
          <p class="drawer-section__note" id="sourceDeleteSavedNote">Closes this ${{ jira: 'board', 'github-project': 'Project', 'github-repository': 'repository' }[boardCopyKey(shown.id)]} and deletes the copy saved on this device for offline use. No connection is needed.</p>`
    : '';
  return html`<section class="drawer-section" aria-labelledby="drawerSourceTitle">
          <h2 class="drawer-section__title" id="drawerSourceTitle">Source</h2>
          <p class="drawer-section__lead">Read the loaded data again, or replace it.</p>
          ${refresh}
          <button class="btn btn-ghost" id="sourceChangeBtn" type="button" aria-describedby="sourceChangeNote">${change.label}</button>
          <p class="drawer-section__note" id="sourceChangeNote">${change.note}</p>
          ${labelTypes}
          ${deleteSaved}
        </section>`;
}

function filtersDrawerHtml() {
  return html`    <div class="filters-drawer" id="controlsCollapsible" role="dialog" aria-label="Filters and settings" aria-hidden="true" inert>
      <div class="filters-drawer-header">
        <span class="controls-summary-left">
          <span class="controls-title">Filters &amp; Settings</span>
          <button class="btn btn-ghost btn-icon info-btn" data-tip="Work-item filters change delivery views. Epics always use the full loaded dataset. Hover each (i) for details; click one to pin it open." data-coach-guide="filters" data-coach-link="Understand Filters and Settings → Coach" type="button" aria-label="About Filters and Settings"></button>
        </span>
        <button class="btn btn-icon" id="filtersClose" type="button" aria-label="Close filters">${icon('close')}</button>
      </div>
      <div class="controls-collapsible-body">
        <div id="phoneLensSlot"></div>
        <section class="drawer-section" aria-labelledby="drawerFiltersTitle">
          <div class="drawer-section__head">
            <h2 class="drawer-section__title" id="drawerFiltersTitle">Filters</h2>
            <button class="btn btn-ghost" id="resetFiltersBtn" type="button">Reset filters</button>
          </div>
          <p class="drawer-section__lead">Narrow the views to a subset of work items. Nothing here changes what counts as delivered.</p>
          <div class="filters-grid" id="filtersGrid"></div>
          <div class="completion-rule">
            <label for="dateFrom">From</label>
            <input type="date" id="dateFrom">
            <label for="dateTo">To</label>
            <input type="date" id="dateTo">
            <button class="btn btn-ghost btn-icon info-btn" data-tip="The global date range scopes charts unless a chart has its own date override. Completed work uses the source-specific completion date; open work uses Created." data-coach-guide="date-range" data-coach-link="See how dates scope work → Coach" type="button" aria-label="About the date range filter"></button>
          </div>
        </section>
        <section class="drawer-section" aria-labelledby="drawerCountingTitle">
          <h2 class="drawer-section__title" id="drawerCountingTitle">How work is counted</h2>
          <p class="drawer-section__lead">What counts as delivered, abandoned or a delivery unit, and the workflow stages. Every view uses these; Reset filters leaves them as set.</p>
          <div class="completion-rule">
            ${(state.githubProject || state.githubRepository) ? html`<label>What counts as delivered</label>` : html`<label for="completionRule">What counts as delivered</label>`}
            <button class="btn btn-ghost btn-icon info-btn" data-tip="${state.githubRepository ? 'Delivered issues are closed as completed without cancellation labels. Board stages are unavailable.' : state.githubProject ? 'On a GitHub Project, delivered is read from the issue and its card, not chosen here.' : 'Sets which items count as finished work. Every throughput, lead-time and forecast number starts from this cutoff.'}" data-coach-guide="delivered" data-coach-link="Compare delivery rules → Coach" type="button" aria-label="About what counts as delivered"></button>
            ${(state.githubProject || state.githubRepository) ? '' : html`<select id="completionRule" aria-describedby="completionRuleHelp">
              <option value="resolutionDone">Resolution = Done</option>
              <option value="statusCategory" selected>Status Category = Done</option>
              <option value="resolution">Resolution is set (any value)</option>
              <option value="both">Status Category = Done AND Resolution set</option>
            </select>`}
            <div id="completionRuleHelp" style="flex: 1 1 100%; font-size: var(--fs-sm); color: var(--text-faint);">${state.githubRepository ? 'Delivered: issues closed as completed without a wontfix or invalid label, with the existing parent-item exclusions. Lead Time runs from filing to close. ' + GITHUB_REPOSITORY_NO_STAGES : state.githubProject ? githubDeliveredHelpHtml() : 'Recommended, matches how your board defines finished work. Change it only if your team closes items another way.'}</div>
          </div>
          <div class="completion-rule">
            ${state.githubRepository ? html`<label>What counts as abandoned</label>` : html`<label for="abandonedRule">What counts as abandoned</label>`}
            <button class="btn btn-ghost btn-icon info-btn" data-tip="${state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : 'Cancelled work is abandoned when delivery started and discarded when it did not. With history the split is automatic; this setting only decides untraceable items.'}" data-coach-guide="abandoned" data-coach-link="Understand abandoned vs discarded → Coach" type="button" aria-label="About what counts as abandoned"></button>
            ${state.githubRepository ? html`<p class="card-empty">${GITHUB_REPOSITORY_NO_STAGES}</p>` : html`<select id="abandonedRule">
              <option value="name">By name (Won't Do / Cancelled = abandoned)</option>
              <option value="discarded">No history: treat as discarded</option>
              <option value="abandoned">No history: treat as abandoned</option>
            </select>`}
          </div>
          <div class="completion-rule">
            <label>
              <input type="checkbox" id="excludeSubtasksToggle" checked style="margin-right:var(--space-1-5);vertical-align:middle;accent-color:var(--accent);">
              Exclude sub-tasks
            </label>
            <button class="btn btn-ghost btn-icon info-btn" data-tip="Leaves out sub-tasks: pieces split off from a story, task or bug that is already counted. Tasks count as deliveries. A GitHub Project has no sub-task type, so nothing is left out there. A Snapshot saved with tasks left out keeps them out until you choose Count tasks again." data-coach-guide="delivery-level-work" data-coach-link="Why count delivery-level work → Coach" type="button" aria-label="About excluding sub-tasks"></button>
          </div>
          <div class="completion-rule">
            <label>
              <input type="checkbox" id="excludeContainersToggle" checked style="margin-right:var(--space-1-5);vertical-align:middle;accent-color:var(--accent);">
              Exclude parent items (Epics)
            </label>
            <button class="btn btn-ghost btn-icon info-btn" data-tip="Epics, Initiatives and GitHub issues with sub-issues group work; they are not counted as deliveries" data-coach-guide="delivery-level-work" data-coach-link="Why count delivery-level work → Coach" type="button" aria-label="About excluding parent items"></button>
          </div>
          <button class="btn btn-ghost" id="editStagesBtn" type="button">${icon('gear')}Edit workflow stages…</button>
        </section>
        ${sourceSectionHtml()}
      </div>
    </div>`;
}

function headlineRowHtml() {
  return html`    <div class="view-opening">
      <div class="view-head">
        <div class="tab-pane-intro" data-tab-intro="now">
          <div class="pane-eyebrow">Now · Standup prep</div>
          <h2>How things are flowing right now</h2>
          <p>How much the team delivers, how long delivered work took from creation to delivery, how work builds up across the workflow, and how bugs are trending. Check it before standup to know what a normal day looks like.</p>
        </div>
        <div class="tab-pane-intro" data-tab-intro="risk">
          <div class="pane-eyebrow">Risk · Retro prep</div>
          <h2>Where the team is losing flow</h2>
          <p>Unfinished work that is already older than most delivered work took once started, work dropped after it started, and what is blocked right now. Open it before a retro, or when delivery dates become harder to predict.</p>
        </div>
        <div class="tab-pane-intro" data-tab-intro="forecast">
          <div class="pane-eyebrow">Forecast · Planning</div>
          <h2>What we can expect to deliver next</h2>
          <p>Forecasts drawn from your team's own delivery history. Choose a time span to see how many items you are likely to finish in it, or a number of items to see when they are likely to be done.</p>
        </div>
        <div class="tab-pane-intro" data-tab-intro="coach">
          <div class="pane-eyebrow">Coach · What this means</div>
          <h2>What your flow data is telling you</h2>
          <p><strong>Findings</strong> are plain-language reads of the patterns in your board, each with the canonical first move and where it comes from, computed from your data and never guessed. <strong>Guides</strong> explain what each metric means and how to read it, and are the same for everyone.</p>
        </div>
        <div class="headline-navigation">
          <button class="btn btn-ghost" type="button" aria-controls="kpiRow" data-kpi-scroll="-1">Previous figures</button>
          <button class="btn btn-ghost" type="button" aria-controls="kpiRow" data-kpi-scroll="1">Next figures</button>
        </div>
      </div>
      ${state.githubRepository ? html`<div class="page-banner info"><span class="pb-icon">${icon('info')}</span><div class="pb-body">${GITHUB_REPOSITORY_STAGE_NOTES.map((note, i) => html`${i ? ' ' : ''}<span>${note}</span>`)}</div></div>` : ''}
      <div class="kpi-section" id="kpiRow" role="region" aria-label="Headline figures" tabindex="0"></div>
      <div id="hiddenTilesTray" hidden></div>
    </div>`;
}

function nowTabHtml() {
  // Shared HTML legend for both lead-time charts. Lives above the
  // lt-grid so the two canvases each get their full vertical
  // space (no Chart.js legend stealing room from the histogram
  // and crashing into the P85 labels). One chip per group;
  // click toggles BOTH charts in lockstep. Empty when breakdown
  // is None (single distribution, no group identity needed).
  //
  // Populated by renderCycleTimeCard() — either two canvases + footnote,
  // or a centred "unavailable" placeholder when the TiS coverage is
  // below the availability threshold.
  //
  return html`    <div class="tab-pane active" data-tab-pane="now">
      <div class="grid">
        <div class="card grid-full" id="throughputCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Throughput <button class="btn btn-ghost btn-icon info-btn" data-tip="Items delivered each period. The median line marks a typical completed week or day." data-coach-guide="throughput" data-coach-link="How to read Throughput → Coach" type="button" aria-label="How to read the Throughput chart"></button></h3>
              <div class="card-subtitle" id="throughputSubtitle">Items delivered per period · line marks the median of completed periods</div>
            </div>
            <div class="card-header-controls">
              ${chartDateControlHTML('throughput', 'Throughput date window', 'Set a date window for this chart only — overrides the global date filter for Throughput', 'Clear Throughput date override')}
              <div class="period-toggle" role="group" aria-label="Throughput period">
                <button data-period="day" aria-pressed="false">Day</button>
                <button data-period="week" class="active" aria-pressed="true">Week</button>
              </div>
              <div class="period-toggle" role="group" aria-label="Throughput moving average">
                <button class="btn" type="button" data-moving-average aria-pressed="false">Moving average</button>
              </div>
              <button type="button" class="btn btn-ghost chart-list-btn" id="throughputListBtn" aria-label="List periods in Throughput" hidden>List periods</button>
            </div>
          </div>
          <div class="card-body"><div class="lt-shared-legend" id="throughputLegendBar" aria-label="Throughput work types"></div><div class="chart-wrap-tall"><canvas id="throughputChart" role="img" aria-label="${throughputChartAriaLabel()}"></canvas></div></div>
        </div>

        <div class="card" id="leadTimeCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Lead Time <button class="btn btn-ghost btn-icon info-btn" data-tip="Lead Time is the requester’s wait from item creation to delivery: the full time on the calendar, nights and weekends included. Percentile lines show the spread of delivered work." data-coach-guide="lead-time" data-coach-link="How to read Lead Time → Coach" type="button" aria-label="How to read the Lead Time chart"></button></h3>
              <div class="card-subtitle" id="leadTimeSubtitle">Time from work item creation to delivery</div>
            </div>
            <div class="card-header-controls">
              ${chartDateControlHTML('leadTime', 'Lead Time date window', 'Set a date window for this chart only — overrides the global date filter for Lead Time', 'Clear Lead Time date override')}
              <div class="period-toggle scatter-view-toggle" id="leadScatterViewToggle" role="group" aria-label="Scatter view" hidden>
                <button type="button" data-scatterview="combined" class="active" aria-pressed="true">Combined</button>
                <button type="button" data-scatterview="split" aria-pressed="false">Split</button>
              </div>
              <button type="button" class="btn btn-ghost chart-list-btn" id="leadTimeListBtn" aria-label="List items in Lead Time" hidden>List items</button>
            </div>
          </div>
          <div class="card-body">
            <div class="diagnostic-takeaway" id="leadDiagnosticTakeaway" hidden></div>
            <div class="lt-shared-legend" id="leadLegendBar" aria-label="Lead Time groups"></div>
            <div class="lt-grid">
              <div class="chart-wrap"><div id="leadScatterHost" class="sm-host"><canvas id="leadScatter" role="img" aria-label="${leadScatterAriaLabel(durationDisplayUnit(getLeadTimeSeries().series))}"></canvas></div></div>
              <div class="chart-wrap"><canvas id="leadHist" role="img" aria-label="Lead time distribution histogram with percentile markers. The percentile values are listed in the Coach tab's Lead Time guide."></canvas></div>
            </div>
          </div>
        </div>

        <div class="card" id="cycleTimeCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Cycle Time <button class="btn btn-ghost btn-icon info-btn" data-tip="${state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : 'Cycle Time runs from work start to delivery, including waits. The 85th percentile is a safer planning bound; the median is the typical case.'}" data-coach-guide="cycle-time" data-coach-link="${(state.githubProject || state.githubRepository) ? 'How to read Cycle Time → Coach' : 'Why Flowgauge can differ from Jira → Coach'}" type="button" aria-label="How to read the Cycle Time chart"></button></h3>
              <div class="card-subtitle" id="cycleTimeSubtitle">Time from when work started until resolution, including mid-workflow waits</div>
            </div>
            <div class="card-header-controls">
              ${chartDateControlHTML('cycleTime', 'Cycle Time date window', 'Set a date window for this chart only — overrides the global date filter for Cycle Time', 'Clear Cycle Time date override')}
              <div class="period-toggle scatter-view-toggle" id="cycleScatterViewToggle" role="group" aria-label="Scatter view" hidden>
                <button type="button" data-scatterview="combined" class="active" aria-pressed="true">Combined</button>
                <button type="button" data-scatterview="split" aria-pressed="false">Split</button>
              </div>
              <button type="button" class="btn btn-ghost chart-list-btn" id="cycleTimeListBtn" aria-label="List items in Cycle Time" hidden>List items</button>
            </div>
          </div>
          <div class="card-body" id="cycleTimeCardBody">
          </div>
        </div>

        <div class="card grid-full" id="cfdCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Cumulative Flow <button class="btn btn-ghost btn-icon info-btn" data-tip="${state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : CFD_DEFAULT_TIP}" data-coach-guide="cfd" data-coach-link="How to read Cumulative Flow → Coach" type="button" aria-label="How to read the Cumulative Flow Diagram"></button></h3>
              <div class="card-subtitle">How work accumulates across the workflow over time</div>
            </div>
            <div class="card-header-controls">
              ${state.githubRepository ? '' : chartDateControlHTML('cfd', 'Cumulative Flow date window', 'Set a date window for this chart only — overrides the global date filter for the CFD', 'Clear Cumulative Flow date override')}
            </div>
          </div>
          <div class="card-body">
            <div class="chart-wrap-tall"><canvas id="cfdChart" role="img" aria-label="Cumulative flow diagram: cumulative arrivals, work in progress, and completions over time."></canvas></div>
            <div class="chart-footnote" id="cfdFootnote">2-band Created/Resolved view.</div>
          </div>
        </div>

        <div class="kpi-cluster grid-full" data-group="quality">
          <div class="quality-heading">
            <div class="kpi-group-label">Quality</div>
            <span class="card-subtitle" id="qualityScope"></span>
            <button class="btn btn-ghost" type="button" data-kpi-action="quality-coverage">Data coverage</button>
          </div>
          <div class="kpi-group">
            <div class="quality-chart-wrap" id="bugCardBody"></div>
            <div id="qualitySignals"><div class="quality-stats" id="bugCardStats"></div></div>
          </div>
          <div id="qualitySnapshotStore" hidden><div class="quality-chart-wrap" id="bugCardSnapshot"></div></div>
        </div>
        ${state.githubRepository || state.githubProject ? html`
        <section class="grid-full engineering-flow" id="engineeringFlow" aria-labelledby="engineeringTitle">
          <div class="engineering-heading">
            <h2 class="card-title" id="engineeringTitle">Engineering flow</h2>
            <select class="engineering-repository-select" id="reviewResponseRepository" aria-label="Repository shown" hidden></select>
            <button class="btn btn-ghost" type="button" data-inspect="reviewResponseCard" hidden>Review coverage</button>
          </div>
          <div class="engineering-strip">
            ${engineeringAction('reviewResponseCard', 'Review response time')}
            ${engineeringAction('review-rounds', 'Review rounds')}
            ${engineeringAction('ci-failures', 'CI before green')}
            ${engineeringAction('reverts', 'Reverts')}
          </div>
          <div class="engineering-heading" id="productionHeading">
            <h2 class="card-title">Production delivery (DORA)</h2>
            <select class="engineering-repository-select" id="deploymentFrequencyRepository" aria-label="Repository shown" hidden></select>
          </div>
          <div class="engineering-production" id="productionGrid">
            ${engineeringAction('deploymentFrequencyCard', 'Deployment frequency')}
            ${engineeringAction('changeLeadCard', 'Change lead time')}
            ${engineeringAction('changeFailureCard', 'Change failure rate')}
            ${engineeringAction('recoveryCard', 'Failed deployment recovery')}
          </div>
          <div class="engineering-rest" id="productionRest">
            <h2 class="engineering-label" id="productionStatus"></h2>
            <button class="btn btn-ghost" type="button" data-inspect="productionInfo">What turns DORA on</button>
          </div>
        </section>
        <div id="engineeringEvidence" hidden>
          <div id="productionInfo" class="card-empty">A recorded GitHub production deployment activates production delivery, even if it has not succeeded. Deploy to a production environment, then reload the source. Mark it as production in GitHub or name the environment production.</div>
          <div id="changeFailureCard" class="card-empty">Change failure rate is not yet measured. It needs evidence of which production deployments required immediate intervention. Reverts and failed checks alone cannot tell us that.</div>
          <div id="recoveryCard" class="card-empty">Failed deployment recovery is not yet measured. It needs the time of each production failure and the time service was restored. A later successful deployment alone cannot establish recovery.</div>
        <div class="card" id="reviewResponseCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Review Response Time <button class="btn btn-ghost btn-icon info-btn" data-tip="${"Review response time runs from when a pull request is ready for review (when it opened, or left draft) to its first submitted review by someone other than its author. Bot reviews, the author's own reviews and conversation comments do not count. Automation that reviews from an ordinary user account, not a bot account, counts as a person. A review shows when someone responded, not when they started reading. This is separate from the Lead Time and Cycle Time of work items."}" type="button" aria-label="How to read the Review Response Time chart"></button></h3>
              <div class="card-subtitle">Time from ready for review to the first review by someone other than the author</div>
            </div>
          </div>
          <div class="card-body">
            <div class="diagnostic-takeaway" id="reviewResponseTakeaway" hidden></div>
            <p class="engineering-trend" id="reviewResponseTrend" hidden></p>
            <div class="lt-grid">
              <div class="chart-wrap"><div id="reviewResponseScatterHost" class="sm-host"><canvas id="reviewResponseScatter" role="img" aria-label="${reviewResponseScatterAriaLabel(reviewResponseView().unit)}"></canvas></div></div>
              <div class="chart-wrap"><canvas id="reviewResponseHist" role="img" aria-label="Review response time distribution histogram with percentile markers."></canvas></div>
            </div>
            <div class="chart-footnote" id="reviewResponseFootnote" hidden></div>
            <div class="quality-review-list" id="reviewResponseRecords" role="region" aria-label="Pull request review responses" tabindex="0" hidden><ul></ul></div>
          </div>
        </div>
        <div class="card" id="changeLeadCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Change Lead Time <button class="btn btn-ghost btn-icon info-btn" data-tip="${"Time from each commit to the first successful production deployment that shipped it, the DORA (DevOps Research and Assessment) measure. Only pull requests whose exact merge commit was deployed are timed: when one deployment ships several merges, the earlier ones are left out, which can move the figure either way. Commits dated after their deployment are left out, not counted as zero. In a date range, deployed pull requests count by deployment date, the rest by merge date, and those waiting to deploy at any date. Separate from work-item Lead Time, Cycle Time and Review Response Time."}" type="button" aria-label="How to read the Change Lead Time chart"></button></h3>
              <div class="card-subtitle">Time from a commit to the production deployment that shipped it</div>
            </div>
          </div>
          <div class="card-body">
            <div class="diagnostic-takeaway" id="changeLeadTakeaway" hidden></div>
            <p class="engineering-trend" id="changeLeadTrend" hidden></p>
            <div class="lt-grid">
              <div class="chart-wrap"><div id="changeLeadScatterHost" class="sm-host"><canvas id="changeLeadScatter" role="img" aria-label="${changeLeadScatterAriaLabel(changeLeadView().unit)}"></canvas></div></div>
              <div class="chart-wrap"><canvas id="changeLeadHist" role="img" aria-label="Change lead time distribution histogram with percentile markers."></canvas></div>
            </div>
            <div class="chart-footnote" id="changeLeadFootnote" hidden></div>
            <div class="quality-review-list" id="changeLeadRecords" role="region" aria-label="Pull request deployments" tabindex="0" hidden><ul></ul></div>
          </div>
        </div>
        <div class="card grid-full" id="deploymentFrequencyCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Deployment Frequency <button class="btn btn-ghost btn-icon info-btn" data-tip="${"The number of production deployments that succeeded each week, the DORA (DevOps Research and Assessment) measure, shown for one repository at a time. Each production deployment counts once, in the week of its first success; a redeploy counts again, and a deployment that never succeeded isn't counted. Weeks start on Monday, in local time. Separate from Change Lead Time, which times each commit to the deployment that shipped it."}" type="button" aria-label="How to read the Deployment Frequency chart"></button></h3>
              <div class="card-subtitle">Successful production deployments per week</div>
            </div>
          </div>
          <div class="card-body">
            <div class="chart-wrap flow-bar-frame">
              <div class="flow-bar-viewport" role="region" aria-label="Deployment frequency chart" tabindex="0" aria-describedby="deploymentFrequencyFlowHint">
                <div class="flow-bar-plot"><canvas id="deploymentFrequencyChart" role="img" aria-label="Deployment frequency: successful production deployments per week for the repository shown."></canvas></div>
              </div>
              <p class="flow-bar-hint" id="deploymentFrequencyFlowHint">Wide date ranges scroll horizontally. Focus the chart and use Left or Right Arrow, or drag the scrollbar.</p>
              <p class="flow-bar-print-note">Full-range overview. For individual daily bars in dense charts, use the interactive dashboard.</p>
            </div>
            <div class="chart-footnote" id="deploymentFrequencyFootnote" hidden></div>
            <div class="quality-review-list" id="deploymentFrequencyRecords" role="region" aria-label="Production deployments per repository" tabindex="0" hidden><ul></ul></div>
          </div>
        </div>
        </div>` : ''}
        <div class="card grid-full" id="parentItemsCard">
          <div class="card-header">
            <div>
              <div class="epic-card-heading">
                <h3 class="card-title">Epics</h3>
                <button class="btn btn-ghost btn-icon info-btn" data-tip="${EPICS_TIP}" data-coach-guide="filters" data-coach-link="Understand Filters and Settings → Coach" type="button" aria-label="About Epics"></button>
              </div>
              <div class="card-subtitle">Progress, elapsed time and finish forecasts from directly linked loaded children</div>
            </div>
          </div>
          <div class="card-body" id="parentItemsBody"></div>
        </div>
      </div>
    </div>`;
}

function riskTabHtml() {
  // After the half-width blocker / abandoned pair, full width: its rows carry
  // four range figures and a footer sentence that need the room.
  return html`    <div class="tab-pane" data-tab-pane="risk">
      <div class="grid">
        <div class="card grid-full" id="agingCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Aging Work in Progress <button class="btn btn-ghost btn-icon info-btn" data-tip="${state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : 'Each dot is unfinished work: its column is the current stage and its height is age since work started. Dots beyond the 85th-percentile line need attention.'}" data-coach-guide="aging-wip" data-coach-link="How to read Aging WIP → Coach" type="button" aria-label="How to read the Aging Work in Progress chart"></button></h3>
              <div class="card-subtitle" id="agingSubtitle">Each dot is one in-flight item in its current workflow stage, aged from when work started (commitment) · dashed lines are percentiles of delivered work · <strong style="color:var(--text);">click any dot for full details and to copy standup talking points</strong></div>
            </div>
            <div class="card-header-controls"><button type="button" class="btn btn-ghost chart-list-btn" id="agingListBtn" aria-label="List items in Aging Work in Progress" hidden>List items</button></div>
          </div>
          <div class="card-body">
            <div class="chart-wrap-tall"><canvas id="agingChart" role="img" aria-label="Aging work-in-progress chart: each in-flight item's age in days, by current workflow stage, against delivered-work percentile bands."></canvas></div>
            <ul id="agingBandKey" class="aging-band-key" aria-label="Aging chart key" hidden></ul>
            <div class="chart-footnote" id="agingFootnote" hidden></div>
          </div>
        </div>

        <div class="card" id="blockerClusterCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Currently blocked, clustered</h3>
              <div class="card-subtitle">${(state.githubProject || state.githubRepository) ? 'Blocked OPEN issues grouped to support diagnosis, not just triage' : 'Flagged WIP grouped to support diagnosis, not just triage'}</div>
            </div>
            <div class="card-stats" id="blockerClusterStats"></div>
          </div>
          <div class="card-body" id="blockerClusterBody"></div>
        </div>

        <div class="card" id="abandonedCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Abandoned over time</h3>
              <div class="card-subtitle" id="abandonedChartSubtitle">Items cancelled after the commitment point · flow leak</div>
            </div>
            <div class="card-header-controls"><button type="button" class="btn btn-ghost chart-list-btn" id="abandonedListBtn" aria-label="List periods in Abandoned over time" hidden>List periods</button></div>
          </div>
          <div class="card-body">
            <div class="chart-wrap flow-bar-frame">
              <div class="flow-bar-viewport" role="region" aria-label="Abandoned over time chart" tabindex="0" aria-describedby="abandonedFlowHint">
                <div class="flow-bar-plot"><canvas id="abandonedChart" role="img" aria-label="Abandoned items over time: count of abandoned items per period."></canvas></div>
              </div>
              <p class="flow-bar-hint" id="abandonedFlowHint">Wide date ranges scroll horizontally. Focus the chart and use Left or Right Arrow, or drag the scrollbar.</p>
              <p class="flow-bar-print-note">Full-range overview. For individual daily bars in dense charts, use the interactive dashboard.</p>
            </div>
          </div>
        </div>

        <div class="card grid-full" id="blockerClusteringCard">
          <div class="card-header">
            <div>
              <h3 class="card-title">Blocked episodes, clustered by cause</h3>
              <div class="card-subtitle">${state.githubRepository ? 'This repository read has no blocked-label history.' : state.githubProject
                ? 'Recorded episodes from the blocked label that touched the window, grouped by cause from other GitHub labels and tags added here, ranked by days lost'
                : 'Every stretch an item spent flagged that touched the window, grouped by cause from Jira labels, tags added here and blocked-by links, ranked by days lost'}</div>
            </div>
            <div class="card-header-controls">
              ${state.githubRepository ? '' : chartDateControlHTML('blockerClustering', 'Blocker Clustering date window', 'Set the window for this card only: it never follows the global date filter', 'Back to the last 30 days for Blocker Clustering')}
            </div>
          </div>
          <div class="card-body" id="blockerClusteringBody"></div>
        </div>
      </div>
    </div>`;
}

// The forecast card's limitation chip sits in the shell, which refresh() does not rebuild, so it is
// replaced here on every refresh to follow the advisories that are active now (none removes it).
function renderForecastLimitation() {
  const subtitle = document.querySelector('[data-tab-pane="forecast"] .card-header .card-subtitle');
  if (!subtitle) return;
  const next = subtitle.nextElementSibling;
  if (next?.matches('.limit-row')) next.remove();
  insertHtml(subtitle, 'afterend', limitationChipHtml('forecast', ['forecast']));
}

function forecastTabHtml() {
  // Both inputs share ONE subgrid row (see .montecarlo-grid > div):
  // the wrapper is what lets the two columns' result ladders and
  // histograms sit on the same row tracks despite this side
  // carrying an extra input.
  return html`    <div class="tab-pane" data-tab-pane="forecast">
      <div class="grid">
        <div class="card grid-full">
          <div class="card-header">
            <div>
              <h3 class="card-title">Monte Carlo forecast <button class="btn btn-ghost btn-icon info-btn" data-tip="A forecast built by replaying your own delivery history thousands of times, so the answer is a range with odds, not a single guess." data-coach-guide="monte-carlo" data-coach-link="How to read the forecast → Coach" type="button" aria-label="How to read the Monte Carlo forecast"></button></h3>
              <div class="card-subtitle">Two questions from your delivery history: how many items by a date, and when a set number of items will be done</div>
              ${limitationChipHtml('forecast', ['forecast'])}
            </div>
            <div id="mcStabilityChip" style="display:none;"></div>
          </div>
          <div class="card-body">
            <div class="mc-sprint-commitment" id="mcSprintCommitment" style="display:none;">
              <div class="mc-sprint-body" id="mcSprintBody"></div>
              <div class="mc-sprint-control">
                <label for="mcSprintLength">Iteration length</label>
                <select id="mcSprintLength" aria-label="Iteration length in weeks">
                  <option value="1">1 week</option>
                  <option value="2">2 weeks</option>
                  <option value="3">3 weeks</option>
                  <option value="4">4 weeks</option>
                </select>
              </div>
            </div>
            <div class="mc-sample-guard" id="mcSampleGuard" style="display:none;"></div>
            <div class="montecarlo-grid">
              <div>
                <div class="mc-input">
                  <label for="mcHowManyDate">How many items by a date?</label>
                  <input type="date" id="mcHowManyDate">
                </div>
                <div class="mc-results" id="mcHowMany"></div>
                <div class="chart-wrap mc-chart-wrap"><canvas id="mcHowManyChart" role="img" aria-label="Monte Carlo forecast: simulated distribution of how many items finish in the selected window. Confidence figures are in the result rows beside it."></canvas></div>
                <div class="mc-chart-caption">each bar = one possible outcome · the band names what a target in that zone would be</div>
              </div>
              <div>
                <div class="mc-inputs">
                  <div class="mc-input">
                    <label for="mcItems">When will N items be done?</label>
                    <input type="text" id="mcItems" value="20" inputmode="numeric" placeholder="20 or 100-150"
                           aria-label="When will N items be done? — number of items, or a low-high range like 100-150 when scope might grow">
                  </div>
                  <div class="mc-input">
                    <div class="mc-input-head">
                      <label for="mcSplitRate">Split rate</label>
                      <button class="btn btn-ghost btn-icon info-btn" type="button" aria-label="About the split rate" data-tip="Split-rate scenarios model backlog items growing into more work during delivery. The setting affects only the When forecast." data-coach-guide="split-rate" data-coach-link="How split-rate scenarios work → Coach"></button>
                    </div>
                    <select id="mcSplitRate" aria-label="Split rate on the When forecast: how much scope may grow as items are worked">
                      <option value="1" selected>No split (1×)</option>
                      <option value="1-2">Light (1–2×)</option>
                      <option value="1-3">Typical (1–3×)</option>
                    </select>
                  </div>
                  <div class="mc-input mc-input-date">
                    <label for="mcTargetDate">Will they be done by a date? <span class="mc-input-optional">optional</span></label>
                    <input type="date" id="mcTargetDate">
                  </div>
                </div>
                <div class="mc-results" id="mcWhen"></div>
                <div class="chart-wrap mc-chart-wrap"><canvas id="mcWhenChart" role="img" aria-label="Monte Carlo forecast: simulated distribution of how long the selected number of items takes to finish. Confidence figures are in the result rows beside it."></canvas></div>
                <div class="mc-chart-caption">each bar = one possible outcome · the band names what a target in that zone would be</div>
                <div id="mcCalendar"></div>
              </div>
            </div>
            <div class="mc-evidence-fold" id="mcEvidenceFold">
              <button type="button" class="mc-evidence-toggle" id="mcEvidenceToggle" aria-expanded="false" aria-controls="mcEvidenceBody">
                <span class="mc-evidence-chevron" aria-hidden="true">${icon('chevron-right', 'sm')}</span>
                <span class="mc-evidence-title">How this was computed</span>
                <span class="mc-evidence-summary" id="mcEvidenceSummary"></span>
              </button>
              <div class="mc-evidence-body" id="mcEvidenceBody" hidden>
                <div class="mc-sampling-strip" id="mcSamplingStrip">
                  <div class="mc-sampling-head">
                    <div class="mc-input-distribution-header" id="mcSamplingHeader">Throughput over time <span class="mc-sampling-hint">— drag to choose the history the forecast learns from</span></div>
                    <div class="mc-sampling-presets" role="group" aria-label="Sampling window presets">
                      <button type="button" class="btn btn-ghost mc-sampling-preset" data-mc-window="28" aria-pressed="false">Last 4 wks</button>
                      <button type="button" class="btn btn-ghost mc-sampling-preset" data-mc-window="56" aria-pressed="false">Last 8 wks</button>
                      <button type="button" class="btn btn-ghost mc-sampling-preset" data-mc-window="84" aria-pressed="false">Last 12 wks</button>
                      <button type="button" class="btn btn-ghost" id="mcSamplingReset" disabled aria-label="Reset the sampling window to all history">Reset</button>
                    </div>
                  </div>
                  <div class="mc-sampling-chart"><canvas id="mcThroughputStrip" data-export-exclude role="img" aria-label="Throughput over time. Drag across the bars to select the window of history the Monte Carlo forecast samples from; preset buttons and Reset are alongside."></canvas></div>
                  <div class="mc-sampling-status" id="mcSamplingStatus" aria-live="polite"></div>
                </div>
                <div class="mc-input-distribution">
                  <div class="mc-distribution-header-row">
                    <div class="mc-input-distribution-header" id="throughputHistHeader">Past delivery (what the forecast learns from)</div>
                    <div class="mc-forecast-picker" id="mcForecastPicker" style="display:none;">
                      <label for="mcForecastGroupSelect">Forecast for</label>
                      <select id="mcForecastGroupSelect"></select>
                    </div>
                    <div class="mc-whatif" id="mcWhatifWrap">
                      <label for="mcWhatifScale">What-if pace ×</label>
                      <button class="btn btn-ghost btn-icon info-btn" type="button" aria-label="About the what-if pace" data-tip="Test a scenario by scaling the team's historical pace: 0.5 = half the team away, 1.2 = 20% faster with help. Leave at 1 to forecast from history as-is; anything else marks the results as a what-if." data-coach-guide="monte-carlo" data-coach-link="How to read the forecast → Coach"></button>
                      <input type="number" id="mcWhatifScale" value="1" min="0.1" max="3" step="0.1" aria-label="What-if pace × — throughput multiplier, 1 is the historical pace">
                    </div>
                  </div>
                  <div class="mc-input-distribution-chart"><canvas id="throughputHist" data-export-exclude role="img" aria-label="Past throughput distribution: the per-period delivery counts the Monte Carlo forecast samples from."></canvas></div>
                  <div id="throughputHistSubtitle" style="font-family: var(--font-mono); font-size: var(--fs-2xs); color: var(--text-faint); margin-top: var(--space-1);"></div>
                </div>
                <div class="mc-evidence-caption">Top: items finished per day. Bottom: how often each daily total happened. The forecast draws random days from this record.</div>
              </div>
            </div>
            <div class="mc-note">Monte Carlo assumes future throughput is sampled from past throughput. Results degrade if your team's capacity, scope, or workflow has changed materially.</div>
          </div>
        </div>
      </div>
    </div>`;
}

function coachTabHtml() {
  return html`    <div class="tab-pane" data-tab-pane="coach">
      <section id="headlineDetails" class="headline-details" aria-labelledby="headlineDetailsTitle" hidden></section>
      <div class="grid">
        <div class="coach-list grid-full" id="coachPane"></div>
      </div>
    </div>`;
}

function dashboardFooterHtml() {
  return html`    <div class="footer-note">Built for kanban flow analysis · Data stays ${IS_DESKTOP ? 'on your machine' : 'in your browser'} · Last dataset auto-restored on reload</div>`;
}

// Reads every saved preference back onto state and the freshly built controls. The reads sit in
// independent try/catch groups (breakdown lens; SLE confidence with distribution percentiles;
// Coach view with Coach guide; layout; active tab), so a failing read costs only its own group.
function restoreSavedView() {
  // Restore persisted breakdown lens. Same pattern as activeTab; tolerant of
  // missing storage. Sync the toggle buttons + legend chrome to the restored
  // value before refresh() runs so the first paint already reflects the user's
  // last selection.
  try {
    const storedBd = localStorage.getItem('flowDash.breakdownBy');
    if (storedBd === 'none' || storedBd === 'type' || storedBd === 'label') {
      state.breakdownBy = storedBd;
    }
  } catch (e) { /* localStorage unavailable */ }
  // SLE confidence + distribution percentile visibility. Tolerant of
  // malformed JSON / unexpected values — anything off-spec falls back to the
  // hard-coded defaults already on state.
  try {
    const storedSle = parseInt(/** @type {string} */ (localStorage.getItem('flowDash.sleConfidence')));
    if ([70, 85, 95, 98].includes(storedSle)) state.sleConfidence = /** @type {70|85|95|98} */ (storedSle);
    const storedDist = localStorage.getItem('flowDash.distVisible');
    if (storedDist) {
      const parsed = JSON.parse(storedDist);
      if (parsed && typeof parsed === 'object') {
        ['p50', 'p70', 'p85', 'p95', 'p98'].forEach(k => {
          if (typeof parsed[k] === 'boolean') state.distVisible[k] = parsed[k];
        });
      }
    }
  } catch (e) { /* SLE / distribution persistence is best-effort */ }
  // Persisted Coach preferences. ONE try/catch, unlike the split blocks either
  // side: neither read parses, so no stored value can throw and take out its sibling —
  // only getItem itself can, and that fails both alike. Cross-key isolation comes from
  // the two independent allowlist checks, not from the try shape: an unrecognised value
  // simply leaves the hard-coded default on state, so a poisoned key can never blank
  // the Coach pane or disturb its sibling.
  try {
    const storedCoachView = localStorage.getItem('flowDash.coachView');
    if (storedCoachView === 'findings' || storedCoachView === 'guides') state.coachView = storedCoachView;
    // COACH_GUIDE_IDS.has(), never COACH_GUIDES[stored] — an own-key lookup is what
    // stops a persisted '__proto__' resolving through Object.prototype.
    const storedCoachGuide = localStorage.getItem('flowDash.coachGuideSel');
    if (COACH_GUIDE_IDS.has(/** @type {string} */ (storedCoachGuide))) state.coachGuideSel = storedCoachGuide;
  } catch (e) { /* localStorage unavailable */ }
  // Light dashboard personalization — its OWN try/catch so a malformed
  // sibling pref (a corrupt flowDash.distVisible above) can't abort the layout
  // read and silently reset a valid personalized layout. Only adopt a saved
  // layout that parses AND matches the expected shape (version + clusterOrder/
  // tileOrder/hidden all present); anything malformed or from a future version
  // falls back to the canonical default already on state.
  try {
    const storedLayout = localStorage.getItem('flowDash.layout');
    if (storedLayout) {
      const parsed = JSON.parse(storedLayout);
      if (parsed && parsed.version === DEFAULT_LAYOUT.version && Array.isArray(parsed.clusterOrder)
          && parsed.tileOrder && typeof parsed.tileOrder === 'object' && Array.isArray(parsed.hidden)) {
        // Paired tiles hide and restore as a unit (TILE_PAIRS). The interface can no
        // longer hide one half, but a layout SAVED before that rule can hold one,
        // and a lone strip has markers with no toggle row. Normalise on read so the half-hidden state
        // cannot survive a reload. Hiding the partner rather than restoring it keeps the
        // user's own choice; the tray offers both back in one click.
        parsed.hidden = normalizeHiddenPairs(parsed.hidden);
        state.layout = parsed;
      }
    }
  } catch (e) { /* layout persistence is best-effort */ }
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#breakdownToggle button')).forEach(b => {
    const on = b.dataset.bd === state.breakdownBy;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  updateBreakdownLegend();
}

// Restore the persisted active tab (defaults to 'now').
// Skip the localStorage read during a snapshot restore: loadSnapshot has already
// put the snapshot's captured tab on state, and renderDashboard runs synchronously
// mid-restore — reading localStorage here would clobber it with the last-clicked
// tab. (The snapshot owns activeTab; breakdownBy is NOT captured by
// snapshots, so it legitimately keeps coming from localStorage.)
function readStoredTab() {
  if (state.snapshotRestoreInProgress) return;
  try {
    const stored = localStorage.getItem('flowDash.activeTab');
    if (tabIds().has(/** @type {string} */ (stored))) {
      state.activeTab = stored;
    }
  } catch (e) { /* localStorage unavailable */ }
}

function renderDashboard() {
  if (document.querySelector('#detailPanel .engineering-inspector')) closeItemDetail();
  closeBreakdownMenu();
  state._headlineDetail = null;
  /** @type {HTMLElement} */ (document.getElementById('emptyState')).style.display = 'none';
  /** @type {HTMLElement} */ (document.getElementById('viewmodeStrip')).style.display = 'flex';
  document.body.classList.add('has-data');
  // The hosted demo's header chip, which no other build has.
  const sampleChip = document.getElementById('sampleChip');
  if (sampleChip) sampleChip.hidden = state.sampleWeeks === null;
  const container = /** @type {HTMLElement} */ (document.getElementById('dashboardContent'));
  container.style.display = 'block';
  // The phone lens lives inside the drawer, which is about to be destroyed by the
  // innerHTML rewrite below. Reclaim it into the strip first or it is lost with the
  // markup — syncPhoneContentPriority puts it back once the new drawer exists.
  restorePhoneBreakdownLens();
  // The banner slot <div>s are generated from the ADVISORIES table (16z-advisory-registry.js),
  // in table order — the single source, so adding an advisory needs no hand-synced slot
  // here. Every entry with a slotId gets one slot; the order IS the DOM stacking order (pinned by
  // advisory-registry-contract.spec.ts). board-disclosure carries a slotId purely for this.
  const advisorySlots = ADVISORIES.filter(a => a.slotId).map((a, i) => html`${i ? '\n    ' : ''}<div id="${a.slotId}"></div>`);
  setHtml(container, html`
${dashboardPriorityHtml(advisorySlots)}

${filtersDrawerHtml()}

${headlineRowHtml()}

${nowTabHtml()}

${riskTabHtml()}

${forecastTabHtml()}

${coachTabHtml()}

${dashboardFooterHtml()}
  `);
  // The viewport and the page scrollbar resize the strip without re-rendering it, so the strip re-paginates itself.
  // A replaced strip reports once after it is detached, which isConnected skips.
  const strip = /** @type {HTMLElement} */ (document.getElementById('kpiRow'));
  new ResizeObserver(() => { if (strip.isConnected) paginateHeadlineStrip(strip); }).observe(strip);

  buildFilters();
  attachControlListeners();
  // Reflect any non-default state onto the freshly-rebuilt scalar controls
  // (completion rule, date inputs, exclude-tasks, period toggle). On a fresh
  // upload state is at defaults so this is a no-op that matches the markup; on a
  // snapshot restore it's what stops the controls from showing stale defaults.
  syncControlsFromState();
  // Reflect the "How this was computed" fold's open/closed state onto the fresh
  // markup BEFORE applyActiveTab()/refresh() run below — a re-render (e.g. a
  // snapshot restore) that finds it open must show its evidence charts full-size
  // on the Forecast tab's first build, not zero-size (see applyMCEvidenceOpen).
  applyMCEvidenceOpen();
  restoreSavedView();
  readStoredTab();
  applyActiveTab();
  // applyActiveTab() above already calls refresh() when data is loaded (which it
  // always is here — every caller sets state.rows before renderDashboard()) — a
  // second unconditional refresh() here would duplicate a full re-render on every
  // dataset load. The Usage tab refreshes nothing, so a board loaded under it counts
  // its Coach findings here, for the Coach tab's badge.
  if (state.activeTab === 'usage') {
    applyFilters();
    renderCoachBadge();
  }
}

// Persists state.layout (light dashboard personalization) to localStorage.
// Called from 25-init.js after the customise-mode hide/restore/reset handlers
// mutate state.layout (and the reorder handlers too).
function persistLayout() {
  try { localStorage.setItem('flowDash.layout', JSON.stringify(state.layout)); } catch (e) { /* persistence is best-effort */ }
}

// .tab-strip is a PERSISTENT shell node (inside #viewmodeStrip, outside
// #dashboardContent, never rebuilt by renderDashboard's innerHTML rewrite), so init
// attaches its click listeners once, after the Usage tab, where there is one, joins the strip.
function wireTabStrip() {
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.tab-strip button')).forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = /** @type {string} */ (btn.dataset.tab);
      const changed = tab !== state.activeTab;
      switchTab(tab);
      if (changed) window.scrollTo({ top: 0, behavior: 'instant' });
    });
  });
}

// The one place a reader-driven tab switch is set, saved and applied.
/** @param {string} tab */
function switchTab(tab) {
  state.activeTab = tab;
  try { localStorage.setItem('flowDash.activeTab', tab); } catch (e) { /* localStorage unavailable */ }
  applyActiveTab(true);
}

// Apply state.activeTab to the DOM: highlight the right tab button, show the
// right pane, and re-trigger Chart.js's resize on any charts in the newly-visible
// pane (otherwise charts that were display:none during their parent's render
// can have 0-width canvases until something else triggers a resize).
// `byReader` is a tab the reader picked, not one restored or re-applied.
function applyActiveTab(byReader = false) {
  const hasBoard = document.body.classList.contains('has-data');
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.tab-strip button')).forEach(b => {
    const on = b.dataset.tab === state.activeTab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.tab-pane')).forEach(p => {
    p.classList.toggle('active', p.dataset.tabPane === state.activeTab);
  });
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-tab-intro]')).forEach(i => {
    i.classList.toggle('active', i.dataset.tabIntro === state.activeTab);
  });
  // The Usage tab owns the Usage view's lifecycle: showing it reads the usage file, and
  // leaving it releases the read data and keeps the filter choices. With no board the start
  // screen shows instead, and the picked tab waits for the next board.
  if (state.activeTab === 'usage' && hasBoard) {
    if (!state.usage.open) usageActivate(byReader);
    else if (byReader) usageReaderOpened();
    return;
  }
  if (state.usage.open) usageDeactivate(false);
  // If a board is shown, re-run the render path so the newly-visible tab's
  // charts are built (off-tab charts are lazy, so a
  // first switch onto a tab is what mounts its charts; repeat switches morph
  // or no-op via upsertChart). An ejected board keeps its rows but not has-data,
  // and its charts stay unbuilt.
  if (state.rows && state.rows.length > 0 && hasBoard) {
    refresh();
    return;
  }
  // No data yet — just resize whatever charts exist, deferred to the next
  // frame so the pane's display:block has applied by the time Chart.js
  // measures the container.
  requestAnimationFrame(() => {
    Object.values(state.charts).forEach(c => {
      try { /** @type {MountedChart} */ (c).resize(); } catch (e) { /* destroyed chart — ignore */ }
    });
  });
}

// Reflect state.mcEvidenceOpen onto the "How this was computed" fold: the body's
// `hidden` attribute and the toggle's aria-expanded, which turns the chevron in CSS. Called
// after every renderDashboard() rebuild (fresh markup always starts closed) and
// from the toggle's own click handler. The sampling strip + histogram canvases
// inside the fold body sit at zero size while `hidden`; the toggle's click sizes
// them through playChartRise, and Chart.js's own ResizeObserver covers a rebuild.
function applyMCEvidenceOpen() {
  const body = document.getElementById('mcEvidenceBody');
  const toggle = document.getElementById('mcEvidenceToggle');
  if (!body || !toggle) return;
  const open = !!state.mcEvidenceOpen;
  body.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}

// A list longer than this gets a search field; a shorter one is quick to scan.
const FILTER_SEARCH_MIN_OPTIONS = 8;

function buildFilters() {
  const grid = /** @type {HTMLElement} */ (document.getElementById('filtersGrid'));
  grid.innerHTML = '';
  state.filterableCols.forEach(fcol => {
    const wrap = document.createElement('div');
    wrap.className = 'filter';
    // Reflect state.filters (not always-checked): on a fresh upload every value is
    // selected (beginNewDataset seeds the full Set), but a snapshot restore
    // narrows state.filters, and re-running buildFilters must show that narrowing —
    // otherwise the checkboxes claim "all selected" while the metrics use a subset.
    const sel = state.filters[fcol.key];
    const nounLower = fcol.label.toLowerCase();
    const searchable = fcol.values.length > FILTER_SEARCH_MIN_OPTIONS;
    setHtml(wrap, html`
      <label>${fcol.label}</label>
      <div class="multi-select" data-col="${fcol.key}">
        ${searchable ? html`<input type="search" class="multi-select-search" autocomplete="off" aria-label="Search ${nounLower}" placeholder="Search ${nounLower}">` : ''}
        <div class="multi-select-actions">
          <button type="button" class="linklike" data-action="all">All</button>
          <button type="button" class="linklike" data-action="none">None</button>
        </div>
        ${searchable ? html`<div class="multi-select-nomatch" role="status" hidden></div>` : ''}
        ${fcol.values.map((v, i) => html`
          <div class="multi-select-option">
            <input type="checkbox" id="f-${fcol.key}-${i}" value="${v}"${(!sel || sel.has(v)) ? ' checked' : ''}>
            <label for="f-${fcol.key}-${i}">${v}</label>
          </div>
        `)}
      </div>
    `);
    grid.appendChild(wrap);

    /** @type {NodeListOf<HTMLInputElement>} */ (wrap.querySelectorAll('input[type="checkbox"]')).forEach(cb => {
      cb.addEventListener('change', () => {
        const sel = state.filters[fcol.key];
        if (cb.checked) sel.add(cb.value);
        else sel.delete(cb.value);
        refresh();
      });
    });
    // Typing only hides rows; state.filters changes when a checkbox does, never on a keystroke.
    const search = /** @type {HTMLInputElement|null} */ (wrap.querySelector('.multi-select-search'));
    if (search) {
      const noMatch = /** @type {HTMLElement} */ (wrap.querySelector('.multi-select-nomatch'));
      search.addEventListener('input', () => {
        const query = search.value.trim();
        const needle = query.toLowerCase();
        let shown = 0;
        /** @type {NodeListOf<HTMLElement>} */ (wrap.querySelectorAll('.multi-select-option')).forEach(row => {
          row.hidden = !/** @type {string} */ (/** @type {HTMLElement} */ (row.querySelector('label')).textContent).toLowerCase().includes(needle);
          if (!row.hidden) shown++;
        });
        noMatch.hidden = shown > 0;
        noMatch.textContent = shown > 0 ? '' : `No ${nounLower} match "${query}"`;
      });
    }
    /** @type {NodeListOf<HTMLElement>} */ (wrap.querySelectorAll('button[data-action]')).forEach(btn => {
      btn.addEventListener('click', () => {
        const checks = /** @type {HTMLInputElement[]} */ ([...wrap.querySelectorAll('input[type="checkbox"]')]);
        const all = btn.dataset.action === 'all';
        const visible = checks.filter(c => !/** @type {HTMLElement} */ (c.closest('.multi-select-option')).hidden);
        visible.forEach(c => { c.checked = all; });
        if (visible.length === checks.length) {
          state.filters[fcol.key] = new Set(all ? fcol.values : []);
        } else {
          // A search is hiding rows: All/None act on the rows still shown.
          const set = state.filters[fcol.key];
          visible.forEach(c => { if (all) set.add(c.value); else set.delete(c.value); });
        }
        refresh();
      });
    });
  });
}

// Format a Date as a YYYY-MM-DD string for an <input type="date">. Both date
// bounds are anchored in LOCAL time — `from` = new Date('YYYY-MM-DDT00:00:00')
// (local start-of-day), `to` = new Date('YYYY-MM-DDT23:59:59.999') (local
// end-of-day) — so both read back with local calendar parts. (Reading back via
// toISOString() would shift the day in non-UTC zones, mislabelling the window.)
/** @param {Date} d */
function localDateInputValue(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Push the current `state` settings back onto the Filters & Settings controls.
// renderDashboard() rebuilds those controls as static HTML at their defaults
// (completion rule = Status Category = Done, blank dates, exclude-tasks checked,
// period = Week), so any path that puts NON-default values on `state` BEFORE the
// render — snapshot restore is the live one — would leave the visible controls
// lying about the scope that produced the numbers (and a subsequent edit would
// then re-apply the wrong baseline). Call this after the controls are (re)built.
// Filter checkboxes are handled separately by buildFilters() honouring
// state.filters; this covers the scalar controls.
function syncControlsFromState() {
  const completionRule = /** @type {HTMLSelectElement|null} */ (document.getElementById('completionRule'));
  if (completionRule) completionRule.value = /** @type {string} */ (state.completionRule);
  const abandonedRule = /** @type {HTMLSelectElement|null} */ (document.getElementById('abandonedRule'));
  if (abandonedRule) abandonedRule.value = /** @type {string} */ (state.abandonedRule);
  const excludeToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('excludeSubtasksToggle'));
  if (excludeToggle) excludeToggle.checked = state.childSplitExclusion !== 'none';
  const excludeContainersToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('excludeContainersToggle'));
  if (excludeContainersToggle) excludeContainersToggle.checked = /** @type {boolean} */ (state.excludeContainers);
  const dateFrom = /** @type {HTMLInputElement|null} */ (document.getElementById('dateFrom'));
  if (dateFrom) dateFrom.value = state.dateRange.from ? localDateInputValue(state.dateRange.from) : '';
  const dateTo = /** @type {HTMLInputElement|null} */ (document.getElementById('dateTo'));
  if (dateTo) dateTo.value = state.dateRange.to ? localDateInputValue(state.dateRange.to) : '';
  // Period toggle highlight — scoped to buttons with [data-period] so the theme
  // toggle (which shares the .period-toggle CSS class) is not accidentally reset.
  // (The appearance controls themselves are top-level header-popover chrome now,
  // synced once in initAppearancePanel — not rebuilt, so nothing to sync here.)
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.period-toggle button[data-period]')).forEach(b => {
    const on = b.dataset.period === state.throughputPeriod;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  const movingAverage = document.querySelector('.period-toggle button[data-moving-average]');
  if (movingAverage) {
    movingAverage.classList.toggle('active', state.throughputMovingAverage);
    movingAverage.setAttribute('aria-pressed', String(state.throughputMovingAverage));
  }
}

// The delivered row's line on a GitHub Project, where the Project's own rule replaces the
// picker. Stage names are user-editable, so each is escaped.
function githubDeliveredHelpHtml() {
  const doneNames = state.workflowDefinition.stages.filter(s => s.category === 'done').map(s => /** @type {string} */ (s.name).trim() ? /** @type {string} */ (s.name) : '(unnamed)');
  return html`Delivered on this Project: issues closed as completed without a wontfix or invalid label, or open cards in a Done column (currently: ${doneNames.join(', ') || 'none'}), with a completion date on record. Change which columns count as Done in Edit workflow stages.`;
}

// Any stage-mapping change alters the Done columns that line names, so refresh() re-applies it;
// no-op off a GitHub Project.
function renderGithubDeliveredHelp() {
  if (!state.githubProject) return;
  const help = document.getElementById('completionRuleHelp');
  if (help) setHtml(help, githubDeliveredHelpHtml());
}

function attachControlListeners() {
  const completionRuleSel = document.getElementById('completionRule');
  if (completionRuleSel) completionRuleSel.addEventListener('change', e => {
    state.completionRule = /** @type {HTMLSelectElement} */ (e.target).value;
    refresh();
  });
  const abandonedRuleSel = document.getElementById('abandonedRule');
  if (abandonedRuleSel) abandonedRuleSel.addEventListener('change', e => {
    state.abandonedRule = /** @type {HTMLSelectElement} */ (e.target).value;
    refresh();
  });
  /** @type {HTMLElement} */ (document.getElementById('dateFrom')).addEventListener('change', onGlobalDateFromChange);
  /** @type {HTMLElement} */ (document.getElementById('dateTo')).addEventListener('change', onGlobalDateToChange);
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.period-toggle button[data-period]')).forEach(btn => {
    btn.addEventListener('click', () => {
      // No-op when already on this period: guards against re-bucketing on a click
      // of the already-active button (and keeps clicks honest after a restore).
      if (state.throughputPeriod === btn.dataset.period) return;
      /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.period-toggle button[data-period]')).forEach(b => { b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      state.throughputPeriod = btn.dataset.period;
      // Tweaks panel reads the period word into its 'periods' help text; tell
      // it the unit changed so it re-renders with the right word.
      if (window.__tweaksRebuild) window.__tweaksRebuild();
      refresh();
    });
  });
  const movingAverageBtn = document.querySelector('.period-toggle button[data-moving-average]');
  if (movingAverageBtn) movingAverageBtn.addEventListener('click', () => {
    state.throughputMovingAverage = !state.throughputMovingAverage;
    syncControlsFromState();
    refresh();
  });
  // Combined|Split scatter-view toggle — one control per card (Lead +
  // Cycle), both driving the ONE shared state.scatterSplitView. Mirrors the
  // period-toggle idiom above; the class selector spans BOTH cards' toggles so
  // a click on either updates both in lockstep. Visibility is owned by
  // syncScatterViewToggle (18a-cfd.js); the click flips the state and gives
  // immediate pressed-state feedback via the shared setScatterViewButtons
  // (a deferred, unbuilt chart won't re-run its sync on this refresh).
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.scatter-view-toggle button[data-scatterview]')).forEach(btn => {
    btn.addEventListener('click', () => {
      if (state.scatterSplitView === btn.dataset.scatterview) return;
      state.scatterSplitView = /** @type {string} */ (btn.dataset.scatterview);
      setScatterViewButtons(state.scatterSplitView);
      refresh();
    });
  });
  // Per-chart date-window popover. Attaches its listeners once (guarded).
  wireChartDatePopover();
  // Break-down-by toggle (global lens applied across charts). Flip active state,
  // mutate state.breakdownBy, refresh. Persists across reloads via localStorage,
  // and updates the raw-choice menu so the user has a single key for
  // every coloured chart. #breakdownToggle is a PERSISTENT shell node (outside
  // #dashboardContent, never rebuilt by renderDashboard's innerHTML rewrite) —
  // guarded attach-once (mirrors state._cdpWired below) so a second dataset load
  // doesn't stack a duplicate listener on it.
  if (!state._breakdownToggleWired) {
    state._breakdownToggleWired = true;
    /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#breakdownToggle button')).forEach(btn => {
      btn.addEventListener('click', () => {
        /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#breakdownToggle button')).forEach(b => { b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
        state.breakdownBy = /** @type {string} */ (btn.dataset.bd);
        try { localStorage.setItem('flowDash.breakdownBy', state.breakdownBy); } catch (e) {}
        // Reset the MC per-card forecast group: group keys differ between Type
        // and Label breakdowns, so anything we'd remember would be stale.
        // Defaults back to aggregate ('__all'); user can re-pick from the
        // MC card's forecast-for selector.
        resetMCGroup();
        // Type selection is per-dimension (keys differ between Type and Label), so
        // a fresh breakdown choice starts with all groups shown.
        /** @type {Set<string>} */ (state.breakdownHidden).clear();
        updateBreakdownLegend();
        refresh();
        // Personalization: the breakdown lens persists on-device; when the
        // user changes it mid-customise, echo the same "✓ Saved" cue the reorder/
        // hide actions show, so the persistence reads as deliberate (design §5).
        if (state.customising) showSavedCue();
      });
    });
  }
  /** @type {HTMLElement} */ (document.getElementById('excludeSubtasksToggle')).addEventListener('change', e => {
    state.childSplitExclusion = /** @type {HTMLInputElement} */ (e.target).checked ? 'by-level' : 'none';
    refresh();
  });
  /** @type {HTMLElement} */ (document.getElementById('excludeContainersToggle')).addEventListener('change', e => {
    state.excludeContainers = /** @type {HTMLInputElement} */ (e.target).checked;
    refresh();
  });
  // Monte Carlo inputs: tweaking the date or items re-runs the simulation (or
  // hits the result memo when the pool + question are unchanged); the chart
  // morphs in place via upsertChart — bars/markers slide to the new answer.
  // "How many by a date?" — the date is the card's only input now; on change, re-forecast.
  // The horizon (inclusive days to the deadline) is derived inside refreshMonteCarlo.
  // min = today; max mirrors the MC_HORIZON_DAYS forecast horizon the engines enforce.
  // Shared by both MC date inputs (how-many + target-date) so the bound derives once.
  /** @type {(el: HTMLInputElement) => void} */
  const applyMcHorizonBounds = (el) => {
    el.min = localDateInputValue(new Date());
    const horizonMax = startOfDay(new Date());
    horizonMax.setDate(horizonMax.getDate() + MC_HORIZON_DAYS - 1);
    el.max = localDateInputValue(horizonMax);
  };
  const mcHmDate = /** @type {HTMLInputElement|null} */ (document.getElementById('mcHowManyDate'));
  if (mcHmDate) {
    applyMcHorizonBounds(mcHmDate);
    mcHmDate.addEventListener('change', () => {
      trackEvent('forecast_engaged');
      refreshMonteCarlo('howMany');
    });
  }
  // Per-keystroke re-forecasting is wasteful: typing "150" would run three full
  // 10k-trial simulations ("1", "15", "150" are distinct memo keys). Leading+trailing
  // debounce: the first keystroke of a burst re-forecasts immediately (a single
  // change — and the suite's one-dispatch fill()s — stays synchronous); the rest of
  // the burst coalesces into one trailing run with the final value. State isn't
  // parsed here — refreshMonteCarlo reads the box, so the input stays the truth.
  /** @type {number|null} */
  let mcItemsDebounce = null;
  let mcItemsLastRun = 0;
  /** @type {HTMLElement} */ (document.getElementById('mcItems')).addEventListener('input', () => {
    trackEvent('forecast_engaged');
    clearTimeout(/** @type {number|undefined} */ (/** @type {unknown} */ (mcItemsDebounce)));
    if (Date.now() - mcItemsLastRun > 300) {
      mcItemsLastRun = Date.now();
      refreshMonteCarlo('when');
    } else {
      mcItemsDebounce = setTimeout(() => { mcItemsLastRun = Date.now(); refreshMonteCarlo('when'); }, 300);
    }
  });
  // Target-date probability: recompute the When forecast on a new deadline.
  // The result memo makes this a pure re-render — the deadline only moves the
  // marker/readout, which derive from the cached samples.
  // min/max mirror mcHmDate above — the horizon the underlying sim enforces either way.
  const mcTargetDate = /** @type {HTMLInputElement|null} */ (document.getElementById('mcTargetDate'));
  if (mcTargetDate) {
    applyMcHorizonBounds(mcTargetDate);
    mcTargetDate.addEventListener('change', () => {
      trackEvent('forecast_engaged');
      refreshMonteCarlo('when');
    });
  }
  // What-if pace multiplier (AA's Scale-Throughput-By-X). Clamped to the input's
  // bounds; 1 = off. Re-runs both forecasts and refreshes the basis subtitle's
  // disclosure. Session-only state — reset on every new dataset.
  document.getElementById('mcWhatifScale')?.addEventListener('input', onMCWhatifInput);
  // Split-rate range (FocusedObjective-style): inflates the WHEN backlog per sim.
  // WHEN-only — it never touches how-many or the basis histogram (a scope scenario,
  // not a pace one). A preset <select> (No split / Light 1-2 / Typical 1-3) carries
  // canonical split strings as its option values; MC_SPLIT_PRESETS is the whole
  // select→state converter — a fixed-choice control can't produce a malformed value,
  // so there is no parser and no bad-parse fallback.
  document.getElementById('mcSplitRate')?.addEventListener('change', onMCSplitChange);
  // Forecast-for selector: per-card override on the global Break-down-by lens.
  // Changing the group rebuilds the past-delivery histogram AND both MC sides,
  // because the counts source has changed — the charts morph to the new group.
  /** @type {HTMLElement} */ (document.getElementById('mcForecastGroupSelect')).addEventListener('change', onMCGroupChange);
  // Sprint-length selector: only the sprint-commitment strip's horizon changes
  // (weeks * 7 calendar days) — the how-many/when MC sides are untouched, so a
  // targeted 'howMany' refresh (which re-invokes renderMCSprintCommitment) is
  // enough, mirroring the narrower refreshMonteCarlo(side) calls elsewhere.
  document.getElementById('mcSprintLength')?.addEventListener('change', onMCSprintChange);
  // "How this was computed" fold: show/hide only — the sampling strip + histogram
  // canvases live inside, so this never rewrites the fold's innerHTML (the live
  // charts would be torn out from under upsertChart's morph).
  document.getElementById('mcEvidenceToggle')?.addEventListener('click', () => {
    state.mcEvidenceOpen = !state.mcEvidenceOpen;
    applyMCEvidenceOpen();
    if (state.mcEvidenceOpen) ['mcThroughputStrip', 'throughputHist'].forEach(playChartRise);
  });
  // MC sampling-basis brush controls: the keyboard-operable presets + reset that
  // sit alongside the drag (the drag is the primary control; these are the a11y
  // path AND the deterministic test handles). data-mc-window is a day-count.
  // forecast_engaged for presets AND the drag fires in commitMCBrush — the one
  // seam both routes commit through — so neither needs its own hook here.
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.mc-sampling-preset')).forEach(btn => {
    btn.addEventListener('click', () => applyMCSamplingPreset(Number(btn.dataset.mcWindow)));
  });
  document.getElementById('mcSamplingReset')?.addEventListener('click', () => {
    // Mirror resetMCSamplingWindow's own no-op guard: a Reset click with no window
    // set changes nothing, so it isn't engagement.
    if (state.mcSamplingWindow) trackEvent('forecast_engaged');
    resetMCSamplingWindow();
  });
  // Canonicalize on commit: the live 'input' handler above clamps STATE without
  // fighting mid-typing; once the user commits (blur/Enter) the box must show the
  // effective multiplier — never one number on the control and another in the
  // simulation/disclosures.
  document.getElementById('mcWhatifScale')?.addEventListener('change', e => {
    /** @type {HTMLInputElement} */ (e.target).value = String(mcWhatifScale());
  });
  // Drawer-internal buttons live inside #controlsCollapsible, which renderDashboard
  // rebuilds — so (re)wire them here, alongside the other controls.
  document.getElementById('filtersClose')?.addEventListener('click', () => {
    closeFiltersDrawer();
    document.getElementById('filtersToggle')?.focus();
  });
  document.getElementById('resetFiltersBtn')?.addEventListener('click', resetFilters);
  document.getElementById('editStagesBtn')?.addEventListener('click', openStageEditorModal);
  document.getElementById('sourceRefreshBtn')?.addEventListener('click', () => {
    closeFiltersDrawer();
    document.getElementById('filtersToggle')?.focus();
    liveRefreshBoard();
  });
  document.getElementById('sourceChangeBtn')?.addEventListener('click', () => {
    if (liveEjectRefused(loadedLiveSource())) return;   // a read is in flight: keep the drawer open, focus stays on this button
    closeFiltersDrawer();
    ejectLoadedDataset();
  });
  document.getElementById('sourceDeleteSavedBtn')?.addEventListener('click', () => {
    if (liveEjectRefused(loadedLiveSource())) return;   // a read is in flight: keep the drawer open, focus stays on this button
    closeFiltersDrawer();
    liveDeleteSavedPull(/** @type {LiveSavedPullShown} */ (liveSavedPullOnScreen()).id);
  });
  document.getElementById('sourceLabelTypesBtn')?.addEventListener('click', openGithubLabelMapping);
  // The stage editor (#overrideGrid) lives in a modal and is populated on open
  // (openStageEditorModal), not rendered inline on every dashboard render.
  // The appearance controls are wired once in
  // initAppearancePanel, since that markup is top-level and never rebuilt.
}
