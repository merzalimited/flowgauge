// ── USAGE VIEW — the usage file as figures for a picked range, desktop only ────────────
// A section of <main> beside #emptyState and #dashboardContent, built the first time the desktop's
// Usage tab is shown, so the web build, which has no Usage tab, never carries it. body.usage-open
// hides the other two and the view strip's controls beside the tabs (04b-usage.css), and the view never
// goes through refresh(). Every showing asks the store for its extent through usage_extent, then for the
// selection's figures through usage_summary, and each later change of selection asks usage_summary once.
// Leaving the tab drops the extent and summary, the branch lists, the open session and Cost trend day,
// the selected plot point, the pull request read and table rows and the repository flow, and keeps the
// filter choices; a scope reset (a dataset load, or the return to the start screen) also drops the
// runtime, repository and branch filters with the Branch search, the work-item start type, the pull
// request search and the Compare pick. state.usage always keeps the session's range, cost trend period,
// Turns chart metric and pull request sort, the read and summary sequences and last refresh failure,
// and the pull request load generation and active read. With Compare
// on, a Before (comparison period) and After (picked range) table follows the tiles. A file string
// reaches the DOM through html`` or textContent. Its charts are not in CHART_DESCRIPTORS: they
// build eagerly through upsertChart, carry data-export-exclude so a loaded board's Export never lists
// them, and are destroyed whenever their canvases leave. Below the figures, built once with the
// view, sit Claude Code's telemetry settings to copy (Flowgauge never writes them) and the telemetry
// listener's line, which polls usage_telemetry_status only while the view is open.

// A read answers `busy` at once while a refresh holds the file, so usageAskWhileBusy asks again every
// USAGE_WAIT_POLL_MS and gives up after USAGE_WAIT_POLLS pauses: a count, never a clock, so a suspended machine ends no wait early.
const USAGE_WAITING = 'The usage file is still updating. The figures will load here by themselves when it finishes. You can switch to another tab and come back.';
const USAGE_WAIT_DONE = 'The usage file finished updating.';
const USAGE_WAIT_TOO_LONG = 'The usage file is still updating after 5 minutes. Try again to keep waiting, or switch to another tab and come back later.';
const USAGE_WAIT_POLL_MS = 2000;
const USAGE_WAIT_POLLS = 150;
const USAGE_PR_AUTO_KEY = 'flowDash.usagePrAutoRefresh';

/** @param {string} msg @param {boolean} isError */
function usageSetViewStatus(msg, isError) {
  const el = /** @type {HTMLElement} */ (document.getElementById('usageViewStatus'));
  el.textContent = msg;
  el.classList.toggle('live-connect-error', isError);
}

// The figure areas a summary repaints; the status line beside them stays outside, so it is still announced.
const USAGE_RESULTS = '#usageViewFigures, #usageTakeaway, #usageTokenFlow, #usageDaily, #usageAllowance, #usageCostTrend, #usageRepositoryCard, #usagePrCostCard, #usageActivityTop, #usageSessionCard, #usageViewBreakdowns';

// Marks the figures as being replaced while a summary is on its way, and unmarks them once it lands or the figures go.
/** @param {boolean} busy */
function usageSetBusy(busy) {
  for (const area of document.querySelectorAll(USAGE_RESULTS)) {
    if (busy) area.setAttribute('aria-busy', 'true');
    else area.removeAttribute('aria-busy');
  }
}

function usageDestroyCharts() {
  for (const name of USAGE_CHARTS) destroyChart(name);
  delete chartRenderPayload.usagePrCostScatter;
  delete chartRenderPayload.usagePrCycleScatter;
}

// Counts the summary paints, so a section still waiting from an earlier paint knows a newer paint or a clear replaced it.
let usagePaintSeq = 0;

// Drops the sections still waiting to paint and the view's busy mark, which only a progressive mount holds.
function usageDropPendingSections() {
  usagePaintSeq++;
  /** @type {HTMLElement} */ (document.getElementById('usageView')).removeAttribute('aria-busy');
}

// Shows one sub-view: the pick is `data-subview` on `#usageView`, which the stylesheet reads to hide the other sub-views'
// sections, and it is kept in state. Nothing repaints and nothing is requested.
/** @param {UsageState['subview']} name */
function usagePickSubview(name) {
  state.usage.subview = name;
  /** @type {HTMLElement} */ (document.getElementById('usageView')).dataset.subview = name;
  usageSyncSwitch('usageSubviews', name, true);
  // A chart drawn while its sub-view was hidden keeps a 0×0 canvas until Chart.js's resize observer runs, a frame or more
  // later; sizing the shown charts here lays them out with the switch, so nothing grows under the pointer afterwards.
  for (const chartName of USAGE_CHARTS) {
    const chart = state.charts[chartName];
    if (chart?.canvas.parentElement?.clientWidth) chart.resize();
  }
}

// Picks the Tool filter from a pill, a Token flow tool or flow, or the Filtered badge, and marks its pill; resolves as
// renderUsageView does, so a focus move can wait for the paint.
/** @param {UsageRuntimeFilter} runtime */
function usagePickTool(runtime) {
  state.usage.repositoryFlow = null;
  state.usage.runtime = runtime;
  const runtimes = usageRuntimeNames(/** @type {UsageExtent} */ (state.usage.extent));
  usageSyncSwitch('usageToolPills', String(runtime === USAGE_FILTER_ALL ? 0 : runtimes.indexOf(runtime) + 1), true);
  return renderUsageView();
}

// Drops every figure the view mounted, its charts and any section still waiting to paint, and hides Pause tracking and
// Export with their status, so a notice or failure shows no stale counts and offers no export; Delete stays in reach.
function usageClearFigures() {
  usageDropPendingSections();
  usageSetBusy(false);
  const restorePlotFocus = usageDismissWorkItemCycleCost();
  state.usage.costDay = null;
  state.usage.workItemCycleCostKey = null;
  usageDestroyCharts();
  /** @type {HTMLElement} */ (document.getElementById('usageView')).removeAttribute('data-subview');
  state.usage.repositoryFlow = null;
  state.usage.tokenFlowPainted = null;
  const flow = /** @type {HTMLElement} */ (document.getElementById('usageRepositoryFlow'));
  const tokenFlow = /** @type {HTMLElement} */ (document.getElementById('usageTokenFlow'));
  if (state.usage.open && (flow.contains(document.activeElement) || tokenFlow.contains(document.activeElement) || document.activeElement?.id === 'usageWorkItemStartType')) {
    /** @type {HTMLElement} */ (document.getElementById('usageViewTitle')).focus();
  }
  /** @type {HTMLElement} */ (document.getElementById('usageRepositoryCard')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usagePrCostCard')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usagePrCostResult')).onclick = null;
  /** @type {HTMLElement} */ (document.getElementById('usageSessionCard')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usageDataActions')).hidden = true;
  usageSetDataStatus('', false);
  for (const id of ['usageViewContent', 'usageTakeaway', 'usageTokenFlow', 'usageDaily', 'usageAllowance', 'usageCostTrend', 'usageRepositoryResult', 'usageRepositoryWork', 'usageRepositoryFlow', 'usageRepositoryTables', 'usageRepositoryUnmatched', 'usagePrCostResult', 'usageSessionResult', 'usageActivityTop', 'usageViewBreakdowns', 'usageDataQuality']) {
    /** @type {HTMLElement} */ (document.getElementById(id)).replaceChildren();
  }
  if (restorePlotFocus && state.usage.open) usageRestoreWorkItemCycleCostFocus();
  return restorePlotFocus;
}

// The status line with the buttons that are its next action; `actions` are [label, onClick] pairs.
// A button about to be removed hands its focus to the title, never to the page body.
/** @param {string} msg @param {boolean} isError @param {[string, () => unknown][]} [actions] */
function usageShowNotice(msg, isError, actions = []) {
  usageSetViewStatus(msg, isError);
  const content = /** @type {HTMLElement} */ (document.getElementById('usageViewContent'));
  if (content.contains(document.activeElement) || document.getElementById('usagePrCostCard')?.contains(document.activeElement)
    || document.querySelector('[data-usage-pr-cost-context]')?.contains(document.activeElement)) {
    document.getElementById('usageViewTitle')?.focus();
  }
  usageClearFigures();
  if (!actions.length) return;
  const row = document.createElement('div');
  row.className = 'usage-view-actions';
  for (const [label, onClick] of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-ghost snapshot-btn';
    button.textContent = label;
    button.addEventListener('click', onClick);
    row.append(button);
  }
  content.append(row);
}

// The kinds whose only remedy is a Regenerate: the file is moved aside by hand first, as the wording says.
const USAGE_UNREADABLE_KINDS = /** @type {ReadonlySet<unknown>} */ (new Set(['usage-file-corrupt', 'usage-file-schema', 'usage-store-corrupt', 'usage-store-schema', 'usage-migration-mismatch']));

// Every way the view can hold no Turns but the empty file. `failure` is a usage_extent, usage_summary or
// usage_regenerate rejection, or `{kind: 'unavailable'}` for a null answer. The file is never partly shown:
// Rust refuses a file with one unreadable row on its next regenerate too.
/** @param {unknown} failure @param {boolean} afterRegenerate */
function usageShowFailure(failure, afterRegenerate) {
  Object.assign(state.usage, { extent: null, summary: null, summaryKey: '', unreadable: failure });
  const kind = /** @type {LiveFailure|null|undefined} */ (failure)?.kind;
  /** @type {[string, () => unknown]} */
  const regenerate = ['Regenerate usage file', usageViewRegenerate];
  if (kind === 'unavailable') return usageShowNotice(USAGE_UNAVAILABLE, false);
  if (kind === 'no-usage-file') return usageShowNotice('There is no usage file yet. Nothing is read until you press Regenerate.', false, [regenerate]);
  const field = 'in the Claude Code or Codex folder field of the Usage panel on the start screen';
  const msg = liveFailureText(afterRegenerate ? usageErrorWording(field) : usageReadWording(field), failure);
  if (afterRegenerate || USAGE_UNREADABLE_KINDS.has(kind)) return usageShowNotice(msg, true, [regenerate]);
  return usageShowNotice(kind === 'busy' ? USAGE_WAIT_TOO_LONG : msg, true, [['Try again', usageLoad]]);
}

