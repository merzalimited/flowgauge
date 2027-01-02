// ── USAGE VIEW — the usage file as figures for a picked range ────────────
// Usage is mounted on the desktop, where it renders independently of the board, and on the hosted demo, where a static
// sample answers in place of the usage file (01j-usage-sample.js). Each opening reads the extent and one
// summary covering all tools, and a run that ends while figures show reads them again in place. Leaving drops the
// figures but keeps filter choices and the selected repository's GitHub-confirmed list until the scope or sign-in
// changes.

// A read answers from the last commit while a run reads the logs. It answers `busy` at once only during a delete, a
// migration or a first scan with no usage file yet, so its caller asks again every USAGE_WAIT_POLL_MS and gives up after
// USAGE_WAIT_POLLS pauses: a count, never a clock, so a suspended machine ends no wait early.
const USAGE_WAITING = 'The usage file is still updating. The figures will load here by themselves when it finishes. You can switch to another tab and come back.';
const USAGE_WAIT_DONE = 'The usage file finished updating.';
const USAGE_REFRESHING = 'Reading new usage in the background. These figures update when it finishes.';
const USAGE_WAIT_TOO_LONG = 'The usage file is still updating after 5 minutes. Try again to keep waiting, or switch to another tab and come back later.';
const USAGE_EXPORT_UPDATING = 'The figures are still updating. Export once they show the current filters.';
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
const USAGE_RESULTS = '#usageViewFigures, #usageTakeaway, #usageTokenFlow, #usageDaily, #usageAllowance, #usageCostTrend, #usageRepositoryCard, #usagePrCostCard, #usageActivityTop, #usageSessionCard';

// Whether figures are mounted: not while a notice stands in their place or Usage is closed.
function usageFiguresShown() {
  return document.getElementById('usageViewFigures') !== null;
}

// Whether the held summary answers the selection last asked for; false while another selection is being read.
function usageSelectionAnswered() {
  const { summary, summaryKey } = state.usage;
  return summary !== null && summary.key === summaryKey;
}

// The status sentence while a run or a refresh goes on behind the shown figures, else ''.
function usageRefreshStatus() {
  return usageFiguresShown() && (state.usage.regenerating || state.usage.refreshing) ? USAGE_REFRESHING : '';
}

// Settles the status line and the ring over the shown figures: work still going on behind them, else the latest run's
// failure, else `done`. A selection still being read keeps its own line, and settles it here once it is answered.
function usageSettleViewStatus(done = '') {
  if (!usageSelectionAnswered()) return;
  const background = usageRefreshStatus();
  const { refreshFailure } = state.usage;
  if (refreshFailure && !background) {
    state.usage.refreshFailure = null;
    usageSetViewStatus(usageFailureText(refreshFailure.failure, true), true);
  } else usageSetViewStatus(background || done, false);
  usagePaintSpinner(false);
}

// A pull request refresh, a refresh of the figures and a read of a selection can overlap. A cached tool switch finishes
// only the last.
function usagePaintSpinner(reading = state.usage.summary?.key !== state.usage.summaryKey) {
  const { status } = state.usage.pullRequests;
  const waiting = reading || status === 'loading' || status === 'updating';
  const behind = usageRefreshStatus() !== '';
  const ring = /** @type {HTMLElement} */ (document.getElementById('usageSpinner'));
  ring.hidden = !waiting && !behind;
  ring.classList.toggle('usage-spinner-settles', !waiting && behind);
}