// A read or regenerate takes the next id; its answer is painted only while the view is open and no
// later read or regenerate has begun. The read replaces the figures, so dropping a pull request read still under way
// and the pages of its long lists repaints nothing; a settled pull request read stays for the new figures.
function usageBeginRead() {
  const { status } = state.usage.pullRequests;
  if (status === 'loading' || status === 'updating') usageResetPullRequests();
  usageResetPages();
  return ++state.usage.readSeq;
}

/** @param {number} id */
function usageReadIsCurrent(id) {
  return state.usage.open && state.usage.readSeq === id;
}

// Regenerate from the view: the panel is painted as for its own button, then the file is read again.
async function usageViewRegenerate() {
  const id = usageBeginRead();
  usageShowNotice('Regenerating the usage file…', false);
  const outcome = await usageRegenerate(false);
  if (!usageReadIsCurrent(id)) return;
  if ('unavailable' in outcome) return usageShowFailure({ kind: 'unavailable' }, true);
  if ('error' in outcome) return usageShowFailure(outcome.error, true);
  const message = usageAllowanceSkippedMessage(outcome.status.allowanceSkipped);
  if (!message) return usageLoad();
  const reloading = usageLoad();
  const loadId = state.usage.readSeq;
  await reloading;
  if (!usageReadIsCurrent(loadId) || !state.usage.extent) return;
  const status = /** @type {HTMLElement} */ (document.getElementById('usageViewStatus'));
  usageSetViewStatus(status.textContent ? `${status.textContent} ${message}` : message, status.classList.contains('live-connect-error'));
}

// The Tool filter's names: every runtime with a Turn or an allowance reading.
/** @param {UsageExtent} extent @returns {string[]} */
function usageRuntimeNames(extent) {
  return [...new Set([...extent.runtimes, ...extent.allowanceByRuntime.map(([runtime]) => runtime)])].sort();
}

// The Repository filter's names, with null for Unattributed last when a Turn names no repository.
/** @param {UsageExtent} extent @returns {(string|null)[]} */
function usageRepositoryNames(extent) {
  return extent.unattributedRepository ? [...extent.repositories, null] : extent.repositories;
}

// A Tool or Repository pick the store no longer holds goes back to All before the summary is asked for.
/** @param {UsageExtent} extent */
function usageKeepFilters(extent) {
  if (!(/** @type {UsageFilter[]} */ (usageRuntimeNames(extent))).includes(state.usage.runtime)) state.usage.runtime = USAGE_FILTER_ALL;
  if (!(/** @type {UsageFilter[]} */ (usageRepositoryNames(extent))).includes(state.usage.repo)) state.usage.repo = USAGE_FILTER_ALL;
}

// Once per board, Usage opens on the loaded board's one repository when the usage file records it, and on All
// repositories for a board with none or several.
/** @param {UsageExtent} extent */
function usageSeedRepository(extent) {
  state.usage.repoSeeded = true;
  const members = githubEngineeringMembers(state);
  const name = members.length === 1 ? `github.com/${members[0].nameWithOwner.toLowerCase()}` : null;
  const matches = name === null ? [] : extent.repositories.filter(recorded => recorded.toLowerCase() === name);
  state.usage.repo = matches.length === 1 ? matches[0] : USAGE_FILTER_ALL;
}

// A filter select: the All option, which has no value, then `names`, each shown as `label(name)`. A
// name is file text and may equal the All option's label or another name's, so the pick is set and
// read by position.
/** @param {HTMLSelectElement} select @param {(string|null)[]} names @param {string} allLabel @param {UsageFilter} picked @param {(name: string) => string} [label] */
function usageFillFilter(select, names, allLabel, picked, label = (name) => name) {
  setHtml(select, html`<option>${allLabel}</option>${names.map((name) => html`<option value="${name === null ? '' : name}">${name === null ? 'Unattributed' : label(name)}</option>`)}`);
  select.selectedIndex = picked === USAGE_FILTER_ALL ? 0 : names.indexOf(picked) + 1;
}

/** @param {HTMLSelectElement} select @param {UsageFilter[]} names @returns {UsageFilter} */
function usageFilterPick(select, names) {
  return select.selectedIndex === 0 ? USAGE_FILTER_ALL : names[select.selectedIndex - 1];
}

// The branch list holds the branches with usage in the picked range, Tool and repository, as the summary the
// figures paint from lists them, so it cannot disagree with the figures. The summary lists the first page and each
// Show more appends the next to the same list.
/** @param {UsageSummary['branches']} branches */
function usageFillBranches(branches) {
  state.usage.branchChoices = branches.items;
  usagePaintBranchOptions();
}

// The branches the search matches, with the pick kept in whatever the search excludes. With every branch loaded the
// search runs here; otherwise usage_page answers every match, branchSearchPage holds the answer for its search and,
// until it arrives, only the pick is listed. A pick the selection holds no usage for is labelled so. The pick changes
// only through the select's own change event; typing narrows the list and never moves it. `branchShown` is the list
// the select's picks index.
function usagePaintBranchOptions() {
  const { branch, branchChoices, branchSearch, branchSearchPage } = state.usage;
  const listed = /** @type {UsageSummary} */ (state.usage.summary).branches;
  const query = branchSearch.trim().toLowerCase();
  const local = branchChoices.length === listed.total;
  const search = local ? '' : query;
  const narrowed = query && local ? branchChoices.filter((name) => name.toLowerCase().includes(query)) : null;
  const found = narrowed ? { items: narrowed, total: narrowed.length }
    : !search ? { items: branchChoices, total: listed.total }
      : branchSearchPage?.search === search ? branchSearchPage : null;
  const matches = found?.items ?? [];
  const picked = branch !== USAGE_FILTER_ALL;
  const shown = picked && !matches.includes(/** @type {string} */ (branch)) ? [...matches, /** @type {string} */ (branch)].sort() : matches;
  state.usage.branchShown = shown;
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('usageBranch'));
  usageFillFilter(select, shown, 'All branches', branch,
    (name) => picked && name === branch && listed.pickedHasUsage === false ? `${name} (no usage in this selection)` : name);
  const status = /** @type {HTMLElement} */ (document.getElementById('usageBranchStatus'));
  status.textContent = !query || !found ? ''
    : found.total ? `${found.total} of ${listed.total} branches`
      : 'No branch matches this search. Clear it to see the full list.';
  /** @param {number} offset */
  const ask = (offset) => usageAskPage('branches', { kind: 'branches', search }, offset, (page, focus) => {
    const items = /** @type {string[]} */ (page.items);
    if (!search) /** @type {UsageSummary} */ (state.usage.summary).branches.items.push(...items);
    else if (offset) /** @type {NonNullable<UsageState['branchSearchPage']>} */ (state.usage.branchSearchPage).items.push(...items);
    else state.usage.branchSearchPage = { search, items, total: page.total };
    usagePaintBranchOptions();
    if (focus) select.focus();
  });
  usageMoreControl('branches', status, found && found.items.length, found ? found.total : 0, ask);
  if (!found && !state.usage.pages.has('branches')) ask(0);
}

// The range in force: its pill pressed, or More ranges showing All time or From a date, with From shown only for a date.
function usageSyncRange() {
  const { preset, from } = state.usage.range;
  usageSyncSwitch('usageRangePills', preset, true);
  /** @type {HTMLSelectElement} */ (document.getElementById('usageRangeMore')).value = preset === 'all' || preset === 'from' ? preset : '';
  const input = /** @type {HTMLInputElement} */ (document.getElementById('usageFrom'));
  /** @type {HTMLElement} */ (document.getElementById('usageFromField')).hidden = preset !== 'from';
  input.min = USAGE_FIRST_DATE;
  input.max = usageLocalDate(new Date());
  if (from) input.value = usageLocalDate(from);
}

// The custom period's two dates, shown only for Custom period in a file with Turns.
function usageSyncCompare() {
  const { extent, compare: { mode, from, to } } = state.usage;
  for (const [id, day] of /** @type {[string, Date|null][]} */ ([['usageCompareStart', from], ['usageCompareEnd', to]])) {
    const input = /** @type {HTMLInputElement} */ (document.getElementById(id));
    /** @type {HTMLElement} */ (document.getElementById(`${id}Field`)).hidden = !(/** @type {UsageExtent} */ (extent)).turns || mode !== 'between';
    input.min = USAGE_FIRST_DATE;
    input.max = usageLocalDate(new Date());
    if (day) input.value = usageLocalDate(day);
  }
}

// A date input's YYYY-MM-DD as its local midnight.
/** @param {HTMLInputElement} input */
function usageInputDay(input) {
  const [year, month, day] = input.value.split('-').map(Number);
  return usageLocalDay(year, month - 1, day);
}