/** @param {boolean} busy */
function usageSetBusy(busy) {
  usagePaintSpinner(busy);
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

// ── the reader's place: a refresh repaints figures the reader did not ask to repaint, so it notes the focused control, the
// open disclosures and the scroll position, and the paint hands them back once its last section shows ──

/** @typedef {{element: Element, area: string, name: string, at: number}} UsageHeldControl */
// `seenY` is where the last paint step left the page: a position that differs by the next step is the reader's own scroll.
/** @type {{control: UsageHeldControl|null, open: UsageHeldControl[], scrollY: number, seenY: number}|null} */
let usagePlace = null;
// The selection last painted. A paint of another one is a repaint the reader asked for, which keeps no place.
let usagePaintedSelection = '';

function usageSelection() {
  const { range, compare, costDay, session, runtime, repo, branch } = state.usage;
  return JSON.stringify([range, compare, costDay, session, ...[runtime, repo, branch].map((filter) => filter === USAGE_FILTER_ALL ? [] : [filter])]);
}

/** @param {Element} element */
function usageCanHoldFocus(element) {
  return element.isConnected && element.checkVisibility() && !element.matches(':disabled');
}

// Whether nothing holds focus, or only a control a paint has just hidden or disabled, which the browser is about to blur.
function usageFocusLost() {
  const active = document.activeElement;
  return !active || active === document.body || !usageCanHoldFocus(active);
}

/** @param {Element} area @param {string} tag @param {string} name */
function usageNamesakes(area, tag, name) {
  return [...area.querySelectorAll(tag)].filter((element) => usageControlName(element) === name);
}

// What a refresh finds a control by. A control named from a figure carries `data-usage-place`, which says what it is rather
// than what it reads, and a table row goes by its header, as its other cells are figures.
/** @param {Element} element */
function usageControlName(element) {
  const named = element.querySelector(':scope > th[scope="row"]') ?? element;
  return named.getAttribute('data-usage-place') ?? named.getAttribute('aria-label') ?? named.textContent.trim();
}

// A control in the view as its nearest area with an id, its name there, and its position among the area's controls of that name.
/** @param {Element} element @returns {UsageHeldControl} */
function usageHoldControl(element) {
  const area = /** @type {Element} */ (/** @type {Element} */ (element.parentElement).closest('[id]'));
  const name = usageControlName(element);
  return { element, area: area.id, name, at: usageNamesakes(area, element.localName, name).indexOf(element) };
}

// The control itself, or the one of the same name that replaced it.
/** @param {UsageHeldControl} control @returns {HTMLElement|undefined} */
function usageFindControl({ element, area, name, at }) {
  if (element.isConnected) return /** @type {HTMLElement} */ (element);
  const host = document.getElementById(area);
  if (!host) return undefined;
  // A new table wrapper gets its name and its Tab stop from the resize observer, a frame from now.
  usageTableWraps(host).forEach(usageSyncScrollStop);
  const found = /** @type {HTMLElement[]} */ (usageNamesakes(host, element.localName, name));
  return found[Math.min(at, found.length - 1)];
}

// Hands focus that painting lost back to the control of the same name, or to the view's title once that is gone.
/** @param {UsageHeldControl} control */
function usageHandBackFocus(control) {
  if (!usageFocusLost()) return;
  const target = usageFindControl(control);
  // A card's popover shows only while its card holds focus, so the card's More button opens it first.
  const more = /** @type {HTMLElement|null|undefined} */ (target?.closest('.usage-kpi-pop')?.parentElement?.querySelector('.usage-kpi-more'));
  more?.focus({ preventScroll: true });
  target?.focus({ preventScroll: true });
  if (usageFocusLost()) /** @type {HTMLElement} */ (document.getElementById('usageViewTitle')).focus({ preventScroll: true });
}

// Notes the reader's place before a paint step. Over a place already held, what the reader has done since replaces it, and
// what painting took from them and has yet to hand back stays.
function usageNotePlace() {
  const view = /** @type {HTMLElement} */ (document.getElementById('usageView'));
  const held = usagePlace;
  const active = document.activeElement;
  /** @type {UsageHeldControl|null} */
  let control = null;
  if (!usageFocusLost()) control = active && view.contains(active) ? usageHoldControl(active) : null;
  else if (held?.control && !usageCanHoldFocus(held.control.element)) control = held.control;
  const open = [...view.querySelectorAll('details')].filter((details) => details.open)
    .map((details) => usageHoldControl(/** @type {HTMLElement} */ (details.querySelector('summary'))));
  const { scrollY } = window;
  usagePlace = {
    control,
    open: [...(held?.open.filter(({ element }) => !element.isConnected) ?? []), ...open],
    scrollY: held && scrollY === held.seenY ? held.scrollY : scrollY,
    seenY: scrollY,
  };
}

// Disclosures open first, as a control inside a closed one takes no focus and a closed one shortens the page.
function usageRestorePlace() {
  if (!usagePlace) return;
  const { control, open, scrollY } = usagePlace;
  usagePlace = null;
  for (const summary of open) {
    const found = usageFindControl(summary)?.parentElement;
    if (found instanceof HTMLDetailsElement) found.open = true;
  }
  if (control) usageHandBackFocus(control);
  if (window.scrollY !== scrollY) window.scrollTo(window.scrollX, scrollY);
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
  state.usage.runtime = runtime;
  const runtimes = usageRuntimeNames(/** @type {UsageExtent} */ (state.usage.extent));
  usageSyncSwitch('usageToolPills', String(runtime === USAGE_FILTER_ALL ? 0 : runtimes.indexOf(runtime) + 1), true);
  return renderUsageView();
}

// Drops every figure the view mounted, its charts, any section still waiting to paint and the reader's place in them, and
// hides Export with its status. Pricing stays mounted for recovery even when the file cannot be read.
function usageClearFigures() {
  usageDropPendingSections();
  usagePlace = null;
  state.usage.branchSearch = '';
  state.usage.costDay = null;
  usageNameSessions();
  usageDestroyCharts();
  /** @type {HTMLElement} */ (document.getElementById('usageView')).removeAttribute('data-subview');
  state.usage.tokenFlowPainted = null;
  const tokenFlow = /** @type {HTMLElement} */ (document.getElementById('usageTokenFlow'));
  if (state.usage.open && tokenFlow.contains(document.activeElement)) {
    /** @type {HTMLElement} */ (document.getElementById('usageViewTitle')).focus();
  }
  /** @type {HTMLElement} */ (document.getElementById('usageRepositoryCard')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usagePrCostCard')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usagePrCostResult')).onclick = null;
  /** @type {HTMLElement} */ (document.getElementById('usageSessionCard')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usageDataActions')).hidden = true;
  for (const id of ['usageSubviews', 'usageSubnavRight', 'usagePrControls']) {
    /** @type {HTMLElement} */ (document.getElementById(id)).hidden = true;
  }
  usagePrScope = null;
  usageSetDataStatus('', false);
  for (const id of ['usageViewContent', 'usageFiguresHost', 'usageTakeaway', 'usageTokenFlow', 'usageDaily', 'usageAllowance', 'usageCostTrend', 'usageRepositoryResult', 'usageRepositoryTables', 'usagePrCostResult', 'usageSessionResult', 'usageActivityTop', 'usageDataQuality', 'usageTokenNotes']) {
    /** @type {HTMLElement} */ (document.getElementById(id)).replaceChildren();
  }
  usageSetBusy(false);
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

// Opening and regenerating have no mounted figures to mark busy.
/** @param {string} message */
function usageShowReadNotice(message) {
  usageShowNotice(message, false);
  usagePaintSpinner(true);
}

// The kinds whose only remedy is a Regenerate: the file is moved aside by hand first, as the wording says.
const USAGE_UNREADABLE_KINDS = /** @type {ReadonlySet<unknown>} */ (new Set(['usage-file-corrupt', 'usage-file-schema', 'usage-store-corrupt', 'usage-store-schema', 'usage-migration-mismatch']));

// The sentence for a failed read, or for a failed run with `afterRegenerate`.
/** @param {unknown} failure @param {boolean} afterRegenerate */
function usageFailureText(failure, afterRegenerate) {
  const kind = /** @type {LiveFailure|null|undefined} */ (failure)?.kind;
  if (kind === 'unavailable') return USAGE_UNAVAILABLE;
  if (kind === 'busy' && !afterRegenerate) return USAGE_WAIT_TOO_LONG;
  const field = 'in the Claude Code or Codex folder field under Data & privacy';
  return liveFailureText(afterRegenerate ? usageErrorWording(field) : usageReadWording(field), failure);
}

// Every way the view can hold no Turns but the empty file. `failure` is a usage_extent, usage_summary or
// usage_regenerate rejection, or `{kind: 'unavailable'}` for a null answer. The file is never partly shown:
// Rust refuses a file with one unreadable row on its next regenerate too.
/** @param {unknown} failure @param {boolean} afterRegenerate */
function usageShowFailure(failure, afterRegenerate) {
  usageInterruptPullRequests();
  Object.assign(state.usage, { extent: null, summary: null, summaryKey: '', unreadable: failure });
  const kind = /** @type {LiveFailure|null|undefined} */ (failure)?.kind;
  if (kind === 'sample-other-board') return usageShowNotice('The sample AI usage belongs to the sample board, and another board is open.', false, [['Load the sample board', () => loadSampleData()]]);
  if (kind === 'sample-unreadable') return usageShowNotice('Could not load the sample AI usage. Check your connection, then try again.', true, [['Try again', usageLoad]]);
  /** @type {[string, () => unknown]} */
  const regenerate = ['Regenerate usage file', () => usageViewRegenerate()];
  const msg = usageFailureText(failure, afterRegenerate);
  if (kind === 'unavailable') return usageShowNotice(msg, false);
  if (kind === 'no-usage-file') return usageShowNotice('There is no usage file. Regenerate it to read the Claude Code, Codex and Antigravity logs on this computer.', false, [regenerate]);
  if (afterRegenerate || USAGE_UNREADABLE_KINDS.has(kind)) return usageShowNotice(msg, true, [regenerate]);
  return usageShowNotice(msg, true, [['Try again', usageLoad]]);
}

// The new read replaces the figures, so it drops a refresh of them, and an interrupted pull request refresh needs no repaint.
function usageBeginRead() {
  usageInterruptPullRequests();
  usageResetPages();
  Object.assign(state.usage, { refreshing: false, refreshDue: false });
  return ++state.usage.readSeq;
}

/** @param {number} id */
function usageReadIsCurrent(id) {
  return state.usage.open && state.usage.readSeq === id;
}

// Every Regenerate button: the run, then the file is read again. Figures already shown stay while it runs.
async function usageViewRegenerate() {
  if (usageFiguresShown()) {
    const running = usageRegenerate('press');
    usageSettleViewStatus();
    const ended = await running;
    const settled = await usageRunEnded(ended);
    if (settled !== null && 'status' in ended) usageNoteAllowanceSkipped(settled, ended.status);
    return;
  }
  const id = usageBeginRead();
  usageShowReadNotice('Regenerating the usage file…');
  const outcome = await usageRegenerate('press');
  if (!usageReadIsCurrent(id)) {
    usageRunEnded(outcome);
    return;
  }
  if ('unavailable' in outcome) return usageShowFailure({ kind: 'unavailable' }, true);
  if ('error' in outcome) return usageShowFailure(outcome.error, true);
  usageNoteAllowanceSkipped(await usageLoad(), outcome.status);
}

// The kinds that refuse a run before it reads any log, so it saved nothing.
const USAGE_UNREAD_RUN_KINDS = /** @type {ReadonlySet<unknown>} */ (new Set(['not-started', 'delete-in-force', 'recording-paused', 'busy']));

// What a run that no opening waits for means to the view as it now stands. A run that read the logs may have saved even
// where it then failed, so shown figures are read again in place, and its failure shows once they are; a run refused
// before reading leaves them and only settles the status. An empty file that waited for the run is read again. An opening
// read still on its way may have read the file before the run saved, so the file is read again once that read answers.
// Resolves to the id of the read whose figures it settled, or null.
/** @param {Awaited<ReturnType<typeof usageRegenerate>>} outcome @returns {Promise<number|null>} */
async function usageRunEnded(outcome) {
  const { open, extent } = state.usage;
  if (!open) return null;
  const error = 'error' in outcome ? /** @type {LiveFailure|null|undefined} */ (outcome.error) : null;
  const readLogs = !USAGE_UNREAD_RUN_KINDS.has(error?.kind);
  const waited = !usageFiguresShown();
  if (waited && !(extent && usageExtentEmpty(extent))) {
    if (readLogs) state.usage.refreshDue = true;
    return null;
  }
  // usageRegenerate leaves these two out of refreshFailure, because a read still polling must not end on them.
  if ('unavailable' in outcome) state.usage.refreshFailure = { failure: { kind: 'unavailable' } };
  else if (error?.kind === 'busy') state.usage.refreshFailure = { failure: error };
  if (waited) return usageLoad();
  if (readLogs) return usageRefreshFigures();
  usageSettleViewStatus();
  return null;
}

// Adds a run's skipped weekly allowance readings to the status of the read `id` that followed it, once that read has settled
// on figures or an empty file.
/** @param {number} id @param {UsageRunStatus} run */
function usageNoteAllowanceSkipped(id, run) {
  const message = usageAllowanceSkippedMessage(run.allowanceSkipped);
  if (!message || !usageReadIsCurrent(id) || !state.usage.extent) return;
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

// Whether the store holds neither a Turn nor an allowance reading.
/** @param {UsageExtent} extent */
function usageExtentEmpty(extent) {
  return !extent.turns && !extent.allowanceByRuntime.length;
}

// Whether each of the Tool and Repository picks is one the store no longer holds.
/** @param {UsageExtent} extent */
function usageGonePicks(extent) {
  /** @param {UsageFilter[]} names @param {UsageFilter} pick */
  const gone = (names, pick) => pick !== USAGE_FILTER_ALL && !names.includes(pick);
  return { runtime: gone(usageRuntimeNames(extent), state.usage.runtime), repo: gone(usageRepositoryNames(extent), state.usage.repo) };
}

// A Tool or Repository pick the store no longer holds goes back to All before the summary is asked for.
/** @param {UsageExtent} extent */
function usageKeepFilters(extent) {
  const gone = usageGonePicks(extent);
  if (gone.runtime) state.usage.runtime = USAGE_FILTER_ALL;
  if (gone.repo) state.usage.repo = USAGE_FILTER_ALL;
}

// Once per board, Usage opens on the loaded board's one repository when the usage file records it, and on All
// repositories for a board with none or several. The sample opens on its own repository, with its pull requests read.
/** @param {UsageExtent} extent */
function usageSeedRepository(extent) {
  state.usage.repoSeeded = true;
  const sample = usageSampleHeld();
  if (sample) {
    const [repository] = extent.repositories;
    const read = sample.pullRequests;
    state.usage.repo = repository;
    Object.assign(state.usage.pullRequests, { status: 'ready', offline: false, repository, choices: [], installationId: read.repository.installationId, read, error: '' });
    return;
  }
  const members = githubEngineeringMembers(state);
  const name = members.length === 1 ? `github.com/${members[0].nameWithOwner.toLowerCase()}` : null;
  const matches = name === null ? [] : extent.repositories.filter(recorded => recorded.toLowerCase() === name);
  state.usage.repo = matches.length === 1 ? matches[0] : USAGE_FILTER_ALL;
}

// The input is a draft until Enter or a pointer pick. Option ids index the displayed list, never file text.
function usageCloseBranch() {
  const input = /** @type {HTMLInputElement} */ (document.getElementById('usageBranch'));
  input.value = state.usage.branch === USAGE_FILTER_ALL ? '' : String(state.usage.branch);
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  /** @type {HTMLElement} */ (document.getElementById('usageBranchPanel')).hidden = true;
  if (state.usage.branchSearch) state.usage.pages.delete('branches');
  state.usage.branchSearch = '';
}

/** @param {number} index */
function usageHighlightBranch(index) {
  const input = /** @type {HTMLInputElement} */ (document.getElementById('usageBranch'));
  const options = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#usageBranchList [role="option"]'));
  options.forEach((item, i) => item.setAttribute('aria-selected', String(i === index)));
  const active = options[index];
  if (active) {
    input.setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView({ block: 'nearest' });
  } else input.removeAttribute('aria-activedescendant');
}

function usageBindBranch() {
  const input = /** @type {HTMLInputElement} */ (document.getElementById('usageBranch'));
  const panel = /** @type {HTMLElement} */ (document.getElementById('usageBranchPanel'));
  const active = () => Number(panel.querySelector('[aria-selected="true"]')?.getAttribute('data-index') ?? -1);
  /** @param {number} index */
  const pick = (index) => {
    if (index < 0) return;
    state.usage.branch = index ? state.usage.branchShown[index - 1] : USAGE_FILTER_ALL;
    usageCloseBranch();
    input.focus();
    renderUsageView();
  };
  const open = () => {
    panel.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    usagePaintBranchOptions();
  };
  input.addEventListener('click', () => {
    if (panel.hidden) {
      input.select();
      open();
    }
  });
  input.addEventListener('input', () => {
    state.usage.branchSearch = input.value;
    state.usage.pages.delete('branches');
    open();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !panel.hidden) {
      event.preventDefault();
      pick(active());
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (panel.hidden) open();
      else usageHighlightBranch(Math.max(0, Math.min(state.usage.branchShown.length, active() + (event.key === 'ArrowDown' ? 1 : -1))));
    }
  });
  panel.addEventListener('mousedown', event => {
    if (/** @type {Element} */ (event.target).closest('[role="option"]')) event.preventDefault();
  });
  panel.addEventListener('click', event => {
    const option = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('[role="option"]'));
    if (option) pick(Number(option.dataset.index));
  });
}

// The branch list holds the branches with usage in the picked range, Tool and repository, as the summary the
// figures paint from lists them, so it cannot disagree with the figures. The summary lists the first page and each
// Show more appends the next to the same list.
/** @param {UsageSummary['branches']} branches */
function usageFillBranches(branches) {
  state.usage.branchChoices = branches.items;
  const input = /** @type {HTMLInputElement} */ (document.getElementById('usageBranch'));
  if (input.getAttribute('aria-expanded') === 'false') input.value = state.usage.branch === USAGE_FILTER_ALL ? '' : String(state.usage.branch);
  usagePaintBranchOptions();
}

// Search locally only when every branch is loaded. A stale page cannot replace a newer search.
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
  const shown = picked && String(branch).toLowerCase().includes(query) && !matches.includes(String(branch)) ? [...matches, String(branch)].sort() : matches;
  state.usage.branchShown = shown;
  const input = /** @type {HTMLInputElement} */ (document.getElementById('usageBranch'));
  const list = /** @type {HTMLElement} */ (document.getElementById('usageBranchList'));
  const labels = ['All branches', ...shown.map(name => name === branch && listed.pickedHasUsage === false ? name + ' (no usage in this selection)' : name)];
  setHtml(list, html`${labels.map((label, index) => html`<div class="board-switcher-pick" role="option" id="usageBranchOption${index}" data-index="${index}">${label}</div>`)}`);
  if (input.getAttribute('aria-expanded') === 'true') {
    usageHighlightBranch(query ? (matches.length ? 1 : -1) : picked && input.value ? shown.indexOf(String(branch)) + 1 : 0);
  }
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
    if (focus) {
      input.focus();
      if (offset) usageHighlightBranch(offset + 1);
    }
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
  input.max = usageLocalDate(usageNow());
  if (from) input.value = usageLocalDate(from);
}

// Compare is off limits in a file without Turns. The custom period's two dates show only for Custom period in a file with them.
function usageSyncCompare() {
  const { extent, range, compare, compare: { mode, from, to } } = state.usage;
  const bounds = usageFiguresBounds(range, usageNow());
  const previous = usageComparisonPeriod(range.preset, bounds, { ...compare, mode: 'previous' });
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('usageCompare'));
  const { turns } = /** @type {UsageExtent} */ (extent);
  select.disabled = !turns;
  select.options[0].textContent = turns ? 'Off' : 'Unavailable until Turns are recorded';
  /** @param {Date} start @param {Date} end */
  const dates = (start, end) => {
    const year = start.getFullYear() !== usageNow().getFullYear() || start.getFullYear() !== end.getFullYear();
    const format = (/** @type {Date} */ day) => day.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: year ? 'numeric' : undefined });
    return format(start) + ' – ' + format(end);
  };
  select.options[1].textContent = previous.kind === 'previous'
    ? 'Previous ' + usageDayCount(previous.range.from, previous.range.to) + 'd (' + dates(previous.range.from, previous.range.to) + ')'
    : 'Previous period unavailable';
  const a = from && to ? dates(from, to) : previous.kind === 'previous' ? dates(previous.range.from, previous.range.to) : 'Choose dates';
  select.options[2].textContent = bounds.start && range.preset !== 'all'
    ? 'Custom · A ' + a + ' vs B ' + dates(bounds.start, bounds.end) : 'Custom period unavailable';
  /** @type {HTMLElement} */ (document.getElementById('usageCompareValue')).textContent = select.selectedOptions[0].text;
  for (const [id, day] of /** @type {[string, Date|null][]} */ ([['usageCompareStart', from], ['usageCompareEnd', to]])) {
    const input = /** @type {HTMLInputElement} */ (document.getElementById(id));
    /** @type {HTMLElement} */ (document.getElementById(`${id}Field`)).hidden = !turns || mode !== 'between';
    input.min = USAGE_FIRST_DATE;
    input.max = usageLocalDate(usageNow());
    if (day) input.value = usageLocalDate(day);
  }
}