// The controls and the frame of the figures, built once per read so a control keeps its focus
// while renderUsageView repaints the figures under it. usageKeepFilters already fitted the picks to the extent.
function usageMountFigures() {
  const extent = /** @type {UsageExtent} */ (state.usage.extent);
  const runtimes = usageRuntimeNames(extent);
  const tools = ['All tools', ...runtimes.map((name) => USAGE_RUNTIME_LABELS.get(name) ?? name)];
  const compareHint = extent.turns
    ? 'Adds an equivalent cost waterfall and a Before and after table. The change lines under the top figures always read the previous period.'
    : 'Compare is unavailable until there are recorded Turns.';
  usageSetViewStatus('', false);
  const content = /** @type {HTMLElement} */ (document.getElementById('usageViewContent'));
  setHtml(content, html`
    ${extent.displayName === null ? '' : html`<p class="usage-view-sub">Usage file for ${extent.displayName}</p>`}
    <div class="usage-view-controls" id="usageViewControls">
      <div class="usage-scope-group usage-scope-fields">
        <div class="mc-input usage-repo-field"><label id="usageRepoLabel" for="usageRepo">Repository</label>
          <button type="button" class="btn btn-ghost usage-repo-trigger" id="usageRepo" aria-labelledby="usageRepoLabel usageRepoName" aria-haspopup="dialog" aria-expanded="false" aria-controls="usageRepoPanel"><span class="usage-repo-name" id="usageRepoName"></span>${icon('chevron-down', 'sm')}</button>
          <div class="usage-repo-panel" id="usageRepoPanel" role="dialog" aria-label="Repositories" hidden></div>
        </div>
        <div class="mc-input"><label for="usageBranch">Branch</label><input type="search" id="usageBranchSearch" aria-label="Search branches" placeholder="Search branches" autocomplete="off"><select id="usageBranch"></select><div id="usageBranchStatus" class="usage-view-sub" role="status" aria-live="polite"></div></div>
        <div class="mc-input"><label for="usageCompare">Compare</label><select id="usageCompare" aria-describedby="usageCompareHint">
          <option value="off">Off</option><option value="previous">Previous period</option><option value="between">Custom period</option>
        </select><div id="usageCompareHint" class="usage-view-sub">${compareHint}</div></div>
        <div class="mc-input" id="usageCompareStartField"><label for="usageCompareStart">Compare start</label><input id="usageCompareStart" type="date"></div>
        <div class="mc-input" id="usageCompareEndField"><label for="usageCompareEnd">Compare end</label><input id="usageCompareEnd" type="date"></div>
      </div>
      <div class="usage-scope-group">
        ${usageSwitch('usageRangePills', 'Range', [['7d', '7d'], ['9d', '9d'], ['30d', '30d']])}
        <div class="mc-input usage-range-more"><select id="usageRangeMore" aria-label="More ranges">
          <option value="">Other ranges</option><option value="all">All time</option><option value="from">From a date</option>
        </select></div>
        <div class="mc-input" id="usageFromField"><label for="usageFrom">From</label><input id="usageFrom" type="date"></div>
        <div class="period-toggle usage-switch" id="usageToolPills" role="group" aria-label="Tool">${tools.map((label, index) => html`<button type="button" data-usage-option="${index}" aria-pressed="false">${label}</button>`)}</div>
      </div>
    </div>
    <div class="usage-subnav" id="usageSubnav">
      ${usageSwitch('usageSubviews', 'Usage view', [['overview', 'Overview'], ['delivery', 'Delivery & PRs'], ['activity', 'Activity & Details']])}
      <div class="usage-subnav-right" id="usageSubnavRight" hidden>
        <span class="usage-pr-freshness" id="usagePrFreshness" hidden></span>
        <button type="button" class="btn btn-ghost" id="usagePrLoad">Refresh pull requests</button>
        <button type="button" class="btn btn-ghost" id="usagePrCancel" hidden>Cancel pull request read</button>
        <label class="usage-pr-auto" id="usagePrAutoField" for="usagePrAuto"><input type="checkbox" id="usagePrAuto"> Refresh pull requests automatically when Usage opens</label>
        <div class="usage-pr-auto-prompt" id="usagePrAutoPrompt" role="group" aria-label="Automatic refresh" hidden>
          <span>Refresh pull requests automatically when Usage opens?</span>
          <button type="button" class="btn btn-primary" id="usagePrAutoOn">Turn on</button>
          <button type="button" class="btn btn-ghost" id="usagePrAutoOff">Not now</button>
        </div>
      </div>
      <div>
        <button type="button" class="btn btn-ghost" id="usagePricingBtn" aria-haspopup="dialog" aria-expanded="false" aria-controls="usagePricingPop">${icon('info', 'sm')}Pricing &amp; data</button>
        <div class="usage-pricing-pop" id="usagePricingPop" role="dialog" aria-label="Pricing and data" hidden>
          <p>${usagePriceDateLine()}</p>
          <button type="button" class="btn btn-ghost" id="usagePricingGo">Go to Data &amp; privacy</button>
        </div>
      </div>
    </div>
    <div id="usageViewFigures"></div>
    `);
  const figures = /** @type {HTMLElement} */ (document.getElementById('usageViewFigures'));
  figures.addEventListener('pointerenter', usagePlaceKpiPopOf, true);
  figures.addEventListener('focusin', usagePlaceKpiPopOf);
  figures.addEventListener('pointerleave', usageResetKpiPop, true);
  figures.addEventListener('focusout', usageResetKpiPop);
  document.addEventListener('keydown', usageDismissKpiPop);
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageDaily')), usageDailyFrame());
  usageBindSwitch('usageDailyMetric', 'dailyMetric', usageRepaintDaily);
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageCostTrend')), usageCostTrendFrame());
  usageBindSwitch('usageCostPeriodSwitch', 'costPeriod', usageRepaintTrends);
  // The sub-nav is rebuilt per mount, so its one listener is too; the held pick is shown again at once.
  /** @type {HTMLElement} */ (document.getElementById('usageSubviews')).addEventListener('click', (event) => {
    const option = /** @type {Element} */ (event.target).closest('button')?.dataset.usageOption;
    if (option && option !== state.usage.subview) usagePickSubview(/** @type {UsageState['subview']} */ (option));
  });
  usagePickSubview(state.usage.subview);
  /** @type {HTMLElement} */ (document.getElementById('usageRepositoryCard')).hidden = false;
  /** @type {HTMLElement} */ (document.getElementById('usagePrCostCard')).hidden = false;
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usagePrCostResult')), html`
    <div id="usagePrCostReadout"></div>
    <div id="usagePrCostKey"><p class="usage-view-sub usage-pr-key" hidden></p>
      <details class="talking-preview" id="usagePrCostList" hidden><summary>View plotted pull requests</summary><ul role="list"></ul></details>
    </div>
    <div class="usage-pr-plots">
      <div><h4 class="card-title">By merge date</h4>
        <div class="usage-pr-plot" id="usagePrCostScatterHost" hidden><div class="chart-wrap">
          <canvas id="usagePrCostScatter" role="img" data-export-exclude></canvas>
          <div class="usage-pr-points"></div>
        </div></div></div>
      <div><h4 class="card-title">Cycle time vs equivalent cost</h4>
        <div class="usage-pr-plot" id="usagePrCycleScatterHost" hidden><div class="chart-wrap">
          <canvas id="usagePrCycleScatter" role="img" data-export-exclude></canvas>
          <div class="usage-pr-points"></div>
        </div></div></div>
    </div>
    <div id="usagePrCostNotes"></div>
    <div id="usagePrInspector" class="usage-pr-inspector" role="region" aria-label="Pull request inspector" hidden>
      <div class="usage-pr-picks" role="group" aria-label="Quick picks"></div>
      <div id="usagePrInspectorBody"></div>
      <p id="usagePrInspectorStatus" class="visually-hidden" aria-live="polite" aria-atomic="true"></p>
    </div>`);
  /** @type {HTMLElement} */ (document.getElementById('usageSessionCard')).hidden = false;
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageActivityTop')), usageActivityTopFrame());
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageViewBreakdowns')), usageBreakdownFrame());
  usageBindSwitch('usageTurnsMetricSwitch', 'turnsMetric', usageRepaintTrends);
  const rangeMore = /** @type {HTMLSelectElement} */ (document.getElementById('usageRangeMore'));
  const from = /** @type {HTMLInputElement} */ (document.getElementById('usageFrom'));
  const repo = /** @type {HTMLButtonElement} */ (document.getElementById('usageRepo'));
  const repoPanel = /** @type {HTMLElement} */ (document.getElementById('usageRepoPanel'));
  const branch = /** @type {HTMLSelectElement} */ (document.getElementById('usageBranch'));
  const branchSearch = /** @type {HTMLInputElement} */ (document.getElementById('usageBranchSearch'));
  const compare = /** @type {HTMLSelectElement} */ (document.getElementById('usageCompare'));
  compare.disabled = !extent.turns;
  compare.value = state.usage.compare.mode;
  usageSyncSwitch('usageToolPills', String(state.usage.runtime === USAGE_FILTER_ALL ? 0 : runtimes.indexOf(state.usage.runtime) + 1), true);
  usagePaintRepoPicker();
  branchSearch.value = state.usage.branchSearch;
  usageSyncRange();
  usageSyncCompare();
  /** @param {string} preset */
  const pickRange = (preset) => {
    state.usage.repositoryFlow = null;
    state.usage.range.preset = /** @type {UsageRange['preset']} */ (preset);
    if (preset === 'from' && !state.usage.range.from) state.usage.range.from = usageRangeBounds('30d', null, new Date()).start;
    usageSyncRange();
    renderUsageView();
  };
  /** @type {HTMLElement} */ (document.getElementById('usageRangePills')).addEventListener('click', (event) => {
    const option = /** @type {Element} */ (event.target).closest('button')?.dataset.usageOption;
    if (option && option !== state.usage.range.preset) pickRange(option);
  });
  // Other ranges names no range: picking it leaves the range in force.
  rangeMore.addEventListener('change', () => (rangeMore.value ? pickRange(rangeMore.value) : usageSyncRange()));
  // A cleared, future or pre-1970 date is not a range: the field goes back to the date in force.
  from.addEventListener('change', () => {
    if (!from.value || from.value > from.max || from.value < from.min) return usageSyncRange();
    state.usage.repositoryFlow = null;
    state.usage.range.from = usageInputDay(from);
    renderUsageView();
  });
  // A first Custom period starts as the previous period, so both dates hold a day.
  compare.addEventListener('change', () => {
    if (compare.disabled) return;
    state.usage.compare.mode = /** @type {UsageState['compare']['mode']} */ (compare.value);
    if (compare.value === 'between' && !state.usage.compare.from) {
      // Compare is enabled only with Turns, so the figures' bounds are days.
      const { start, end } = /** @type {{start: Date, end: Date}} */ (usageFiguresBounds(state.usage.range, new Date()));
      const previous = usagePreviousRange(start, usageDayCount(start, end));
      Object.assign(state.usage.compare, { from: previous.from, to: previous.to });
    }
    usageSyncCompare();
    renderUsageView();
  });
  // As for From, a cleared, future or pre-1970 date goes back to the date in force.
  for (const [input, key] of /** @type {[HTMLInputElement, 'from'|'to'][]} */ ([[document.getElementById('usageCompareStart'), 'from'], [document.getElementById('usageCompareEnd'), 'to']])) {
    input.addEventListener('change', () => {
      if (!input.value || input.value > input.max || input.value < input.min) return usageSyncCompare();
      state.usage.compare[key] = usageInputDay(input);
      renderUsageView();
    });
  }
  // A tool name is file text and may equal another pill's label, so a pill is read by position.
  /** @type {HTMLElement} */ (document.getElementById('usageToolPills')).addEventListener('click', (event) => {
    const option = /** @type {Element} */ (event.target).closest('button')?.dataset.usageOption;
    if (option === undefined) return;
    const index = Number(option);
    const picked = index === 0 ? USAGE_FILTER_ALL : runtimes[index - 1];
    if (picked !== state.usage.runtime) usagePickTool(picked);
  });
  repo.addEventListener('click', () => (repoPanel.hidden ? usageRepoPanelOpen() : usageRepoPanelClose()));
  repoPanel.addEventListener('click', (event) => {
    const row = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('button'));
    if (!row) return;
    const index = Number(row.dataset.index);
    usageRepoPanelClose();
    usageSelectRepository(index === 0 ? USAGE_FILTER_ALL : usageRepositoryNames(extent)[index - 1]);
  });
  // The arrows move between rows; Tab closes without a change, so focus goes back to the trigger.
  repoPanel.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      usageRepoPanelClose();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const rows = /** @type {HTMLButtonElement[]} */ ([...repoPanel.querySelectorAll('button')]);
    const at = rows.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement)) + (event.key === 'ArrowDown' ? 1 : -1);
    rows[Math.min(rows.length - 1, Math.max(0, at))].focus();
  });
  const pricingBtn = /** @type {HTMLElement} */ (document.getElementById('usagePricingBtn'));
  pricingBtn.addEventListener('click', () => (/** @type {HTMLElement} */ (document.getElementById('usagePricingPop')).hidden ? usagePricingOpen() : usagePricingClose()));
  // The link shows Activity & Details and lands on Data & privacy's heading.
  /** @type {HTMLElement} */ (document.getElementById('usagePricingGo')).addEventListener('click', () => {
    usagePricingClose();
    usagePickSubview('activity');
    /** @type {HTMLElement} */ (document.getElementById('usageDataPrivacyTitle')).focus();
  });
  /** @type {HTMLButtonElement} */ (document.getElementById('usagePrLoad')).addEventListener('click', () => usageLoadPullRequests());
  /** @type {HTMLButtonElement} */ (document.getElementById('usagePrCancel')).addEventListener('click', () => usageInvalidatePullRequests('Pull request read cancelled. Retry.'));
  const autoChoice = (/** @type {string} */ value) => { usagePrAutoRefreshSet(value); usagePaintPrStatus(); };
  // The prompt hides once answered; the always-visible checkbox now holds the answer, so keyboard focus moves there instead of dropping to the page body.
  /** @type {HTMLElement} */ (document.getElementById('usagePrAutoOn')).addEventListener('click', () => { autoChoice('on'); /** @type {HTMLElement} */ (document.getElementById('usagePrAuto')).focus(); });
  /** @type {HTMLElement} */ (document.getElementById('usagePrAutoOff')).addEventListener('click', () => { autoChoice('off'); /** @type {HTMLElement} */ (document.getElementById('usagePrAuto')).focus(); });
  /** @type {HTMLInputElement} */ (document.getElementById('usagePrAuto')).addEventListener('change', (event) => autoChoice(/** @type {HTMLInputElement} */ (event.target).checked ? 'on' : 'off'));
  branch.addEventListener('change', () => {
    state.usage.repositoryFlow = null;
    state.usage.branch = usageFilterPick(branch, state.usage.branchShown);
    renderUsageView();
  });
  branchSearch.addEventListener('input', () => {
    state.usage.branchSearch = branchSearch.value;
    // A new search is a new list: a page still on its way for the last one is dropped.
    state.usage.pages.delete('branches');
    usagePaintBranchOptions();
  });
  renderUsageView();
}

// A switch option sets its `state.usage` key and runs the switch's repaint; the already-picked option does nothing.
/** @param {string} id @param {'costPeriod'|'turnsMetric'|'dailyMetric'} key @param {() => void} repaint */
function usageBindSwitch(id, key, repaint) {
  /** @type {HTMLElement} */ (document.getElementById(id)).addEventListener('click', (event) => {
    const option = /** @type {Element} */ (event.target).closest('button')?.dataset.usageOption;
    if (!option || state.usage[key] === option) return;
    /** @type {Record<string, string>} */ (/** @type {unknown} */ (state.usage))[key] = option;
    usageSyncSwitch(id, option, true);
    repaint();
  });
}

// The pull request search names file content, so a repository change and a scope reset drop it; the sort stays.
function usageClearPrSearch() {
  state.usage.prTable.search = '';
  state.usage.prTable.aboveP85 = false;
  /** @type {HTMLInputElement} */ (document.getElementById('usagePrSearch')).value = '';
  /** @type {HTMLElement} */ (document.getElementById('usagePrPercentile')).setAttribute('aria-pressed', 'false');
}

// The selection settles first, so the change asks for one summary. Resolves as renderUsageView does.
/** @param {UsageFilter} repository */
function usageSelectRepository(repository) {
  state.usage.repositoryFlow = null;
  if (state.usage.repo !== repository) usageDropPullRequests();
  state.usage.repo = repository;
  state.usage.branch = USAGE_FILTER_ALL;
  state.usage.branchSearch = '';
  /** @type {HTMLInputElement} */ (document.getElementById('usageBranchSearch')).value = '';
  usageClearPrSearch();
  usagePaintRepoPicker();
  return renderUsageView();
}

// The Repository picker: the trigger names the pick, and the panel's rows are All repositories, then each recorded
// repository with Unattributed last, the pick marked current. A name is file text and may equal another row's label,
// so a row is read by position.
function usagePaintRepoPicker() {
  const names = usageRepositoryNames(/** @type {UsageExtent} */ (state.usage.extent));
  const labels = ['All repositories', ...names.map((name) => (name === null ? 'Unattributed' : name))];
  const picked = state.usage.repo === USAGE_FILTER_ALL ? 0 : names.indexOf(state.usage.repo) + 1;
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageRepoName')), html`${labels[picked]}`);
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageRepoPanel')), html`${labels.map((label, index) =>
    html`<button type="button" class="board-switcher-pick" data-index="${index}"${index === picked ? html` aria-current="true"` : ''}>${label}</button>`)}`);
}

// Opening focuses the current row; every close hands focus back to the trigger when it was in the panel.
function usageRepoPanelOpen() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('usageRepoPanel'));
  const trigger = /** @type {HTMLElement} */ (document.getElementById('usageRepo'));
  panel.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  setPopoverInert(panel, true, trigger);
  /** @type {HTMLElement} */ (panel.querySelector('[aria-current="true"]')).focus();
}

function usageRepoPanelClose() {
  const panel = document.getElementById('usageRepoPanel');
  if (!panel || panel.hidden) return;
  const trigger = /** @type {HTMLElement} */ (document.getElementById('usageRepo'));
  setPopoverInert(panel, false, trigger);
  panel.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
}

// The Pricing & data popover: opening focuses its link; every close hands focus back to the trigger when it was inside.
function usagePricingOpen() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('usagePricingPop'));
  const trigger = /** @type {HTMLElement} */ (document.getElementById('usagePricingBtn'));
  panel.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  setPopoverInert(panel, true, trigger);
  /** @type {HTMLElement} */ (document.getElementById('usagePricingGo')).focus();
}

function usagePricingClose() {
  const panel = document.getElementById('usagePricingPop');
  if (!panel || panel.hidden) return;
  const trigger = /** @type {HTMLElement} */ (document.getElementById('usagePricingBtn'));
  setPopoverInert(panel, false, trigger);
  panel.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
}

/** @param {string} msg @param {boolean} isError */
function usageSetDataStatus(msg, isError) {
  const el = /** @type {HTMLElement} */ (document.getElementById('usageDataStatus'));
  el.textContent = msg;
  el.classList.toggle('live-connect-error', isError);
}

// Drops the pull request read and its load, cancelling a native read still outstanding, and withdraws the mounted figures
// without rendering, so a caller can settle its own state before its one render.
/** @param {string} [error] */
function usageDropPullRequests(error) {
  usageResetPullRequests(error);
  if (!state.usage.open || !document.getElementById('usageViewFigures')) return;
  // The held figures embed the list just dropped, so its rows go now rather than when the new figures arrive.
  if (state.usage.summary) {
    usageWithdrawPullRequestFigures(state.usage.summary);
    usagePaintPrStatus();
  }
}

// Drops the pull request read and repaints the mounted figures.
/** @param {string} [error] */
function usageInvalidatePullRequests(error) {
  usageDropPullRequests(error);
  if (state.usage.open && document.getElementById('usageViewFigures')) renderUsageView();
}

function usageResetPullRequests(error = '') {
  const load = state.usage.pullRequests;
  state.usage.repositoryFlow = null;
  state.usage.selectedPr = null;
  Object.assign(load, { generation: load.generation + 1, status: error ? 'unavailable' : 'idle', offline: false, repository: null, choices: [], installationId: null, read: null, error });
  Object.assign(state.usage.prTable, { rows: [], total: 0 });
  const active = load.activeRead;
  if (active && active.loadGen === state.githubLoad.generation && active.outstanding && active.cancel === null) {
    active.cancel = /** @type {TauriInvoke} */ (tauriInvoke())('github_project_cancel').catch(() => {});
  }
}

function usagePaintPrStatus() {
  const load = state.usage.pullRequests;
  const canonical = usageGithubRepository(state.usage.repo);
  /** @type {HTMLButtonElement} */ (document.getElementById('usagePrLoad')).disabled = canonical === null || !(state.githubLogin || githubOfflineEligible()) || load.status === 'loading' || load.status === 'updating';
  /** @type {HTMLElement} */ (document.getElementById('usagePrStatus')).textContent = canonical === null
    ? 'Pick a canonical GitHub repository to refresh pull requests. Local usage remains available.'
    : load.error || (load.status === 'loading' ? 'Reading pull requests…' : load.status === 'updating' ? 'Updating pull requests…'
      : githubOfflineEligible() ? 'Not connected to GitHub. Refresh pull requests to show the list saved on this device.'
        : !state.githubLogin ? 'Connect with GitHub, then refresh pull requests. Local usage remains available.' : '');
  const field = /** @type {HTMLElement} */ (document.getElementById('usagePrChoiceField'));
  field.hidden = load.choices.length < 2;
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('usagePrChoice'));
  if (select.options.length !== load.choices.length + 1) {
    setHtml(select, html`<option>Choose an installation</option>${load.choices.map((choice, index) => html`<option value="${index}">Installation ${choice.installationId}</option>`)}`);
  }
  /** @type {HTMLButtonElement} */ (document.getElementById('usagePrCancel')).hidden = load.status !== 'loading' && load.status !== 'updating';
  usagePaintFreshness();
  /** @type {HTMLElement} */ (document.getElementById('usagePrAutoField')).hidden = canonical === null;
  const auto = usagePrAutoRefresh();
  /** @type {HTMLElement} */ (document.getElementById('usagePrAutoPrompt')).hidden = !(load.status === 'ready' && auto === '');
  /** @type {HTMLInputElement} */ (document.getElementById('usagePrAuto')).checked = auto === 'on';
}

// The one-time choice to refresh pull requests when Usage opens: '' while unanswered, otherwise what was stored. Only the
// exact value 'on' turns it on, and an unreadable store counts as off.
function usagePrAutoRefresh() {
  try { return localStorage.getItem(USAGE_PR_AUTO_KEY) || ''; } catch (e) { return 'off'; }
}

/** @param {string} value */
function usagePrAutoRefreshSet(value) {
  try { localStorage.setItem(USAGE_PR_AUTO_KEY, value); } catch (e) { /* localStorage unavailable */ }
}

// The pill beside Refresh names a ready list for the picked repository: synced when GitHub confirmed it, saved and offline
// when it was read from this device. It is hidden otherwise.
function usagePaintFreshness() {
  const load = state.usage.pullRequests;
  const pill = /** @type {HTMLElement} */ (document.getElementById('usagePrFreshness'));
  const read = load.status === 'ready' && load.repository === state.usage.repo ? load.read : null;
  pill.hidden = read === null;
  if (read) pill.textContent = `${plural(read.pullRequests.length, 'PR')} ${load.offline ? 'saved, offline' : 'synced'}`;
}

async function usageLoadPullRequests(fromChoice = false) {
  const load = state.usage.pullRequests;
  const repository = state.usage.repo;
  const name = usageGithubRepository(repository);
  if (!name) return;
  if (githubOfflineEligible()) { await usageLoadSavedPullRequests(repository, name); return; }
  if (!state.githubLogin) return;
  if (state.liveLoading || state.githubLoad.busy || state.githubLoad.ciRetryBusy || state.githubLoad.stagedRead?.phase === 'reading') {
    load.error = 'Another data read is running. Wait for it to finish, then retry.';
    usagePaintPrStatus();
    return;
  }
  const chosen = fromChoice ? load.choices[Number(/** @type {HTMLSelectElement} */ (document.getElementById('usagePrChoice')).value)] : null;
  if (fromChoice && !chosen) return;
  await withLiveLoadGuard(async () => {
    state.githubLoad.busy = true;
    /** @type {NonNullable<UsageState['pullRequests']['activeRead']>} */
    const active = { loadGen: state.githubLoad.generation, gen: state.loadGeneration, auth: state.githubSignInGeneration,
      usageGen: ++load.generation, readSeq: state.usage.readSeq, repository,
      projectId: state.githubProject?.id, cancel: null, outstanding: false };
    load.activeRead = active;
    // A fresh listing decides the installation choices again, so a refused one leaves none to pick.
    Object.assign(load, { status: 'loading', offline: false, error: '', read: null, choices: fromChoice ? load.choices : [] });
    githubClearCiRetry();
    const current = () => load.activeRead === active && load.generation === active.usageGen
      && state.usage.open && state.usage.repo === repository && state.usage.readSeq === active.readSeq
      && state.githubSignInGeneration === active.auth && state.githubLogin !== null
      && state.githubLoad.generation === active.loadGen && state.loadGeneration === active.gen;
    /** @template {keyof DesktopAnswers} C @param {C} cmd @param {object} args */
    const request = async (cmd, args) => {
      active.outstanding = true;
      try { return await /** @type {TauriInvoke} */ (tauriInvoke())(cmd, args); }
      finally { active.outstanding = false; }
    };
    /** @type {LiveChannel<GithubProjectProgress>|null} */
    const progress = makeLiveProgressChannel();
    if (progress) progress.onmessage = (tick) => {
      if (!current()) return;
      const count = Number.isSafeInteger(tick?.loaded) && tick.loaded >= 0 ? ` ${tick.loaded} read.` : '';
      /** @type {HTMLElement} */ (document.getElementById('usagePrStatus')).textContent = `${load.status === 'updating' ? 'Updating' : 'Reading'} pull requests…${count}`;
    };
    const started = performance.now();
    let outcome = 'not-committed';
    renderUsageView();
    /** @type {unknown} */
    let saved = null;
    let listed = false;
    try {
      // The saved list is held until the listing confirms this sign-in still sees the same repository through the same installation.
      saved = fromChoice ? null : await /** @type {TauriInvoke} */ (tauriInvoke())('github_usage_saved_pull_requests', { repository: name });
      if (!current()) return;
      /** @type {UsageRepositoryChoice[]} */
      let choices = fromChoice ? [/** @type {UsageRepositoryChoice} */ (chosen)] : await request('github_repositories', { onProgress: makeLiveProgressChannel() });
      if (!current()) return;
      listed = true;
      const seen = new Set();
      if (!Array.isArray(choices) || choices.some(choice => {
        if (!githubRepositoryChoiceValid(choice)) return true;
        const key = JSON.stringify([choice.installationId, choice.id]);
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
      })) throw GITHUB_MALFORMED_READ;
      choices = choices.filter(choice => choice.nameWithOwner.toLowerCase() === name.toLowerCase());
      if (!choices.length) {
        Object.assign(load, { status: 'unavailable', offline: false, error: 'This repository is not available to this GitHub sign-in. Check the app’s repository access.' });
        return;
      }
      load.choices = choices;
      if (!fromChoice && choices.length > 1) { Object.assign(load, { status: 'idle', offline: false }); return; }
      const choice = choices[0];
      // With several choices the picker decides, so the saved list is never guessed for one of them. It is shown as the fresh read runs and withdrawn if that read does not land.
      if (!fromChoice && usageSavedPullRequestsValid(saved, name)
        && saved.read.repository.id === choice.id && saved.read.repository.installationId === choice.installationId) {
        Object.assign(load, { status: 'updating', offline: false, repository, installationId: choice.installationId, read: saved.read });
        renderUsageView();
        reportLoadTiming('github_load_report', { kind: 'usage-pull-requests-saved', outcome: 'committed',
          totalMs: Math.round(performance.now() - started) });
      }
      const read = await request('github_usage_pull_requests', { installationId: choice.installationId, repositoryId: choice.id, onProgress: progress });
      if (!current()) return;
      if (!usagePullRequestReadValid(read, choice)) throw GITHUB_MALFORMED_READ;
      Object.assign(load, { status: 'ready', offline: false, repository, choices: [], installationId: choice.installationId, read });
      outcome = 'committed';
    } catch (e) {
      if (!current()) return;
      outcome = 'failed';
      // With no connection the saved list stays, as it was last checked, once the listing confirmed it or never answered; any other failure withdraws it.
      if (liveUnreachable(e) && !fromChoice && (!listed || load.status === 'updating') && usageSavedPullRequestsValid(saved, name)) {
        Object.assign(load, { status: 'ready', offline: true, repository, choices: [], installationId: saved.read.repository.installationId,
          read: saved.read, error: usagePrOffline(saved.login) });
        return;
      }
      const error = `PR matching unavailable. Retry. ${liveFailureText(GITHUB_ERRORS, e)}`;
      if (liveSignedOut(e)) githubPaintIdle();
      Object.assign(load, { status: 'unavailable', offline: false, error, read: null });
    } finally {
      // Cancellation is a native operation too. Releasing busy before its acknowledgement
      // could let that old cancel stop a resumed Project CI read instead.
      if (active.cancel) await active.cancel;
      const paint = current();
      if (load.activeRead === active) load.activeRead = null;
      // A saved list whose update did not land is withdrawn, not left standing as if it were current.
      if (!paint && load.generation === active.usageGen && load.status === 'updating') usageInvalidatePullRequests();
      if (state.githubLoad.generation === active.loadGen) {
        state.githubLoad.busy = false;
        if (state.loadGeneration === active.gen && state.githubProject?.id === active.projectId
          && state.githubProject?.ciBudgetReset != null && state.githubSignInGeneration === active.auth && state.githubLogin !== null) githubScheduleCiRetry();
      }
      if (paint) renderUsageView();
      reportLoadTiming('github_load_report', { kind: 'usage-pull-requests',
        outcome: active.cancel ? 'cancelled' : !paint ? 'superseded' : outcome,
        totalMs: Math.round(performance.now() - started) });
    }
  });
}

/** @param {string} login */
function usagePrOffline(login) {
  return `Offline: showing the pull requests last checked as @${login}. Refresh pull requests again when connected.`;
}

// With no connected GitHub sign-in, after a start that gave the saved copies a start mode (every saved sign-in state
// except ended, forgotten, forget-pending and forget-failed), Refresh and an opening of Usage show the list saved on this
// device under the login it was saved by; nothing is read from GitHub, as no sign-in could read it.
/** @param {UsageFilter} repository @param {string} name */
async function usageLoadSavedPullRequests(repository, name) {
  const load = state.usage.pullRequests;
  const generation = ++load.generation;
  const signIn = state.githubSignInGeneration;
  const current = () => load.generation === generation && state.githubSignInGeneration === signIn;
  Object.assign(load, { status: 'loading', offline: false, error: '', read: null });
  renderUsageView();
  try {
    const saved = await /** @type {TauriInvoke} */ (tauriInvoke())('github_usage_saved_pull_requests', { repository: name });
    if (!current()) return;
    if (usageSavedPullRequestsValid(saved, name)) {
      Object.assign(load, { status: 'ready', offline: true, repository, choices: [], installationId: saved.read.repository.installationId,
        read: saved.read, error: usagePrOffline(saved.login) });
    } else {
      Object.assign(load, { status: 'unavailable', offline: false,
        error: 'No pull request list for this repository is saved on this device. Connect with GitHub, then refresh pull requests.' });
    }
  } catch (e) {
    if (!current()) return;
    Object.assign(load, { status: 'unavailable', offline: false, error: `PR matching unavailable. ${liveFailureText(GITHUB_ERRORS, e)}` });
  }
  if (state.usage.open && document.getElementById('usageViewFigures')) renderUsageView();
}

// A theme or palette change repaints the figures in the new colours. Only mounted figures are
// repainted: a closed view, a notice and a pending read have none, and a read keeps the previous
// Turns in state.usage until its answer lands.
function repaintUsageView() {
  if (document.getElementById('usageViewFigures')) renderUsageView();
}

// Claude Code's own telemetry settings, sending its api_request reports to the listener Rust keeps on
// 14318 (src-tauri/src/telemetry.rs).
const USAGE_TELEMETRY_SNIPPET = `"env": ${JSON.stringify({
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:14318/v1/logs',
}, null, 2)}`;
const USAGE_TELEMETRY_POLL_MS = 10_000;
const usageTelemetryPoll = /** @type {{timer: number|null}} */ ({ timer: null });   // the open view's poll; cleared by usageDeactivate
const usageScrollStops = /** @type {{resizes: ResizeObserver|null, mutations: MutationObserver|null}} */ ({ resizes: null, mutations: null });   // the open view's scroll-stop watchers; disconnected by usageDeactivate

function usageTelemetryBlock() {
  return html`
    <div class="usage-telemetry" id="usageTelemetry">
      <details class="talking-preview">
        <summary id="usageTelemetryTitle">${icon('chevron-right', 'sm')}Exact output counts from Claude Code telemetry</summary>
        <p class="usage-view-sub">Claude Code can send Flowgauge the output counts its transcripts sometimes leave out. Add these four lines to the "env" section of your Claude Code settings (~/.claude/settings.json) and keep whatever is already in it; if there is no "env" section yet, add the whole block:</p>
        <div class="github-code-box usage-telemetry-box">
          <pre id="usageTelemetrySnippet" class="usage-telemetry-snippet"></pre>
          <button type="button" id="usageTelemetryCopyBtn" class="btn btn-ghost btn-icon github-copy-btn" aria-label="Copy the telemetry settings" title="Copy the telemetry settings">${COPY_ICON}</button>
        </div>
        <div id="usageTelemetryCopyFeedback" class="live-connect-status" role="status" aria-live="polite"></div>
        <p class="usage-view-sub" id="usageTelemetryNotes">Needs Claude Code 2.1.212 or newer; restart Claude Code after saving. If Claude Code already sends telemetry somewhere else, this replaces that destination. Leave OTEL_EXPORTER_OTLP_COMPRESSION unset. Claude Code’s telemetry reports carry more than token counts: your email, account ids and session id, prompt and reply lengths, which tools ran and, from Claude’s desktop app, the folders a session ran in, but not your prompt text unless you turn that on in Claude Code. Flowgauge discards all of it. Whenever Flowgauge is not listening (it is closed, its usage file is not started, Recording is paused, or another program took port 14318 first), whatever program holds port 14318 receives those reports instead.</p>
      </details>
      <p class="usage-view-sub" id="usageTelemetryLine">Telemetry listener: not checked yet.</p>
      <p class="usage-view-sub" id="usageTelemetryUnmatched" hidden></p>
      <p class="usage-view-sub" id="usageTelemetryLost" hidden></p>
    </div>`;
}

async function usageCopyTelemetrySnippet() {
  const ok = await writeToClipboard(USAGE_TELEMETRY_SNIPPET);
  /** @type {HTMLElement} */ (document.getElementById('usageTelemetryCopyFeedback')).textContent = ok ? 'Copied' : 'Couldn’t copy the settings. Select them and copy them by hand.';
  const btn = /** @type {HTMLButtonElement} */ (document.getElementById('usageTelemetryCopyBtn'));
  setHtml(btn, ok ? COPY_DONE_ICON : COPY_ICON);
  btn.toggleAttribute('data-copied', ok);
}

/** @param {UsageTelemetryStatus} status */
function usagePaintTelemetry(status) {
  const line = /** @type {HTMLElement} */ (document.getElementById('usageTelemetryLine'));
  if (status.listening) {
    const received = status.received === 0 ? 'no reports received yet' : `${plural(status.received, 'report')} received`;
    const last = status.lastReceived == null ? ''
      : `, last at ${new Date(status.lastReceived).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
    line.textContent = `Listening for Claude Code on 127.0.0.1:${status.port}: ${received}${last}; ${plural(status.recovered, 'Turn')} recovered.`;
  } else {
    if (status.reason === 'port-in-use') line.textContent = `Not listening: another program holds port ${status.port}; close it, then press Regenerate.`;
    else if (status.reason === 'recording-paused') line.textContent = 'Not listening: Recording is paused.';
    else line.textContent = 'Not listening: the usage file is off; press Regenerate.';
  }
  const unmatched = /** @type {HTMLElement} */ (document.getElementById('usageTelemetryUnmatched'));
  unmatched.hidden = status.unmatched === 0;
  unmatched.textContent = `${plural(status.unmatched, 'report')} had no matching Turn: Claude Code also reports requests that never appear in a transcript, such as the one that names a session. They are kept in case their Turn appears later; beyond the newest 5,000 they are discarded.`;
  const lost = /** @type {HTMLElement} */ (document.getElementById('usageTelemetryLost'));
  lost.hidden = status.rejected === 0 && status.dropped === 0;
  lost.textContent = [
    status.rejected > 0 ? `Reports skipped as unreadable: ${status.rejected.toLocaleString()}. Each lacked a usable request id or output count, so none of them can recover a Turn; if this keeps rising, update Claude Code.` : '',
    status.dropped > 0 ? `Reports lost because Flowgauge was busy or could not add them to its telemetry file: ${status.dropped.toLocaleString()}. Any Turn they would have recovered stays unrecorded; press Regenerate to make room for later reports, and if this keeps rising, check the disk has free space.` : '',
  ].filter(Boolean).join(' ');
}

// Read only while the page is visible. A null answer (a build without the command, or a stub)
// leaves the line as it was.
async function usageTelemetryRefresh() {
  if (document.visibilityState !== 'visible') return;
  const status = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_telemetry_status');
  if (status != null) usagePaintTelemetry(status);
}

// A table wrapper is a keyboard stop only while there is something to scroll: a short table adds
// no Tab stop, and a capped one always has it, which the scrollable-region-focusable check needs.
/** @param {HTMLElement} wrap */
function usageSyncScrollStop(wrap) {
  // Removing the attribute from a focused wrapper would drop its focus to the page body.
  if (wrap.scrollHeight <= wrap.clientHeight && wrap.scrollWidth <= wrap.clientWidth) {
    wrap.tabIndex = -1;
    return;
  }
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  if (wrap.hasAttribute('aria-label') || wrap.hasAttribute('aria-labelledby')) return;
  wrap.setAttribute('aria-label', /** @type {string} */ (/** @type {HTMLElement} */ (wrap.querySelector('.usage-table-name')).textContent));
}

// Watches only while the view is open. The mutation observer follows the wrappers a repaint adds
// and drops, and a mounted element that gains or loses the wrapper class in place, so a repaint
// never re-observes the wrappers that stay. Observing a wrapper delivers its first sync, which
// writes attributes only and cannot retrigger the class observer.
/** @param {Node} node @returns {HTMLElement[]} */
function usageTableWraps(node) {
  if (!(node instanceof HTMLElement)) return [];
  return [...(node.matches('.usage-table-wrap') ? [node] : []), ...node.querySelectorAll('.usage-table-wrap')].map((wrap) => /** @type {HTMLElement} */ (wrap));
}