// A date input's YYYY-MM-DD as its local midnight.
/** @param {HTMLInputElement} input */
function usageInputDay(input) {
  const [year, month, day] = input.value.split('-').map(Number);
  return usageLocalDay(year, month - 1, day);
}

// The Tool pills: All tools, then each name of the extent. A tool name is file text and may equal another pill's label, so a
// pill is read by position.
function usagePaintToolPills() {
  const { extent, runtime } = state.usage;
  const names = usageRuntimeNames(/** @type {UsageExtent} */ (extent));
  const labels = ['All tools', ...names.map((name) => USAGE_RUNTIME_LABELS.get(name) ?? name)];
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageToolPills')), html`${labels.map((label, index) => html`<button type="button" data-usage-option="${index}" aria-pressed="false">${label}</button>`)}`);
  usageSyncSwitch('usageToolPills', String(runtime === USAGE_FILTER_ALL ? 0 : names.indexOf(runtime) + 1), true);
}

// The line naming whose usage file this is, for a file that says.
function usagePaintOwner() {
  const { displayName } = /** @type {UsageExtent} */ (state.usage.extent);
  const content = /** @type {HTMLElement} */ (document.getElementById('usageViewContent'));
  content.querySelector(':scope > .usage-view-sub')?.remove();
  if (displayName !== null) insertHtml(content, 'afterbegin', html`<p class="usage-view-sub">Usage file for ${displayName}</p>`);
}

// Fits the mounted controls to the extent a refresh brought in place of `previous`. The pills and the repository rows are
// rebuilt only for changed names, and one that held focus hands it to its namesake at once, so the keyboard stays in the group.
/** @param {UsageExtent} previous */
function usageSyncExtent(previous) {
  const extent = /** @type {UsageExtent} */ (state.usage.extent);
  /** @param {(extent: UsageExtent) => UsageFilter[]} names */
  const changed = (names) => JSON.stringify(names(previous)) !== JSON.stringify(names(extent));
  usagePaintOwner();
  usageSyncCompare();
  if (changed(usageRuntimeNames)) usagePaintToolPills();
  if (changed(usageRepositoryNames)) usagePaintRepoPicker();
  const control = usagePlace?.control;
  if (control && ['usageToolPills', 'usageRepoPanel'].includes(control.area)) usageHandBackFocus(control);
}

// The controls and the frame of the figures, built once per read so a control keeps its focus while renderUsageView
// repaints the figures under it; usageSyncExtent fits them to a refresh. usageKeepFilters already fitted the picks to the extent.
function usageMountFigures() {
  const content = /** @type {HTMLElement} */ (document.getElementById('usageViewContent'));
  setHtml(content, html`
    <div class="usage-view-controls" id="usageViewControls">
      <div class="usage-scope-group usage-scope-fields">
        <div class="mc-input usage-repo-field"><label id="usageRepoLabel" for="usageRepo">Repository</label>
          <button type="button" class="btn btn-ghost usage-repo-trigger" id="usageRepo" aria-labelledby="usageRepoLabel usageRepoName" aria-haspopup="dialog" aria-expanded="false" aria-controls="usageRepoPanel"><span class="usage-repo-name" id="usageRepoName"></span>${icon('chevron-down', 'sm')}</button>
          <div class="usage-repo-panel" id="usageRepoPanel" role="dialog" aria-label="Repositories" hidden></div>
        </div>
        <div class="mc-input usage-repo-field"><label for="usageBranch">Branch</label>
          <input type="text" id="usageBranch" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="usageBranchList" placeholder="All branches" autocomplete="off">
          <div class="usage-repo-panel" id="usageBranchPanel" hidden>
            <div id="usageBranchList" role="listbox" aria-label="Branches"></div>
            <div id="usageBranchStatus" class="usage-view-sub" role="status"></div>
          </div>
        </div>
        <div class="mc-input"><label for="usageCompare">Compare</label>
          <div class="usage-compare-field"><select id="usageCompare">
            <option value="off"></option><option value="previous">Previous period</option><option value="between">Custom period</option>
          </select><span aria-hidden="true" id="usageCompareValue"></span></div>
        </div>
        <div class="mc-input" id="usageCompareStartField"><label for="usageCompareStart">Compare start</label><input id="usageCompareStart" type="date"></div>
        <div class="mc-input" id="usageCompareEndField"><label for="usageCompareEnd">Compare end</label><input id="usageCompareEnd" type="date"></div>
      </div>
      <div class="usage-scope-group">
        ${usageSwitch('usageRangePills', 'Range', [['7d', '7d'], ['14d', '14d'], ['30d', '30d']])}
        <div class="mc-input usage-range-more"><select id="usageRangeMore" aria-label="More ranges">
          <option value="">Other ranges</option><option value="all">All time</option><option value="from">From a date</option>
        </select></div>
        <div class="mc-input" id="usageFromField"><label for="usageFrom">From</label><input id="usageFrom" type="date"></div>
        <div class="period-toggle usage-switch" id="usageToolPills" role="group" aria-label="Tool"></div>
      </div>
    </div>
    `);
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageFiguresHost')), html`<div id="usageViewFigures"></div>`);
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
  /** @type {HTMLElement} */ (document.getElementById('usageSubviews')).hidden = false;
  usagePickSubview(state.usage.subview);
  /** @type {HTMLElement} */ (document.getElementById('usageRepositoryCard')).hidden = false;
  /** @type {HTMLElement} */ (document.getElementById('usagePrCostCard')).hidden = false;
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usagePrCostResult')), html`
    <div id="usagePrCostReadout"></div>
    <div id="usagePrCostKey"><div class="card-header"><p class="usage-view-sub usage-pr-key" hidden></p></div>
      <details class="talking-preview" id="usagePrCostList" hidden><summary>View plotted pull requests</summary><ul role="list"></ul></details>
    </div>
    <div class="usage-pr-plots">
      <div><h3 class="card-title" id="usagePrCostTitle" tabindex="-1">Cost per Merged PR</h3>
        <div class="usage-pr-plot" id="usagePrCostScatterHost" hidden><div class="chart-wrap">
          <canvas id="usagePrCostScatter" role="img" data-export-exclude></canvas>
          <div class="usage-pr-points"></div>
        </div></div></div>
      <div><h4 class="card-title">Cycle Time vs Equivalent Cost</h4>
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
  const rangeMore = /** @type {HTMLSelectElement} */ (document.getElementById('usageRangeMore'));
  const from = /** @type {HTMLInputElement} */ (document.getElementById('usageFrom'));
  const repo = /** @type {HTMLButtonElement} */ (document.getElementById('usageRepo'));
  const repoPanel = /** @type {HTMLElement} */ (document.getElementById('usageRepoPanel'));
  const compare = /** @type {HTMLSelectElement} */ (document.getElementById('usageCompare'));
  usageBindBranch();
  compare.value = state.usage.compare.mode;
  usagePaintOwner();
  usagePaintToolPills();
  usagePaintRepoPicker();
  usageSyncRange();
  usageSyncCompare();
  /** @param {string} preset */
  const pickRange = (preset) => {
    state.usage.range.preset = /** @type {UsageRange['preset']} */ (preset);
    if (preset === 'from' && !state.usage.range.from) state.usage.range.from = usageRangeBounds('30d', null, usageNow()).start;
    usageSyncRange();
    usageSyncCompare();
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
    state.usage.range.from = usageInputDay(from);
    usageSyncCompare();
    renderUsageView();
  });
  // A first Custom period starts as the previous period, so both dates hold a day.
  compare.addEventListener('change', () => {
    if (compare.disabled) return;
    state.usage.compare.mode = /** @type {UsageState['compare']['mode']} */ (compare.value);
    if (compare.value === 'between' && !state.usage.compare.from) {
      // Compare is enabled only with Turns, so the figures' bounds are days.
      const { start, end } = /** @type {{start: Date, end: Date}} */ (usageFiguresBounds(state.usage.range, usageNow()));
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
      usageSyncCompare();
      renderUsageView();
    });
  }
  /** @type {HTMLElement} */ (document.getElementById('usageToolPills')).addEventListener('click', (event) => {
    const option = /** @type {Element} */ (event.target).closest('button')?.dataset.usageOption;
    if (option === undefined) return;
    const index = Number(option);
    const picked = index === 0 ? USAGE_FILTER_ALL : usageRuntimeNames(/** @type {UsageExtent} */ (state.usage.extent))[index - 1];
    if (picked !== state.usage.runtime) usagePickTool(picked);
  });
  repo.addEventListener('click', () => (repoPanel.hidden ? usageRepoPanelOpen() : usageRepoPanelClose()));
  repoPanel.addEventListener('click', (event) => {
    const row = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('button'));
    if (!row) return;
    const index = Number(row.dataset.index);
    usageRepoPanelClose();
    usageSelectRepository(index === 0 ? USAGE_FILTER_ALL : usageRepositoryNames(/** @type {UsageExtent} */ (state.usage.extent))[index - 1]);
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
  usageSampleControls();
  renderUsageView();
}

// A switch option sets its `state.usage` key and runs the switch's repaint; the already-picked option does nothing.
/** @param {string} id @param {'costPeriod'|'dailyMetric'} key @param {() => void} repaint */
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
  if (state.usage.repo !== repository) usageDropPullRequests();
  state.usage.repo = repository;
  state.usage.branch = USAGE_FILTER_ALL;
  state.usage.branchSearch = '';
  usageCloseBranch();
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

// The Pricing & data popover: opening focuses the first disclosure; every close hands focus back to the trigger when it was inside.
function usagePricingOpen() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('usagePricingPop'));
  const trigger = /** @type {HTMLElement} */ (document.getElementById('usagePricingBtn'));
  panel.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  setPopoverInert(panel, true, trigger);
  panel.querySelector('summary')?.focus();
}

function usagePricingClose() {
  const panel = document.getElementById('usagePricingPop');
  if (!panel || panel.hidden) return;
  const trigger = /** @type {HTMLElement} */ (document.getElementById('usagePricingBtn'));
  setPopoverInert(panel, false, trigger);
  usageResetDelete();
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
  usageWithdrawRead();
}

function usageWithdrawRead() {
  if (!state.usage.open || !document.getElementById('usageViewFigures') || !state.usage.summary) return;
  // The held figures embed the list just dropped, so its rows go now rather than when the new figures arrive.
  Object.assign(state.usage.prTable, { rows: [], total: 0 });
  usageWithdrawPullRequestFigures(state.usage.summary);
  usagePaintPrStatus();
}

// Drops the pull request read and repaints the mounted figures.
/** @param {string} [error] */
function usageInvalidatePullRequests(error) {
  usageDropPullRequests(error);
  if (state.usage.open && document.getElementById('usageViewFigures')) renderUsageView();
}

/** @param {NonNullable<UsageState['pullRequests']['activeRead']>} active */
function usagePullRequestCurrent(active) {
  const load = state.usage.pullRequests;
  return load.activeRead === active && load.generation === active.usageGen
    && usageReadIsCurrent(active.readSeq) && state.usage.repo === active.repository
    && state.githubSignInGeneration === active.auth && state.githubLogin !== null
    && state.githubLoad.generation === active.loadGen && state.loadGeneration === active.gen;
}

// Leaving or rebuilding the view interrupts the check. Only an automatic check can carry a
// previously confirmed online list across that interruption. Explicit Cancel always resets it.
function usageInterruptPullRequests() {
  const load = state.usage.pullRequests;
  if (load.status !== 'loading' && load.status !== 'updating') return;
  const active = load.activeRead;
  const confirmed = active?.retained && usagePullRequestCurrent(active) ? load.read : null;
  usageResetPullRequests();
  if (confirmed) Object.assign(load, { status: 'ready', repository: state.usage.repo,
    installationId: confirmed.repository.installationId, read: confirmed });
}