/** @param {HTMLElement} section */
function usageWatchScrollStops(section) {
  if (usageScrollStops.resizes) return;
  const resizes = new ResizeObserver((entries) => {
    for (const entry of entries) usageSyncScrollStop(/** @type {HTMLElement} */ (entry.target));
  });
  const mutations = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        const target = /** @type {HTMLElement} */ (record.target);
        if (target.matches('.usage-table-wrap')) resizes.observe(target);
        else if (record.oldValue?.split(' ').includes('usage-table-wrap')) resizes.unobserve(target);
        continue;
      }
      for (const node of record.removedNodes) for (const wrap of usageTableWraps(node)) resizes.unobserve(wrap);
      for (const node of record.addedNodes) for (const wrap of usageTableWraps(node)) resizes.observe(wrap);
    }
  });
  for (const wrap of section.querySelectorAll('.usage-table-wrap')) resizes.observe(wrap);
  mutations.observe(section, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  Object.assign(usageScrollStops, { resizes, mutations });
}

function usageStopWatchingScrollStops() {
  usageScrollStops.resizes?.disconnect();
  usageScrollStops.mutations?.disconnect();
  Object.assign(usageScrollStops, { resizes: null, mutations: null });
}

function usageViewSection() {
  const section = document.createElement('section');
  section.id = 'usageView';
  section.setAttribute('aria-labelledby', 'usageViewTitle');
  setHtml(section, html`
    <div class="usage-view-head">
      <h2 id="usageViewTitle" tabindex="-1">Claude Code, Codex and Antigravity usage</h2>
    </div>
    <div id="usageViewStatus" class="live-connect-status" role="status" aria-live="polite"></div>
    <div id="usageViewContent"></div>
    <div id="usageTakeaway" data-usage-subview="overview"></div>
    <div id="usageTokenFlow" data-usage-subview="overview"></div>
    <div id="usageDaily" data-usage-subview="overview"></div>
    <div id="usageAllowance" data-usage-subview="overview"></div>
    <div id="usageCostTrend" data-usage-subview="overview"></div>
    <div class="card usage-breakdowns" id="usagePrCostCard" data-usage-subview="delivery" hidden>
      <div class="card-header"><div><h3 class="card-title" id="usagePrCostTitle" tabindex="-1">Cost per merged pull request</h3><div class="card-subtitle">Each pull request merged in the picked range, at the cost of its matched Turns up to its merge</div></div></div>
      <div class="card-body" id="usagePrCostResult"></div>
    </div>
    <div class="card usage-breakdowns" id="usageRepositoryCard" data-usage-subview="delivery" hidden>
      <div class="card-header"><div><h3 class="card-title">Recorded usage in this period</h3><div class="usage-cost-label">${USAGE_COST_LABEL}</div></div></div>
      <div class="card-body">
        <div id="usageRepositoryResult"></div>
        <div id="usagePrControls" hidden>
          <details class="talking-preview" id="usageGithubDetails"><summary>GitHub sign-in details</summary><div id="usageGithubAuthHost"></div></details>
          <p class="usage-view-sub">Reads repository and PR metadata from GitHub. Your usage stays on this machine.</p>
          <div class="mc-input" id="usagePrChoiceField" hidden><label for="usagePrChoice">GitHub installation</label><select id="usagePrChoice"></select></div>
          <div id="usagePrStatus" class="live-connect-status" role="status" aria-live="polite"></div>
        </div>
        <div id="usageRepositoryWork"></div>
        <div id="usageRepositoryFlow"></div>
        <div class="mc-input usage-pr-search" id="usagePrSearchField" hidden>
          <div class="usage-pr-search-controls"><input id="usagePrSearch" type="search" aria-label="Search pull requests" placeholder="Search title or number" autocomplete="off">
          <button type="button" class="btn btn-ghost" id="usagePrPercentile" aria-pressed="false">Show above 85th percentile</button></div>
          <div id="usagePrSearchStatus" class="usage-view-sub" role="status" aria-live="polite"></div>
        </div>
        <div id="usageRepositoryTables"></div>
        <div id="usageRepositoryUnmatched"></div>
      </div>
    </div>
    <div class="grid usage-breakdowns" id="usageActivityTop" data-usage-subview="activity"></div>
    <div class="card usage-breakdowns" id="usageSessionCard" data-usage-subview="activity" hidden>
      <div class="card-header"><div><h3 class="card-title" id="usageSessionTitle" tabindex="-1">Largest sessions</h3><div class="card-subtitle" id="usageSessionSubtitle">Each session’s Turns in the picked range and filters</div><div class="usage-cost-label">${USAGE_COST_LABEL}</div></div>
        <div class="card-header-controls"><button type="button" class="btn btn-ghost" id="usageBackToCostTrend" hidden>Back to Cost trend</button></div></div>
      <div class="card-body" id="usageSessionResult"></div>
    </div>
    <div id="usageViewBreakdowns"></div>
    <section class="usage-section" id="usageDataPrivacy" data-usage-subview="activity" aria-labelledby="usageDataPrivacyTitle">
      <h3 class="usage-section-title" id="usageDataPrivacyTitle" tabindex="-1">Data &amp; privacy</h3>
      <div id="usageDataQuality"></div>
      <p class="usage-view-sub" id="usagePriceDate"></p>
      <details class="talking-preview" id="usagePriceSources"><summary>${icon('chevron-right', 'sm')}Price sources</summary><p class="usage-view-source" id="usageViewSource"></p></details>
      <div id="usageDataActions">
        <div class="usage-view-actions">
          <button type="button" class="btn btn-ghost" id="usagePauseTracking" role="switch" aria-checked="false" hidden>Pause tracking</button>
          <button type="button" class="btn btn-ghost" id="usageExportJsonl">Export usage file (JSONL)</button>
          <button type="button" class="btn btn-ghost" id="usageExportTurns">Export filtered Turns (CSV)</button>
        </div>
      </div>
      <p class="live-connect-status" id="usageDataStatus" role="status"></p>
      ${usageTelemetryBlock()}
      ${usageDeleteBlock()}
    </section>`);
  /** @type {HTMLElement} */ (section.querySelector('#usagePriceDate')).textContent = usagePriceDateLine();
  /** @type {HTMLElement} */ (section.querySelector('#usageViewSource')).textContent = usagePriceSourceText();
  // The switch is on while Recording is paused; it and the panel's Recording buttons both repaint from the stored answer.
  const pause = /** @type {HTMLElement} */ (section.querySelector('#usagePauseTracking'));
  const actions = /** @type {HTMLElement} */ (section.querySelector('#usageDataActions'));
  // A reply that lands after a notice withdrew the actions has nothing on the page left to report on.
  /** @param {string} msg @param {boolean} isError */
  const reportAction = (msg, isError) => { if (!actions.hidden) usageSetDataStatus(msg, isError); };
  pause.addEventListener('click', async () => {
    const failure = await usageSetRecording(pause.getAttribute('aria-checked') === 'true');
    reportAction(failure ?? '', failure !== null);
  });
  /** @type {HTMLElement} */ (section.querySelector('#usageExportJsonl')).addEventListener('click', async () => {
    const outcome = await usageExport();
    if (outcome.unavailable) reportAction(USAGE_UNAVAILABLE, true);
    else reportAction(...usageExportMessage(outcome));
  });
  /** @type {HTMLElement} */ (section.querySelector('#usageExportTurns')).addEventListener('click', async () => {
    const held = state.usage.summary;
    if (!held || held.key !== state.usage.summaryKey) {
      reportAction('The figures are still updating. Export once they show the current filters.', false);
      return;
    }
    const outcome = await usageExportTurns(held.query);
    if (outcome.unavailable) reportAction(USAGE_UNAVAILABLE, true);
    else reportAction(...usageExportMessage(outcome, 'the filtered Turns as CSV'));
  });
  /** @type {HTMLElement} */ (section.querySelector('#usageTelemetrySnippet')).textContent = USAGE_TELEMETRY_SNIPPET;
  /** @type {HTMLButtonElement} */ (section.querySelector('#usageTelemetryCopyBtn')).addEventListener('click', () => usageCopyTelemetrySnippet());
  /** @type {HTMLElement} */ (section.querySelector('#usageDeleteOpen')).addEventListener('click', () => usageOpenDeleteStep());
  /** @type {HTMLElement} */ (section.querySelector('#usageDeleteConfirm')).addEventListener('click', () => usageDeleteData());
  /** @type {HTMLElement} */ (section.querySelector('#usageDeleteCancel')).addEventListener('click', () => usageCancelDelete());
  // A click on a busy button is ignored; stopping its mousedown keeps it from pulling focus into the step.
  /** @type {HTMLElement} */ (section.querySelector('#usageDeleteStep')).addEventListener('mousedown', (event) => {
    if (/** @type {Element} */ (event.target).closest('[aria-disabled="true"]')) event.preventDefault();
  });
  /** @type {HTMLElement} */ (section.querySelector('#usageDeleteStep')).addEventListener('keydown', (event) => {
    if (event.key === 'Escape') usageCancelDelete();
  });
  /** @type {HTMLSelectElement} */ (section.querySelector('#usagePrChoice')).addEventListener('change', () => usageLoadPullRequests(true));
  // Searching or sorting repaints the rows, leaving the search field and sort buttons in place.
  const prSearch = /** @type {HTMLInputElement} */ (section.querySelector('#usagePrSearch'));
  prSearch.addEventListener('input', () => {
    state.usage.prTable.search = prSearch.value;
    usagePaintPrRows();
  });
  const prPercentile = /** @type {HTMLButtonElement} */ (section.querySelector('#usagePrPercentile'));
  prPercentile.addEventListener('click', () => {
    state.usage.prTable.aboveP85 = !state.usage.prTable.aboveP85;
    prPercentile.setAttribute('aria-pressed', String(state.usage.prTable.aboveP85));
    usagePaintPrRows();
  });
  // Empty-state actions route focus to the named control or the control that unblocks it.
  section.addEventListener('click', (event) => {
    const target = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('[data-usage-focus]'));
    if (!target) return;
    let control = /** @type {HTMLElement & {disabled?: boolean}} */ (document.getElementById(/** @type {string} */ (target.dataset.usageFocus)));
    if (control.disabled) control = /** @type {HTMLElement} */ (!state.githubLogin ? document.querySelector('#usageGithubDetails > summary') : document.getElementById('usagePrCancel'));
    const subview = /** @type {UsageState['subview']|undefined} */ (/** @type {HTMLElement|null} */ (control.closest('[data-usage-subview]'))?.dataset.usageSubview);
    if (subview) usagePickSubview(subview);
    control.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    control.focus();
  });
  // A sort button sorts; an Inspect button, or a click on its row outside the link, selects the row's pull request.
  /** @type {HTMLElement} */ (section.querySelector('#usageRepositoryTables')).addEventListener('click', (event) => {
    const target = /** @type {Element} */ (event.target);
    const key = /** @type {HTMLElement|null} */ (target.closest('[data-usage-sort]'))?.dataset.usageSort;
    const row = /** @type {HTMLElement|null} */ (target.closest('[data-usage-pr-row]'));
    if (key) usageSortPrTable(/** @type {UsagePrSortKey} */ (key));
    if (key || !row?.querySelector('[data-usage-pr-inspect]') || target.closest('a')) return;
    const number = /** @type {string} */ (row.dataset.usagePrRow);
    usageSelectPr(Number(number), target.closest('[data-usage-pr-inspect]') ? `[data-usage-pr-inspect="${number}"]` : `[data-usage-pr-row="${number}"]`);
  });
  // Escape in the cost card or the tables clears the Inspector's selection.
  for (const id of ['#usagePrCostCard', '#usageRepositoryTables']) /** @type {HTMLElement} */ (section.querySelector(id)).addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.usage.selectedPr !== null) usageClearPrSelection();
  });
  const authDetails = /** @type {HTMLDetailsElement} */ (section.querySelector('#usageGithubDetails'));
  const authSummary = /** @type {HTMLElement} */ (authDetails.querySelector('summary'));
  authSummary.addEventListener('click', () => {
    if (authDetails.open) return;
    requestAnimationFrame(() => {
      if (!state.usage.open || !authDetails.open || document.activeElement !== authSummary) return;
      const id = state.githubLogin ? 'githubCheckBtn' : !/** @type {HTMLElement} */ (document.getElementById('githubCodeRow')).hidden ? 'githubCopyCodeBtn' : 'githubConnectBtn';
      /** @type {HTMLElement} */ (document.getElementById(id)).focus();
    });
  });
  // The Repository panel and the Pricing & data popover each close on a click outside it and its trigger, on focus
  // leaving both, and on Escape. The event's path, not the target's place now: a pick repaints the rows and detaches its
  // target.
  const popovers = /** @type {[string, string, () => void][]} */ ([['usageRepoPanel', 'usageRepo', usageRepoPanelClose], ['usagePricingPop', 'usagePricingBtn', usagePricingClose]]);
  document.addEventListener('click', (event) => {
    const path = event.composedPath();
    for (const [panelId, triggerId, close] of popovers) {
      const panel = document.getElementById(panelId);
      if (panel && !panel.hidden && !path.includes(panel) && !path.includes(/** @type {HTMLElement} */ (document.getElementById(triggerId)))) close();
    }
  });
  document.addEventListener('focusin', (event) => {
    const target = /** @type {Node|null} */ (event.target);
    for (const [panelId, triggerId, close] of popovers) {
      if (!document.getElementById(panelId)?.contains(target) && !document.getElementById(triggerId)?.contains(target)) close();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') for (const [, , close] of popovers) close();
  });
  /** @type {HTMLElement} */ (document.getElementById('dashboardContent')).after(section);
  return section;
}

// Run by applyActiveTab when the Usage tab is shown.
function usageActivate() {
  closeToolsPanel();
  const section = document.getElementById('usageView') || usageViewSection();
  state.usage.open = true;
  /** @type {HTMLElement} */ (document.getElementById('usageGithubAuthHost')).append(/** @type {HTMLElement} */ (document.getElementById('githubAuthControls')));
  document.body.classList.add('usage-open');
  usageWatchScrollStops(section);
  const recording = usageRefreshRecording();
  const reading = usageLoad();
  const id = state.usage.readSeq;
  reading.then(() => { if (usageReadIsCurrent(id) && state.usage.summary) usageAfterActivation(); });
  // The Recording read and the load share Rust's one usage lock; a read the load turned away asks again once it settles.
  Promise.all([recording, reading]).then(([busy]) => { if (busy) usageRefreshRecording(); });
  usageTelemetryRefresh();
  if (usageTelemetryPoll.timer === null) usageTelemetryPoll.timer = setInterval(usageTelemetryRefresh, USAGE_TELEMETRY_POLL_MS);
}

// Once the opening's figures are mounted, with no GitHub sign-in that could check it, the picked repository's saved pull
// request list shows offline, read from this device. Signed in, nothing is asked of GitHub until Refresh pull requests,
// unless the owner turned automatic refresh on, which runs that same reload.
function usageAfterActivation() {
  const name = usageGithubRepository(state.usage.repo);
  if (!name) return;
  if (githubOfflineEligible()) {
    if (state.usage.pullRequests.read === null) usageLoadSavedPullRequests(state.usage.repo, name);
  } else if (usagePrAutoRefresh() === 'on') usageLoadPullRequests();
}