function usageResetPullRequests(error = '') {
  const load = state.usage.pullRequests;
  state.usage.selectedPr = null;
  Object.assign(load, { generation: load.generation + 1, status: error ? 'unavailable' : 'idle', offline: false, repository: null, choices: [], installationId: null, read: null, error });
  Object.assign(state.usage.prTable, { rows: [], total: 0 });
  const active = load.activeRead;
  if (active && active.loadGen === state.githubLoad.generation && active.outstanding && active.cancel === null) {
    active.cancel = /** @type {TauriInvoke} */ (tauriInvoke())('github_project_cancel').catch(() => {});
  }
}

function usagePaintPrStatus() {
  usagePaintSpinner();
  const load = state.usage.pullRequests;
  const canonical = usageGithubRepository(state.usage.repo);
  const refresh = /** @type {HTMLButtonElement} */ (document.getElementById('usagePrLoad'));
  const cancel = /** @type {HTMLButtonElement} */ (document.getElementById('usagePrCancel'));
  const reading = load.status === 'loading' || load.status === 'updating';
  const focused = document.activeElement;
  refresh.disabled = canonical === null || !(state.githubLogin || githubOfflineEligible()) || reading;
  cancel.hidden = !reading;
  if (reading && focused === refresh) cancel.focus();
  if (!reading && focused === cancel) (refresh.disabled ? document.getElementById('usageRepo') : refresh)?.focus();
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
  usagePaintFreshness();
  /** @type {HTMLElement} */ (document.getElementById('usagePrAutoField')).hidden = canonical === null;
  /** @type {HTMLInputElement} */ (document.getElementById('usagePrAuto')).checked = usagePrAutoRefresh();
}