// Run by applyActiveTab when the Usage tab is left, which keeps the filter choices (resetScope
// false), and with resetScope true as the first step of every dataset load and of the return to the storefront, so a
// board that just loaded or a storefront that just came back starts Usage afresh, whether or not Usage is shown.
/** @param {boolean} resetScope */
function usageDeactivate(resetScope) {
  if (resetScope) {
    // The pull request search lives in the view, which exists only once Usage has been shown.
    if (document.getElementById('usageView')) usageClearPrSearch();
    // A held pull request list belongs to the board that is going, so it goes whether or not Usage is shown.
    usageResetPullRequests();
    Object.assign(state.usage, { runtime: USAGE_FILTER_ALL, repo: USAGE_FILTER_ALL, repoSeeded: false, branch: USAGE_FILTER_ALL, branchSearch: '', workItemStartType: USAGE_FILTER_ALL, compare: { mode: 'off', from: null, to: null }, sankeyOtherOpen: false });
  }
  if (!state.usage.open) return;
  const controls = document.getElementById('githubAuthControls');
  const restoreFocus = controls?.contains(document.activeElement) || document.activeElement?.id === 'usageWorkItemStartType';
  /** @type {HTMLElement} */ (document.getElementById('githubAuthHome')).append(/** @type {HTMLElement} */ (controls));
  // A list GitHub confirmed stays for the next opening, and any other pull request read goes. The table rows hold local
  // usage tallies, so they always go.
  const load = state.usage.pullRequests;
  if (load.status === 'ready' && !load.offline) Object.assign(state.usage.prTable, { rows: [], total: 0 });
  else usageResetPullRequests();
  // The hidden pull request controls hold installation numbers, the offline sign-in and a search count.
  /** @type {HTMLElement} */ (document.getElementById('usagePrChoice')).replaceChildren();
  /** @type {HTMLElement} */ (document.getElementById('usagePrChoiceField')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usagePrStatus')).textContent = '';
  /** @type {HTMLElement} */ (document.getElementById('usagePrSearchStatus')).textContent = '';
  Object.assign(state.usage, { open: false, extent: null, summary: null, summaryKey: '', unreadable: null, branchChoices: [], branchShown: [], session: null, sessionsShown: [] });
  usageResetPages();
  usageClearMoreLists();
  const restorePlotFocus = usageClearFigures();
  document.body.classList.remove('usage-open');
  liveReanchorReasonDock();
  clearInterval(/** @type {number} */ (usageTelemetryPoll.timer));
  usageTelemetryPoll.timer = null;
  usageStopWatchingScrollStops();
  usageSetViewStatus('', false);
  usageResetDelete();
  if (restoreFocus || restorePlotFocus) {
    const tab = document.querySelector('#tabStrip button.active');
    (tab?.getClientRects().length ? /** @type {HTMLElement} */ (tab) : document.getElementById('brandHome'))?.focus();
  }
}