function usagePrAutoRefresh() {
  try { return localStorage.getItem(USAGE_PR_AUTO_KEY) === 'on'; } catch (e) { return false; }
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

/**
 * @param {UsagePullRequestRead} read
 * @param {UsageRepositoryChoice} choice
 */
function usageSameInstallation(read, choice) {
  return read.repository.id === choice.id && read.repository.installationId === choice.installationId;
}

// The saved list lookup's failures that say the database on this device could not be opened.
const USAGE_SAVED_DATA_KINDS = /** @type {ReadonlySet<unknown>} */ (new Set(['saved-data-busy', 'saved-data-unreadable']));

/** @param {'manual'|'choice'|'automatic'} [origin] */
async function usageLoadPullRequests(origin = 'manual') {
  const fromChoice = origin === 'choice';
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
    const confirmed = origin === 'automatic' && load.status === 'ready' && !load.offline ? usageHeldRead() : null;
    /** @type {NonNullable<UsageState['pullRequests']['activeRead']>} */
    const active = { loadGen: state.githubLoad.generation, gen: state.loadGeneration, auth: state.githubSignInGeneration,
      usageGen: ++load.generation, readSeq: state.usage.readSeq, repository, retained: confirmed !== null,
      projectId: state.githubProject?.id, cancel: null, outstanding: false };
    load.activeRead = active;
    // A fresh listing decides the installation choices again, so a refused one leaves none to pick.
    Object.assign(load, { status: confirmed ? 'updating' : 'loading', offline: false, error: '', read: confirmed, choices: fromChoice ? load.choices : [] });
    githubClearCiRetry();
    const current = () => usagePullRequestCurrent(active);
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
    usagePaintPrStatus();
    renderUsageView();
    /** @type {unknown} */
    let saved = null;
    let listed = false;
    let savedFailure = '';
    try {
      // The saved list is held until the listing confirms this sign-in still sees the same repository through the same installation.
      // One that cannot be opened is no reason to stop: the read goes on without it, and names it only if GitHub fails too.
      try {
        saved = fromChoice ? null : await /** @type {TauriInvoke} */ (tauriInvoke())('github_usage_saved_pull_requests', { repository: name });
      } catch (e) {
        if (!USAGE_SAVED_DATA_KINDS.has(/** @type {LiveFailure|null|undefined} */ (e)?.kind)) throw e;
        savedFailure = `${liveFailureText(GITHUB_ERRORS, e)} `;
      }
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
      // A changed repository or installation invalidates the old figures before the new read
      // starts. Even a matching disk copy cannot stand in for a different confirmed list.
      if (confirmed && (choices.length !== 1 || !usageSameInstallation(confirmed, choices[0]))) {
        Object.assign(load, { status: 'loading', repository: null, installationId: null, read: null });
        usageWithdrawRead();
        if (choices.length === 1) renderUsageView();
      }
      if (!choices.length) {
        Object.assign(load, { status: 'unavailable', offline: false, error: 'This repository is not available to this GitHub sign-in. Check the app’s repository access.' });
        return;
      }
      load.choices = choices;
      if (!fromChoice && choices.length > 1) { Object.assign(load, { status: 'idle', offline: false }); return; }
      const choice = choices[0];
      if (!confirmed && !fromChoice && usageSavedPullRequestsValid(saved, name)
        && usageSameInstallation(saved.read, choice)) {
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
      // Offline fallback still requires an eligible saved list. Never replace confirmed data with an older copy.
      if (liveUnreachable(e) && !fromChoice && (!listed || load.status === 'updating') && usageSavedPullRequestsValid(saved, name)
        && (!confirmed || usageSameInstallation(saved.read, confirmed.repository))) {
        Object.assign(load, { status: 'ready', offline: true, repository, choices: [], installationId: saved.read.repository.installationId,
          read: confirmed ?? saved.read, error: usagePrOffline(saved.login) });
        return;
      }
      const error = `PR matching unavailable. Retry. ${savedFailure}${liveFailureText(GITHUB_ERRORS, e)}`;
      if (liveSignedOut(e)) githubPaintIdle();
      Object.assign(load, { status: 'unavailable', offline: false, error, read: null });
      if (confirmed) usageWithdrawRead();
    } finally {
      // Cancellation is a native operation too. Releasing busy before its acknowledgement
      // could let that old cancel stop a resumed Project CI read instead.
      if (active.cancel) await active.cancel;
      const paint = current();
      if (load.activeRead === active) load.activeRead = null;
      if (!paint && load.generation === active.usageGen) usageInvalidatePullRequests();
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
  usagePaintPrStatus();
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
        <p class="usage-view-sub" id="usageTelemetryNotes">Needs Claude Code 2.1.212 or newer; restart Claude Code after saving. If Claude Code already sends telemetry somewhere else, this replaces that destination. Leave OTEL_EXPORTER_OTLP_COMPRESSION unset. Claude Code’s telemetry reports carry more than token counts: your email, account ids and session id, prompt and reply lengths, which tools ran and, from Claude’s desktop app, the folders a session ran in, but not your prompt text unless you turn that on in Claude Code. Flowgauge discards all of it. Whenever Flowgauge is not listening (it is closed, its usage file is not started, Delete usage data is waiting for you to press Regenerate, Recording is paused, or another program took port 14318 first), whatever program holds port 14318 receives those reports instead.</p>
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
      <span id="usageSpinner" aria-hidden="true" hidden></span>
    </div>
    <div id="usageViewStatus" class="live-connect-status" role="status" aria-live="polite"></div>
    <div id="usageViewContent"></div>
    <div class="usage-subnav" id="usageSubnav">
      ${usageSwitch('usageSubviews', 'Usage view', [['overview', 'Overview'], ['delivery', 'Delivery & PRs'], ['activity', 'Activity & Details']])}
      <div class="usage-subnav-right" id="usageSubnavRight" hidden>
        <span class="usage-pr-freshness" id="usagePrFreshness" hidden></span>
          <details class="talking-preview" id="usageGithubDetails"><summary>GitHub</summary><div id="usageGithubAuthHost"></div>
          <p class="usage-view-sub">Reads repository and PR metadata from GitHub. Your usage stays on this machine.</p></details>
        <button type="button" class="btn btn-ghost" id="usagePrLoad">Refresh pull requests</button>
        <button type="button" class="btn btn-ghost" id="usagePrCancel" hidden>Cancel pull request read</button>
        <label class="usage-pr-auto" id="usagePrAutoField" for="usagePrAuto"><input type="checkbox" id="usagePrAuto"> Refresh pull requests automatically when Usage opens</label>
      </div>
      <div>
        <button type="button" class="btn btn-ghost" id="usagePricingBtn" aria-haspopup="dialog" aria-expanded="false" aria-controls="usagePricingPop">${icon('info', 'sm')}Pricing &amp; data</button>
        <div class="usage-pricing-pop" id="usagePricingPop" role="dialog" aria-label="Pricing and data" hidden>
          <details class="talking-preview" id="usageDataPrivacy"><summary>${icon('chevron-right', 'sm')}Data &amp; privacy</summary>
            ${usageSettingsBlock()}
          </details>
          <div id="usageRepositoryResult"></div>
          <div id="usageDataQuality"></div>
          <details class="talking-preview"><summary>${icon('chevron-right', 'sm')}Token and pricing notes</summary><div id="usageTokenNotes" class="usage-token-notes"></div></details>
          <p class="usage-view-sub" id="usagePriceDate"></p>
          <details class="talking-preview" id="usagePriceSources"><summary>${icon('chevron-right', 'sm')}Price sources</summary><p class="usage-view-source" id="usageViewSource"></p></details>
          <details class="talking-preview" id="usageDataActions"><summary>${icon('chevron-right', 'sm')}Export usage</summary>
            <div class="usage-view-actions">
              <button type="button" class="btn btn-ghost" id="usageExportJsonl">Export usage file (JSONL)</button>
              <button type="button" class="btn btn-ghost" id="usageExportTurns">Export filtered Turns (CSV)</button>
            </div>
          </details>
          <p class="live-connect-status" id="usageDataStatus" role="status"></p>
          ${usageTelemetryBlock()}
          <details class="talking-preview"><summary>${icon('chevron-right', 'sm')}Delete usage data</summary>
            ${usageDeleteBlock()}
          </details>
        </div>
      </div>
    </div>
        <div id="usagePrControls" hidden>
          <div class="mc-input" id="usagePrChoiceField" hidden><label for="usagePrChoice">GitHub installation</label><select id="usagePrChoice"></select></div>
          <div id="usagePrStatus" class="live-connect-status" role="status" aria-live="polite"></div>
        </div>
    <div id="usageFiguresHost"></div>
    <div id="usageTakeaway" data-usage-subview="overview"></div>
    <div id="usageTokenFlow" data-usage-subview="overview"></div>
    <div id="usageDaily" data-usage-subview="overview"></div>
    <div id="usageAllowance" data-usage-subview="overview"></div>
    <div id="usageCostTrend" data-usage-subview="overview"></div>
    <div class="card usage-breakdowns" id="usagePrCostCard" data-usage-subview="delivery" hidden>
      <div class="card-body" id="usagePrCostResult"></div>
    </div>
    <div class="card usage-breakdowns" id="usageRepositoryCard" data-usage-subview="delivery" hidden>
      <div class="card-header"><div><h3 class="card-title">Merged Pull Requests</h3><div class="usage-cost-label">${USAGE_COST_LABEL}</div></div></div>
      <div class="card-body">
        <div class="mc-input usage-pr-search" id="usagePrSearchField" hidden>
          <div class="usage-pr-search-controls"><input id="usagePrSearch" type="search" aria-label="Search pull requests" placeholder="Title, number or tool" autocomplete="off">
          <button type="button" class="btn btn-ghost" id="usagePrPercentile" aria-pressed="false">Show above 85th percentile</button></div>
          <div id="usagePrSearchStatus" class="usage-view-sub" role="status" aria-live="polite"></div>
        </div>
        <div id="usageRepositoryTables"></div>
      </div>
    </div>
    <div class="grid usage-breakdowns" id="usageActivityTop" data-usage-subview="activity"></div>
    <div class="card usage-breakdowns" id="usageSessionCard" data-usage-subview="activity" hidden>
      <div class="card-header"><div><h3 class="card-title" id="usageSessionTitle" tabindex="-1">Largest sessions</h3><div class="card-subtitle" id="usageSessionSubtitle">Each session’s Turns in the picked range and filters</div><div class="usage-cost-label">${USAGE_COST_LABEL}</div></div>
        <div class="card-header-controls"><button type="button" class="btn btn-ghost" id="usageBackToCostTrend" hidden>Back to Cost trend</button></div></div>
      <div class="card-body" id="usageSessionResult"></div>
    </div>
    `);
  /** @type {HTMLElement} */ (section.querySelector('#usagePriceDate')).textContent = usagePriceDateLine();
  const pricingBtn = /** @type {HTMLElement} */ (section.querySelector('#usagePricingBtn'));
  pricingBtn.addEventListener('click', () => (/** @type {HTMLElement} */ (section.querySelector('#usagePricingPop')).hidden ? usagePricingOpen() : usagePricingClose()));
  /** @type {HTMLButtonElement} */ (section.querySelector('#usagePrLoad')).addEventListener('click', () => usageLoadPullRequests());
  /** @type {HTMLButtonElement} */ (section.querySelector('#usagePrCancel')).addEventListener('click', () => usageInvalidatePullRequests('Pull request read cancelled. Retry.'));
  const auto = /** @type {HTMLInputElement} */ (section.querySelector('#usagePrAuto'));
  auto.addEventListener('change', () => {
    usagePrAutoRefreshSet(auto.checked ? 'on' : 'off');
    usagePaintPrStatus();
  });
  /** @type {HTMLElement} */ (section.querySelector('#usageSubviews')).addEventListener('click', (event) => {
    const option = /** @type {Element} */ (event.target).closest('button')?.dataset.usageOption;
    if (option && option !== state.usage.subview) usagePickSubview(/** @type {UsageState['subview']} */ (option));
  });
  /** @type {HTMLElement} */ (section.querySelector('#usageViewSource')).textContent = usagePriceSourceText();
  wireUsageSettings(section);
  const actions = /** @type {HTMLElement} */ (section.querySelector('#usageDataActions'));
  // A reply that lands after a notice withdrew the actions has nothing on the page left to report on.
  /** @param {string} msg @param {boolean} isError */
  const reportAction = (msg, isError) => { if (!actions.hidden) usageSetDataStatus(msg, isError); };
  /** @type {HTMLElement} */ (section.querySelector('#usageExportJsonl')).addEventListener('click', async () => {
    reportAction(...usageExportMessage(await usageExport()));
  });
  /** @type {HTMLElement} */ (section.querySelector('#usageExportTurns')).addEventListener('click', async () => {
    const held = state.usage.summary;
    if (!held || held.key !== state.usage.summaryKey) {
      reportAction(USAGE_EXPORT_UPDATING, false);
      return;
    }
    const outcome = await usageExportTurns(held.query, held.revision);
    if (!usageStoreChanged(outcome.error)) {
      reportAction(...usageExportMessage(outcome, 'the filtered Turns as CSV'));
      return;
    }
    // The store has moved past the figures, so nothing was written and they are read again, unless they are gone.
    reportAction(USAGE_EXPORT_UPDATING, false);
    if (usageFiguresShown()) usageRefreshFigures();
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
  /** @type {HTMLSelectElement} */ (section.querySelector('#usagePrChoice')).addEventListener('change', () => usageLoadPullRequests('choice'));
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
  // Move focus off the inline action before a refresh can replace it.
  section.addEventListener('click', (event) => {
    const target = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('[data-usage-focus]'));
    if (!target) return;
    let control = /** @type {HTMLElement & {disabled?: boolean}} */ (document.getElementById(/** @type {string} */ (target.dataset.usageFocus)));
    if (control.disabled) control = /** @type {HTMLElement} */ (!state.githubLogin ? document.querySelector('#usageGithubDetails > summary') : document.getElementById('usagePrCancel'));
    const subview = /** @type {UsageState['subview']|undefined} */ (/** @type {HTMLElement|null} */ (control.closest('[data-usage-subview]'))?.dataset.usageSubview);
    if (subview) usagePickSubview(subview);
    control.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    control.focus();
    if (control.id === 'usagePrLoad') usageLoadPullRequests();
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
  section.addEventListener('pointerover', (event) => {
    const dot = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('.usage-pr-dot'));
    if (!dot) return;
    const number = dot.dataset.usagePrDot ?? dot.dataset.usagePrCycleDot;
    for (const button of section.querySelectorAll(`[data-usage-pr-dot="${number}"], [data-usage-pr-cycle-dot="${number}"]`)) button.classList.add('usage-pr-hover');
  });
  section.addEventListener('pointerout', (event) => {
    if (/** @type {Element} */ (event.target).closest('.usage-pr-dot')) {
      for (const button of section.querySelectorAll('.usage-pr-hover')) button.classList.remove('usage-pr-hover');
    }
  });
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
  const popovers = /** @type {[string, string, () => void][]} */ ([['usageBranchPanel', 'usageBranch', usageCloseBranch], ['usageRepoPanel', 'usageRepo', usageRepoPanelClose], ['usagePricingPop', 'usagePricingBtn', usagePricingClose]]);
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
      if (document.getElementById(panelId)?.hidden === false && !document.getElementById(panelId)?.contains(target) && !document.getElementById(triggerId)?.contains(target)) close();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') for (const [panelId, triggerId, close] of popovers) {
      const panel = document.getElementById(panelId);
      if (!panel || panel.hidden) continue;
      if (panelId === 'usagePricingPop' && !usageDeleteEl('usageDeleteStep').hidden) return usageCancelDelete();
      if (panelId === 'usageBranchPanel') document.getElementById(triggerId)?.focus();
      close();
    }
  });
  /** @type {HTMLElement} */ (document.getElementById('dashboardContent')).after(section);
  usagePaintRun();
  usageSampleFrame(section);
  return section;
}

// Run by applyActiveTab when the Usage tab is shown; `byReader` when the reader picked it, which lets the first read start.
// The sample has no GitHub sign-in, Recording or telemetry behind it.
/** @param {boolean} byReader */
function usageActivate(byReader) {
  closeToolsPanel();
  const section = document.getElementById('usageView') || usageViewSection();
  state.usage.open = true;
  const sampled = usageSampleBuild();
  if (!sampled) /** @type {HTMLElement} */ (document.getElementById('usageGithubAuthHost')).append(/** @type {HTMLElement} */ (document.getElementById('githubAuthControls')));
  document.body.classList.add('usage-open');
  usageWatchScrollStops(section);
  if (!sampled) usageRefreshRecording();
  state.usage.firstRead = byReader ? 'wanted' : 'idle';
  usageLoadOpening();
  if (sampled) return;
  usageTelemetryRefresh();
  if (usageTelemetryPoll.timer === null) usageTelemetryPoll.timer = setInterval(usageTelemetryRefresh, USAGE_TELEMETRY_POLL_MS);
}

// The reader picked Usage while it was already open, as a restored tab is: the first read may now start. A read still on
// its way starts it when it answers; one that already found no usage file is asked again.
function usageReaderOpened() {
  if (state.usage.firstRead !== 'idle') return;
  state.usage.firstRead = 'wanted';
  if (/** @type {LiveFailure|null} */ (state.usage.unreadable)?.kind === 'no-usage-file') usageLoadOpening();
}

// A read that opens the view, with what follows its figures.
/** @returns {Promise<void>} */
function usageLoadOpening() {
  const reading = usageLoad();
  const id = state.usage.readSeq;
  return reading.then(() => { if (usageReadIsCurrent(id) && state.usage.summary) usageAfterActivation(); });
}

// Only the stored opt-in permits an automatic GitHub read. Offline openings stay local.
function usageAfterActivation() {
  const name = usageGithubRepository(state.usage.repo);
  if (!name) return;
  if (githubOfflineEligible()) {
    if (state.usage.pullRequests.read === null) usageLoadSavedPullRequests(state.usage.repo, name);
  } else if (usagePrAutoRefresh()) usageLoadPullRequests('automatic');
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
    Object.assign(state.usage, { runtime: USAGE_FILTER_ALL, repo: USAGE_FILTER_ALL, repoSeeded: false, branch: USAGE_FILTER_ALL, branchSearch: '', compare: { mode: 'off', from: null, to: null }, sankeyOtherOpen: false });
  }
  if (!state.usage.open) return;
  const controls = document.getElementById('githubAuthControls');
  const restoreFocus = controls?.contains(document.activeElement);
  if (controls) /** @type {HTMLElement} */ (document.getElementById('githubAuthHome')).append(controls);
  // A list GitHub confirmed stays for the next opening, and any other pull request read goes. The table rows hold local
  // usage tallies, so they always go.
  const load = state.usage.pullRequests;
  if (load.status === 'ready' && !load.offline) Object.assign(state.usage.prTable, { rows: [], total: 0 });
  else if (load.status === 'loading' || load.status === 'updating') usageInterruptPullRequests();
  else usageResetPullRequests();
  // The hidden pull request controls hold installation numbers, the offline sign-in and a search count.
  /** @type {HTMLElement} */ (document.getElementById('usagePrChoice')).replaceChildren();
  /** @type {HTMLElement} */ (document.getElementById('usagePrChoiceField')).hidden = true;
  /** @type {HTMLElement} */ (document.getElementById('usagePrStatus')).textContent = '';
  /** @type {HTMLElement} */ (document.getElementById('usagePrSearchStatus')).textContent = '';
  Object.assign(state.usage, { open: false, extent: null, summary: null, summaryKey: '', unreadable: null, branchChoices: [], branchShown: [], session: null, sessionsShown: [] });
  usageResetPages();
  usageClearMoreLists();
  usagePricingClose();
  usageClearFigures();
  document.body.classList.remove('usage-open');
  liveReanchorReasonDock();
  clearInterval(/** @type {number} */ (usageTelemetryPoll.timer));
  usageTelemetryPoll.timer = null;
  usageStopWatchingScrollStops();
  usageSetViewStatus('', false);
  usageResetDelete();
  if (restoreFocus) {
    const tab = document.querySelector('#tabStrip button.active');
    (tab?.getClientRects().length ? /** @type {HTMLElement} */ (tab) : document.getElementById('brandHome'))?.focus();
  }
}
