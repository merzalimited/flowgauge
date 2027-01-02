// Checked Usage read-to-render exchange; lifecycle controls remain in 01f-usage-view.js.

/**
 * @typedef {ReturnType<typeof usageReceiveFigures>} UsageAggregate

 * @typedef {{lead: string, rest: string}} UsageEmptyMessage
 * @typedef {{maxWidth: number, ctx: CanvasRenderingContext2D, getLabelForValue: (value: number) => string,
 *   options: {ticks: {padding: number}, grid: {tickLength: number}}}} UsageCategoryScale
 * @typedef {{opacity: number, caretX: number, caretY: number, title: string[], footer: string[],
 *   dataPoints: {dataIndex: number, datasetIndex: number}[], labelColors: {backgroundColor: string}[]}} UsageChartTooltip
 * @typedef {{tally: UsageSummaryTally, lowerBound: boolean, share: string|null}} UsageModelShare
 */

const USAGE_COST_LABEL = 'Equivalent list-price API cost, not what you pay';

const USAGE_NEEDS_PROJECT = 'Needs a GitHub Project with Status history. Connect one from the start screen, then open Usage.';

const USAGE_ALLOWANCE_CHART = 'usageAllowanceChart';
const USAGE_ALLOWANCE_LIMIT = 100;
const USAGE_ALLOWANCE_REGENERATE = 'Regenerate the usage file from available logs.';
const USAGE_CHARTS = [USAGE_ALLOWANCE_CHART, 'usageDailyChart', 'usageCostTrendChart', 'usagePrCostScatter', 'usagePrCycleScatter', 'usageCostByModel'];
// A top figure of this size or more reads rounded, its exact value on hover, on focus and in its accessible name.
const USAGE_COMPACT_FROM = 1000;
/** @type {Record<'cost'|'count', Intl.NumberFormatOptions>} */
const USAGE_COMPACT_FORMATS = {
  cost: { style: 'currency', currency: 'USD', notation: 'compact', compactDisplay: 'short', maximumFractionDigits: 1 },
  count: { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 1 },
};
const USAGE_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const USAGE_CACHE_HIT_DEFINITION = 'A house definition: cache read ÷ (input + cache read + 5-minute cache write + 1-hour cache write), the share of prompt tokens served from cache. Anthropic publishes no such ratio.';
// Why a Turn has no price, and what makes it priced; the disclosure reads "<what>: <action>.".
/** @type {Record<UsageUnpricedReason, {what(n: number): string, action: string}>} */
const USAGE_UNPRICED_COPY = {
  'unknown-model': { what: (n) => `${usageTurnCount(n)} with a model Flowgauge has no price for`, action: 'update Flowgauge for new price rows' },
  'before-first-epoch': { what: (n) => `${usageTurnCount(n)} dated before ${n === 1 ? 'its' : 'their'} model’s first price`, action: 'update Flowgauge for new price rows' },
  'before-first-mapping': { what: (n) => `${usageTurnCount(n)} of codex-auto-review dated before the first OpenAI statement of the model serving auto-review`, action: 'update Flowgauge once OpenAI states the model' },
  'cache-write-ttl-unknown': { what: (n) => `${usageTurnCount(n)} with a cache write of unknown duration`, action: 'update Flowgauge' },
  'unknown-runtime': { what: (n) => `${usageTurnCount(n)} from a tool Flowgauge has no prices for`, action: 'update Flowgauge for new price rows' },
  'long-context-unknown': { what: (n) => `${usageTurnCount(n)} with incomplete prompt token counts, so the long-context rate cannot be determined`, action: 'regenerate the usage file from the original logs' },
};
// Why an amount is a lower bound, as a table's disclosure words it; `actions` are the next steps for its unpriced Turns.
/** @type {Record<UsageLowerBoundReason, {why(actions: string): SafeHtml, line(tally: UsageCostSummary): string}>} */
const USAGE_LOWER_BOUND_COPY = {
  output: { why: () => html`Output not recorded on some Turns: Claude Code wrote their transcripts without the reply's final output count, so their output tokens and output cost are missing. To record future Turns exactly, turn on Claude Code telemetry; open Pricing & data for the settings.`, line: (tally) => `Lower bound: output not recorded on ${usageTurnCount(tally.outputUnrecorded)}` },
  cache: { why: () => html`Cache fields not reported on some Turns: their cost leaves out those classes.`, line: (tally) => `Lower bound: cache fields not reported on ${usageTurnCount(tally.unreportedCache)}` },
  unlogged: { why: () => html`Antigravity charges not fully logged on some Turns: Antigravity's logs do not say whether their output count includes thinking tokens, which Google and Anthropic bill as output, and never log Gemini 3.8 Flash cache storage, so their cost may leave those charges out.`, line: (tally) => `Lower bound: Antigravity charges not fully logged on ${usageTurnCount(tally.chargesUnlogged)}` },
  unpriced: { why: (actions) => html`Unpriced Turns: costs leave them out, and a cost with no priced Turn reads Unpriced. To price them, ${actions}.`, line: (tally) => `Lower bound: ${tally.unpriced.count.toLocaleString()} of ${usageTurnCount(tally.turns)} unpriced` },
};
// What each chart's canvas is called, before the lines the chart draws under its plot.
/** @type {Record<'usageCostByModel', string>} */
const USAGE_CHART_DESCRIPTIONS = {
  usageCostByModel: 'Equivalent cost per model, split into cache read, cache write, output and input.',
};
// Cost by model's token classes in stack order.
/** @type {[keyof UsageCostClasses, string][]} */
const USAGE_COST_CLASSES = [['cacheRead', 'Cache read'], ['cacheWrite', 'Cache write'], ['output', 'Output'], ['input', 'Input']];
// Cost by model's holder grows to 176px, which holds the legend, the lines under the plot and the cost axis, plus a band per
// model of its tick's lines at Chart.js's 1.2 line height and 8px. Laid out again at that height, the ticks wrap the same,
// so the height settles. A holder in a hidden sub-view has no width to wrap the ticks to, so it is sized once shown.
// The chart is laid out at the new height in the same update rather than on the resize observer's next frame, so a
// painted chart's bars are where the pointer finds them.
/** @type {MountPlugin} */
const USAGE_COST_BY_MODEL_BAND = {
  id: 'usageCostByModelBand',
  afterLayout: (chart) => {
    const wrap = /** @type {HTMLElement} */ (chart.canvas.parentElement);
    if (!wrap.clientWidth) return;
    // scales.y.ticks is a real Chart.js member absent from the page's ChartScale (chart-payloads.d.ts).
    const { ticks } = /** @type {{ticks: {label: string|string[]}[]}} */ (/** @type {unknown} */ (chart.scales.y));
    const lineHeight = chartDefaults.font.size * 1.2;
    const height = `${Math.ceil(176 + ticks.reduce((sum, { label }) => sum + [label].flat().length * lineHeight + 8, 0))}px`;
    if (wrap.style.minHeight !== height) wrap.style.minHeight = height;
  },
  afterUpdate: (chart) => {
    if (/** @type {HTMLElement} */ (chart.canvas.parentElement).clientWidth) chart.resize();
  },
};
// The cost trend's copy and labels per granularity: the switch option and the table's first column, its caption,
// the table's Show more noun, the value axis, the canvas description, a period's name in the table and tooltip, and its tick on the axis.
/** @type {Record<UsageCostGranularity, {label: string, caption: string, noun: string, axis: string, description: string, name(start: Date): string, tick: Intl.DateTimeFormatOptions}>} */
const USAGE_COST_GRANULARITY = {
  day: { label: 'Day', caption: 'Per day', noun: 'days', axis: 'Equivalent cost per day (USD)', description: 'Equivalent cost per day; the View data table below lists the same figures.',
    name: (start) => usageFullDate(start), tick: { month: 'short', day: 'numeric' } },
  week: { label: 'Week', caption: 'Per week', noun: 'weeks', axis: 'Equivalent cost per week (USD)', description: 'Equivalent cost per week; the View data table below lists the same figures.',
    name: (start) => `Week of ${start.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`, tick: { month: 'short', day: 'numeric' } },
  month: { label: 'Month', caption: 'Per month', noun: 'months', axis: 'Equivalent cost per month (USD)', description: 'Equivalent cost per month; the View data table below lists the same figures.',
    name: (start) => start.toLocaleDateString(undefined, { year: 'numeric', month: 'long' }), tick: { month: 'short', year: 'numeric' } },
};

// Words of a week or month only partly inside the range: the key under the chart, and the lines drawn into the copied image.
const USAGE_PARTIAL_KEY = 'Partial: only days in the range, not a drop';
const USAGE_PARTIAL_LINES = ['Faded (partial) bars count only days in the range', 'A shorter partial bar is not a drop in spending'];
// Before a lower-bound amount: sighted readers see ≥, screen readers hear "At least".
const USAGE_LOWER_BOUND_MARK = html`<span class="usage-lower-bound"><span class="visually-hidden">At least </span><span aria-hidden="true">≥</span></span>`;
// The Tool filter's names for the runtimes Flowgauge reads; any other runtime shows its raw name.
const USAGE_RUNTIME_LABELS = new Map([['claude-code', 'Claude Code'], ['codex', 'Codex'], ['antigravity', 'Antigravity']]);
// A session's tool pill takes the pull request key's shape of its runtime; any other runtime is the single-tool circle.
const USAGE_RUNTIME_SHAPES = new Map([['claude-code', 'circle'], ['codex', 'rect'], ['antigravity', 'triangle']]);
// The runtimes that log weekly allowance readings.
const USAGE_ALLOWANCE_RUNTIMES = ['claude-code', 'codex'];

// How long each stage of an open took, in the milliseconds the page's clock reads. A stage the open
// never reached stays null: it is reported as absent, never as 0.
/**
 * @typedef {{outcome: 'complete'|'empty'|'failed'|'superseded', roundTripMs: number|null, parseMs: number|null, addUpMs: number|null,
 *   paintScriptMs: number|null, paintFrameMs: number|null, busyWaitMs: number, busyPolls: number, rows: number|null}} UsageOpenTiming
 */
// Longest the first frame after a mount is waited for; a window that paints no frame reports it unavailable.
const USAGE_PAINT_WAIT_MS = 5000;

// The milliseconds from `scriptEnd` to the first frame painted after it, or null when the window is
// hidden (no frame comes) or none comes within USAGE_PAINT_WAIT_MS.
/** @param {number} scriptEnd @returns {Promise<number|null>} */
function usagePaintFrameMs(scriptEnd) {
  if (document.visibilityState !== 'visible') return Promise.resolve(null);
  return new Promise((resolve) => {
    const deadline = setTimeout(() => resolve(null), USAGE_PAINT_WAIT_MS);
    requestAnimationFrame(() => setTimeout(() => {
      clearTimeout(deadline);
      resolve(performance.now() - scriptEnd);
    }, 0));
  });
}

// Pauses one poll and counts it, with the wait since `since`, in the open's timing.
/** @param {{busyWaitMs: number, busyPolls: number}} timing @param {number} since */
async function usagePauseWhileBusy(timing, since) {
  await new Promise((resolve) => setTimeout(resolve, USAGE_WAIT_POLL_MS));
  timing.busyWaitMs = performance.now() - since;
  timing.busyPolls++;
}

// Asks `cmd` until it answers anything but `busy`. A busy answer means a delete, a migration or a first scan with no
// usage file yet keeps reads out, so the call is asked again every USAGE_WAIT_POLL_MS until it answers, a run is seen
// to have failed since the call was first asked, or USAGE_WAIT_POLLS pauses have passed; `waiting` runs on the first
// pause. A failure goes to `fail`, with whether it is the run's.
// Answers the reply with its last attempt's time, or null once a failure is handed on or `current` no longer holds.
/**
 * @template {'usage_extent'|'usage_summary'|'usage_page'} C
 * @param {C} cmd @param {object} args @param {{busyWaitMs: number, busyPolls: number}} timing @param {() => boolean} current @param {() => void} waiting
 * @param {(failure: unknown, refresh: boolean) => void} fail
 * @returns {Promise<{answer: DesktopAnswers[C], ms: number}|null>}
 */
async function usageAskWhileBusy(cmd, args, timing, current, waiting, fail) {
  const firstAttempt = performance.now() - timing.busyWaitMs;
  const known = state.usage.refreshFailure;
  for (let paused = false; ; paused = true) {
    const attemptStart = performance.now();
    try {
      // The hosted demo's sample answers in place of the desktop bridge; on desktop a missing bridge fails in this catch.
      const answer = await (usageSampleBuild() ? usageSampleAnswer(cmd) : /** @type {TauriInvoke} */ (tauriInvoke())(cmd, args));
      return { answer, ms: performance.now() - attemptStart };
    } catch (rejection) {
      const failure = /** @type {{kind?: unknown}|null|undefined} */ (rejection);
      if (!current()) return null;
      if (failure?.kind !== 'busy' || timing.busyPolls === USAGE_WAIT_POLLS) {
        fail(failure, false);
        return null;
      }
      if (!paused) waiting();
      await usagePauseWhileBusy(timing, firstAttempt);
      if (!current()) return null;
      if (state.usage.refreshFailure && state.usage.refreshFailure !== known) {
        fail(state.usage.refreshFailure.failure, true);
        return null;
      }
    }
  }
}

// ── long lists: the summary answers each list's first page, and Show more asks usage_page for the next; the summary
// holds the period table and the allowance readings whole, and their Show more appends the next of their rows ──

/** @type {Record<UsagePageKey, string>} */
const USAGE_PAGE_NOUNS = {
  branches: 'branches', paths: 'paths', daySessions: 'sessions', sessionTurns: 'Turns',
  allowanceReadings: 'readings', get periods() { return USAGE_COST_GRANULARITY[state.usage.costPeriod].noun; },
};
// Each list's Show more block, kept across repaints so its status line stays mounted while its text changes, and the list
// it last showed: `count` of `total` items (null while its first page loads), and `ask`, which asks for a page from an offset.
/** @type {Map<UsagePageKey, HTMLElement>} */
const usageMoreBlocks = new Map();
/** @type {Map<UsagePageKey, {count: number|null, total: number, ask: (offset: number) => void}>} */
const usageMoreLists = new Map();

// Pages belong to the summary they were asked against: a new summary, a read, a delete and a close drop them, so a page
// still on its way no longer matches its list's seq.
/** @param {boolean} [switchingTool] */
function usageResetPages(switchingTool = false) {
  if (!switchingTool) state.usage.summary?.toolSummaries.clear();
  state.usage.pages.clear();
  state.usage.branchSearchPage = null;

}

// Leaving the Usage tab lets go of every list's Show more, whose ask holds the summary's rows.
function usageClearMoreLists() {
  for (const block of usageMoreBlocks.values()) block.remove();
  usageMoreBlocks.clear();
  usageMoreLists.clear();
}

// Asks usage_page for `list` from `offset` against the held summary, only while it answers the selection the view last asked
// for. `apply` gets the page, and whether focus moves to its first item, only while the view still asks for that summary and
// this is the list's latest request; a failure shows in the list's own block and leaves its loaded items. A store that has
// changed since that summary has no next page for it, so the figures are read again and the list starts over with them.
/**
 * @param {UsagePageKey} key @param {UsagePageList} list @param {number} offset
 * @param {(page: UsagePage<unknown>, focus: boolean) => void} apply
 */
function usageAskPage(key, list, offset, apply) {
  const held = state.usage.summary;
  if (held === null || held.key !== state.usage.summaryKey) return;
  const { pages } = state.usage;
  const seq = ++state.usage.pageSeq;
  pages.set(key, { seq, loading: true, error: null });
  usageSyncMore(key);
  const latest = () => pages.get(key)?.seq === seq;
  const current = () => state.usage.summaryKey === held.key && latest();
  /** @param {unknown} failure */
  const fail = (failure) => {
    const changed = usageStoreChanged(failure);
    if (changed) pages.delete(key);
    else pages.set(key, { seq, loading: false, error: { offset, failure } });
    usageSyncMore(key);
    if (changed) usageRefreshFigures();
  };
  usageAskWhileBusy('usage_page', { query: held.query, list, offset, revision: held.revision }, { busyWaitMs: 0, busyPolls: 0 }, current, () => {}, fail).then((reply) => {
    if (!latest()) return;
    // The view asks for another summary: the page is dropped, and the list is free again should the view come back to this one.
    if (state.usage.summaryKey !== held.key) return pages.delete(key);
    if (!reply) return;
    if (reply.answer == null) return fail({ kind: 'unavailable' });
    const focus = offset > 0 || Boolean(usageMoreBlocks.get(key)?.contains(document.activeElement));
    pages.set(key, { seq, loading: false, error: null });
    apply(reply.answer, focus);
  });
}

// Places the Show more block of `key` after `anchor` for a list showing `count` of `total` items, or null while its first page
// loads. A loaded list of one page or less has none.
/** @param {UsagePageKey} key @param {Element} anchor @param {number|null} count @param {number} total @param {(offset: number) => void} ask */
function usageMoreControl(key, anchor, count, total, ask) {
  usageMoreLists.set(key, { count, total, ask });
  let block = usageMoreBlocks.get(key);
  if (count !== null && total <= USAGE_PAGE_LENGTH && !state.usage.pages.get(key)?.error) return block?.remove();
  if (!block) {
    block = document.createElement('div');
    block.className = 'usage-more';
    setHtml(block, html`<p class="usage-view-sub" role="status"></p>`);
    // A click while the list's page is on its way asks nothing; Try again asks again from where the failed page began.
    block.addEventListener('click', ({ target }) => {
      const shown = usageMoreLists.get(key);
      const entry = state.usage.pages.get(key);
      if (!shown || !(target instanceof Element) || !target.closest('button') || entry?.loading) return;
      shown.ask(entry?.error ? entry.error.offset : shown.count ?? 0);
    });
    usageMoreBlocks.set(key, block);
  }
  const focused = block.contains(document.activeElement);
  if (anchor.nextElementSibling !== block) anchor.after(block);
  usageSyncMore(key);
  if (focused) block.querySelector('button')?.focus();
}

// Pages a table the summary holds whole: `wrap`'s table shows the first page of `rows`, of `total`, and Show more appends the
// next page into the same body and focuses the first row it added. `wire` gives the rows from an index their listeners.
/** @param {UsagePageKey} key @param {HTMLElement} wrap @param {SafeHtml[]} rows @param {number} total @param {(from: number) => void} [wire] */
function usageMoreRows(key, wrap, rows, total, wire = () => {}) {
  const body = /** @type {HTMLTableSectionElement} */ (wrap.querySelector('tbody'));
  /** @param {number} count */
  const more = (count) => usageMoreControl(key, wrap, count, total, (offset) => {
    insertHtml(body, 'beforeend', html`${rows.slice(offset, offset + USAGE_PAGE_LENGTH)}`);
    wire(offset);
    more(body.rows.length);
    body.rows[offset].focus();
  });
  more(Math.min(rows.length, USAGE_PAGE_LENGTH));
}

// Writes the block's status line and button from its list and the list's page state.
/** @param {UsagePageKey} key */
function usageSyncMore(key) {
  const block = usageMoreBlocks.get(key);
  const shown = usageMoreLists.get(key);
  if (!block || !shown) return;
  const { count, total } = shown;
  const noun = USAGE_PAGE_NOUNS[key];
  const entry = state.usage.pages.get(key);
  const error = entry?.error ?? null;
  const status = /** @type {HTMLElement} */ (block.querySelector('[role="status"]'));
  status.textContent = error ? `Couldn't load ${error.offset ? 'more ' : ''}${noun}. ${usageFriendlyError(error.failure)}`
    : count === null ? `Loading ${noun}…`
      : count < total ? `Showing ${count.toLocaleString()} of ${total.toLocaleString()} ${noun}.`
        : `All ${total.toLocaleString()} ${noun} shown.`;
  status.classList.toggle('live-connect-error', error !== null);
  const label = error ? 'Try again' : count === null || count >= total ? null
    : entry?.loading ? 'Loading…' : `Show ${Math.min(USAGE_PAGE_LENGTH, total - count).toLocaleString()} more`;
  let button = block.querySelector('button');
  if (label === null) return button?.remove();
  if (!button) {
    insertHtml(block, 'beforeend', html`<button type="button" class="btn btn-ghost" data-usage-more="${key}"></button>`);
    button = /** @type {HTMLButtonElement} */ (block.querySelector('button'));
  }
  button.textContent = label;
  if (entry?.loading) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
}

// Reads the store's extent, then the summary of the view's selection, and mounts the figures; a view closed while an
// answer was pending is left closed, and an answer superseded by a later read or regenerate is dropped. Every open then
// reports its stages through usage_open_report, whatever way it ended, without delaying itself. Resolves to the read's id.
/** @returns {Promise<number>} */
async function usageLoad() {
  const id = usageBeginRead();
  /** @type {UsageOpenTiming} */
  const timing = { outcome: 'failed', roundTripMs: null, parseMs: null, addUpMs: null, paintScriptMs: null, paintFrameMs: null, busyWaitMs: 0, busyPolls: 0, rows: null };
  try {
    await usageReadAndMount(id, timing);
  } finally {
    if (!usageReadIsCurrent(id)) Object.assign(timing, { outcome: 'superseded', roundTripMs: null });
    // u64 in the native report refuses a fraction.
    const whole = (/** @type {number|null} */ ms) => ms === null ? null : Math.round(ms);
    reportLoadTiming('usage_open_report', {
      open: id,
      outcome: timing.outcome,
      roundTripMs: whole(timing.roundTripMs),
      parseMs: whole(timing.parseMs),
      addUpMs: whole(timing.addUpMs),
      paintScriptMs: whole(timing.paintScriptMs),
      paintFrameMs: whole(timing.paintFrameMs),
      busyWaitMs: Math.round(timing.busyWaitMs),
      busyPolls: timing.busyPolls,
      rows: timing.rows,
    });
  }
  return id;
}

// Whether a read was refused because the store changed since the extent it was asked under, so the extent is asked again.
/** @param {unknown} failure */
function usageStoreChanged(failure) {
  return /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'usage-changed';
}

// The open's two calls carry its id, so Rust reports the open's read under the same id as the page's report. A store that
// changed is read again at once, as the save that changed it is most likely over; `readAgain` says this open has done so,
// and it pauses before any later new read.
/** @param {number} id @param {UsageOpenTiming} timing @param {boolean} [readAgain] @returns {Promise<void>} */
async function usageReadAndMount(id, timing, readAgain = false) {
  usageShowReadNotice('Reading the usage file…');
  const current = () => usageReadIsCurrent(id);
  const waiting = () => usageShowReadNotice(USAGE_WAITING);
  let firstReadDue = false;
  const read = await usageAskWhileBusy('usage_extent', { open: id }, timing, current, waiting, (failure, refresh) => {
    firstReadDue = !refresh && state.usage.firstRead === 'wanted' && /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'no-usage-file';
    if (!firstReadDue) usageShowFailure(failure, refresh);
  });
  if (firstReadDue) return usageFirstRead(id, timing);
  if (!read) return;
  timing.roundTripMs = read.ms;
  if (!current()) return;
  const checkStart = performance.now();
  const extent = read.answer;
  if (extent == null) return usageShowFailure({ kind: 'unavailable' }, false);
  state.usage.extent = extent;
  state.usage.unreadable = null;
  state.usage.firstRead = 'asked';
  timing.rows = extent.turns;
  usageKeepFilters(extent);
  if (!state.usage.repoSeeded) usageSeedRepository(extent);
  timing.parseMs = performance.now() - checkStart;
  const allowance = /** @type {HTMLElement} */ (document.getElementById('usageAllowance'));
  if (usageExtentEmpty(extent)) {
    // A run under way may be about to save the first Turns: usageRunEnded reads the file again when it ends.
    if (state.usage.regenerating) {
      timing.outcome = 'empty';
      return waiting();
    }
    // A run that ended after this extent was read may have saved the first Turns.
    if (state.usage.refreshDue) {
      state.usage.refreshDue = false;
      return usageReadAndMount(id, timing, readAgain);
    }
    const { refreshFailure } = state.usage;
    state.usage.refreshFailure = null;
    if (refreshFailure) return usageShowFailure(refreshFailure.failure, true);
    usageShowNotice('The usage file has no Turns yet. Use Claude Code or Codex, then Regenerate.', false, [['Regenerate usage file', () => usageViewRegenerate()]]);
    setHtml(allowance, usageAllowanceFrame());
    timing.outcome = 'empty';
    return usageRenderAllowance(usageEmptyAllowance(usageNow()));
  }
  const request = usageSummaryRequest(usageNow());
  const seq = ++state.usage.summarySeq;
  state.usage.summaryKey = request.key;
  const latest = () => current() && state.usage.summarySeq === seq;
  let changed = false;
  const reply = await usageAskWhileBusy('usage_summary', { query: request.query, revision: request.revision, open: id }, timing, latest, waiting, (failure, refresh) => {
    changed = usageStoreChanged(failure) && timing.busyPolls < USAGE_WAIT_POLLS;
    if (!changed) usageShowFailure(failure, refresh);
  });
  if (changed) {
    if (readAgain) await usagePauseWhileBusy(timing, performance.now() - timing.busyWaitMs);
    if (!latest()) return;
    return usageReadAndMount(id, timing, true);
  }
  if (!reply) return;
  timing.addUpMs = reply.ms;
  if (!latest()) return;
  if (reply.answer == null) return usageShowFailure({ kind: 'unavailable' }, false);
  const decodeStart = performance.now();
  usageResetPages();
  state.usage.summary = usageReceiveToolSummaries(reply.answer, request);
  timing.parseMs += performance.now() - decodeStart;
  const mountStart = performance.now();
  setHtml(allowance, usageAllowanceFrame());
  usageMountFigures();
  const scriptEnd = performance.now();
  timing.paintScriptMs = scriptEnd - mountStart;
  timing.outcome = 'complete';
  if (state.usage.refreshDue) usageRefreshFigures();
  else usageSettleViewStatus(timing.busyPolls ? USAGE_WAIT_DONE : '');
  timing.paintFrameMs = await usagePaintFrameMs(scriptEnd);
}

// The reader opened Usage onto no usage file: Rust reads the logs unless a delete is recorded, then the same open reads
// the new file. `busy` says another run, export, delete or Recording call was under way, so the open waits and reads again,
// which asks again if there is still no file. A first read that answers after the view moved on is a finished run to it.
/** @param {number} id @param {UsageOpenTiming} timing @returns {Promise<void>} */
async function usageFirstRead(id, timing) {
  state.usage.firstRead = 'asked';
  usageShowReadNotice('Regenerating the usage file…');
  const outcome = await usageRegenerate('open');
  if (!usageReadIsCurrent(id)) {
    usageRunEnded(outcome);
    return;
  }
  if ('unavailable' in outcome) return usageShowFailure({ kind: 'unavailable' }, true);
  if ('error' in outcome) {
    const kind = /** @type {LiveFailure|null|undefined} */ (outcome.error)?.kind;
    if (kind === 'busy' && timing.busyPolls < USAGE_WAIT_POLLS) {
      usageShowReadNotice(USAGE_WAITING);
      usageSetRun({ message: '', isError: false });
      state.usage.firstRead = 'wanted';
      await usagePauseWhileBusy(timing, performance.now() - timing.busyWaitMs);
      if (!usageReadIsCurrent(id)) return;
      return usageReadAndMount(id, timing);
    }
    return kind === 'not-started'
      ? usageShowFailure({ kind: 'no-usage-file' }, false)
      : usageShowFailure(outcome.error, true);
  }
  usageTelemetryRefresh();
  await usageReadAndMount(id, timing);
  usageNoteAllowanceSkipped(id, outcome.status);
}

// Counts the refreshes, so a newer one drops those before it.
let usageRefreshSeq = 0;

// Reads the shown figures again behind them, after a run read the logs or the store answered `usage-changed`. They keep their
// extent, filters and pages until the new summary answers, then all of it is replaced together; an unchanged store changes nothing.
// A store that changes again, or a selection changed meanwhile, starts over from the extent, the first after a pause of the
// same budget a busy store has. A newer refresh, a new read (a delete ends in one), figures gone or a close drops it.
// Resolves to the id of the read whose figures it settled, or null.
/** @returns {Promise<number|null>} */
async function usageRefreshFigures() {
  const id = state.usage.readSeq;
  const seq = ++usageRefreshSeq;
  const latest = () => usageReadIsCurrent(id) && usageRefreshSeq === seq && usageFiguresShown();
  const timing = { busyWaitMs: 0, busyPolls: 0 };
  Object.assign(state.usage, { refreshing: true, refreshDue: false });
  usageSettleViewStatus();
  for (;;) {
    /** @type {unknown} */
    let failure = { kind: 'unavailable' };
    /** @param {unknown} rejection */
    const fail = (rejection) => { failure = rejection; };
    const read = await usageAskWhileBusy('usage_extent', { open: null }, timing, latest, () => {}, fail);
    if (!latest()) return null;
    if (read?.answer == null) return usageRefreshFailed(failure);
    const extent = read.answer;
    if (extent.revision === /** @type {UsageExtent} */ (state.usage.extent).revision && usageSelectionAnswered()) {
      state.usage.refreshing = false;
      usageSettleViewStatus(USAGE_WAIT_DONE);
      return id;
    }
    const gone = usageGonePicks(extent);
    if (usageExtentEmpty(extent) || gone.runtime || gone.repo) return usageLoad();
    const request = usageSummaryRequest(usageNow(), extent);
    const reply = await usageAskWhileBusy('usage_summary', { query: request.query, revision: request.revision, open: null }, timing, latest, () => {}, fail);
    if (!latest()) return null;
    if (usageStoreChanged(failure) && timing.busyPolls < USAGE_WAIT_POLLS) {
      await usagePauseWhileBusy(timing, performance.now() - timing.busyWaitMs);
      if (!latest()) return null;
      continue;
    }
    if (reply?.answer == null) return usageRefreshFailed(failure);
    if (usageSummaryRequest(usageNow(), extent).key !== request.key) continue;
    usageResetPages();
    // A selection still being read was asked for under the old extent, so its reply is dropped.
    state.usage.summarySeq++;
    usageNotePlace();
    const previous = /** @type {UsageExtent} */ (state.usage.extent);
    Object.assign(state.usage, { extent, summary: usageReceiveToolSummaries(reply.answer, request), summaryKey: request.key, refreshing: false });
    usageSyncExtent(previous);
    usageSettleViewStatus(USAGE_WAIT_DONE);
    usageSetBusy(false);
    renderUsageView();
    return id;
  }
}

// A refresh that failed leaves the figures and says why in the status line, or in their place when they do not answer the
// selection. Its own reason is the only one shown, so the failure of the run before it is dropped.
/** @param {unknown} failure @returns {null} */
function usageRefreshFailed(failure) {
  Object.assign(state.usage, { refreshing: false, refreshFailure: null });
  if (usageSelectionAnswered()) {
    usageSetViewStatus(usageFailureText(failure, false), true);
    usagePaintSpinner(false);
  } else {
    state.usage.summarySeq++;
    usageShowFailure(failure, false);
  }
  return null;
}

// The first and last day the figures span: the picked range, or for All time the days of the store's first and last Turn.
/** @param {UsageRange} range @param {Date} now @param {UsageExtent} [extent] @returns {UsageBounds} */
function usageFiguresBounds(range, now, extent = /** @type {UsageExtent} */ (state.usage.extent)) {
  if (range.preset !== 'all') return usageRangeBounds(range.preset, range.from, now);
  const { firstMs, lastMs } = extent;
  return firstMs === null || lastMs === null ? { start: null, end: null } : { start: startOfDay(firstMs), end: startOfDay(lastMs) };
}

// The allowance days of a store with neither Turns nor readings, which asks for no summary: the range's days, all empty.
/** @param {Date} now @returns {UsageSummary['allowance']} */
function usageEmptyAllowance(now) {
  const { range } = state.usage;
  const bounds = usageRangeBounds(range.preset, range.from, now, range.to);
  const dayCount = bounds.start === null ? 0 : usageDayCount(bounds.start, bounds.end);
  return { ...bounds, dayCount, days: dayCount > USAGE_MAX_DAYS ? null : [] };
}

// A number for each pull-request read the view holds. The query carries no titles, so a read that changes only them
// would otherwise keep the held summary, whose inventory names the earlier read.
/** @type {WeakMap<UsagePullRequestRead, number>} */
const usageReadIdentities = new WeakMap();
let usageReadsNumbered = 0;

/** @param {UsagePullRequestRead|null} read @returns {number|null} */
function usageReadIdentity(read) {
  if (read === null) return null;
  let identity = usageReadIdentities.get(read);
  if (identity === undefined) usageReadIdentities.set(read, identity = ++usageReadsNumbered);
  return identity;
}

// The query for the view's selection at `now`, with the inventory its answer is read against, the revision of `extent` it is
// asked at and the key that tells it apart, the pull-request read it is answered against included. A Cost trend day the
// figures no longer list by day is left out, as its sessions can no longer be opened, and dropped with the held extent.
/** @param {Date} now @param {UsageExtent} [extent] */
function usageSummaryRequest(now, extent = /** @type {UsageExtent} */ (state.usage.extent)) {
  const usage = state.usage;
  let day = usage.costDay;
  if (day) {
    const { start, end } = usageFiguresBounds(usage.range, now, extent);
    if (usage.costPeriod !== 'day' || start === null || usageDayCount(start, end) > USAGE_MAX_DAYS || day.day < start || day.day > end) day = null;
    if (extent === usage.extent) usage.costDay = day;
  }
  const source = usageWorkItemSource();
  const load = usage.pullRequests;
  const { query, inventory } = usageSummaryQuery({
    range: usage.range, runtime: usage.runtime, repo: usage.repo, branch: usage.branch, compare: usage.compare,
    costDay: day && day.day, session: day ? day.session : usage.session, workItemStartType: USAGE_FILTER_ALL,
  }, extent, now, {
    workItems: source === null ? null : { source, items: usageLoadedWorkItems() },
    pullRequests: load.repository === usage.repo ? load.read : null,
  });
  const { revision } = extent;
  return { query, inventory, revision, key: usageSummaryKey(query, inventory, revision) };
}

/** @param {UsageSummaryQuery} query @param {UsageSummaryInventory} inventory @param {number} revision */
function usageSummaryKey(query, inventory, revision) {
  return JSON.stringify([query, usageReadIdentity(inventory.read), revision]);
}

// Each tool shares the captured inventory but needs its own full query for paging and export.
/** @param {DesktopAnswers['usage_summary']} answer @param {ReturnType<typeof usageSummaryRequest>} request */
function usageReceiveToolSummaries(answer, request) {
  const { inventory, revision } = request;
  /** @type {Map<string|null, UsageSummary>} */
  const toolSummaries = new Map();
  for (const [runtime, variant] of answer.toolSummaries) {
    const query = { ...request.query, runtime };
    toolSummaries.set(runtime, { ...usageReceiveSummary(variant, inventory), query, inventory, revision, key: usageSummaryKey(query, inventory, revision) });
  }
  return { ...usageReceiveSummary(answer, inventory), ...request, toolSummaries };
}

const USAGE_UPDATING = 'Updating the figures…';

// The figures for the view's selection: painted from the held summary when it answers that selection, else asked for once.
// Resolves true once every section shows the selection, so a focus move waits for the reply and the paint it follows; a
// selection already asked for resolves false at once, as its own reply paints, and so does a paint a newer one dropped.
/** @returns {Promise<boolean>} */
function renderUsageView() {
  const request = usageSummaryRequest(usageNow());
  const { summary, summaryKey } = state.usage;
  if (request.key !== summary?.key) {
    const next = summary?.toolSummaries.get(request.query.runtime);
    if (!summary || next?.key !== request.key) return request.key === summaryKey ? Promise.resolve(false) : usageRequestSummary(request);
    const { toolSummaries, ...previous } = summary;
    toolSummaries.delete(request.query.runtime);
    toolSummaries.set(previous.query.runtime, previous);
    usageResetPages(true);
    state.usage.summary = { ...next, toolSummaries };
  }
  if (summaryKey !== request.key) {
    // An answer already held supersedes any reply still on its way.
    state.usage.summarySeq++;
    state.usage.summaryKey = request.key;
    usageSettleViewStatus();
    usageSetBusy(false);
  }
  return usagePaintSummary();
}

// Asks for the summary of a changed selection. The held figures stay, marked busy, until the reply paints; a reply that a
// later request, read, refresh or close superseded is dropped. A store that changed since the held extent is read again from
// it, which answers this selection too. The number sent as `selection` lets Rust stop the read this one supersedes.
/** @param {ReturnType<typeof usageSummaryRequest>} request @returns {Promise<boolean>} */
async function usageRequestSummary(request) {
  const { query, inventory, revision, key } = request;
  state.usage.summary?.toolSummaries.clear();
  const readId = state.usage.readSeq;
  const seq = ++state.usage.summarySeq;
  state.usage.summaryKey = key;
  const latest = () => usageReadIsCurrent(readId) && state.usage.summarySeq === seq;
  usageSetViewStatus(USAGE_UPDATING, false);
  usageDropPendingSections();
  usageSetBusy(true);
  const reply = await usageAskWhileBusy('usage_summary', { query, revision, open: null, selection: seq }, { busyWaitMs: 0, busyPolls: 0 }, latest,
    () => usageSetViewStatus(USAGE_WAITING, false),
    (failure, refresh) => { if (usageStoreChanged(failure)) usageRefreshFigures(); else usageShowFailure(failure, refresh); });
  if (!reply || !latest()) return false;
  if (reply.answer == null) {
    usageShowFailure({ kind: 'unavailable' }, false);
    return false;
  }
  usageResetPages();
  const held = state.usage.summary;
  const next = usageReceiveToolSummaries(reply.answer, request);
  // Opening or closing a session leaves a day's list as it was, so the rows Show more appended to it stay.
  /** @param {UsageSummaryQuery} asked @param {UsageSummaryInventory} against @param {number} at */
  const listKey = (asked, against, at) => usageSummaryKey({ ...asked, session: null }, against, at);
  if (held?.costDay && next.costDay && listKey(held.query, held.inventory, held.revision) === listKey(query, inventory, revision)) next.costDay.sessions.ranked = held.costDay.sessions.ranked;
  state.usage.summary = next;
  usageSettleViewStatus();
  usageSetBusy(false);
  return usagePaintSummary();
}

// The date each vendor's price list was retrieved, for the Pricing & data popover.
function usagePriceDateLine() {
  const { 'claude-code': anthropic, codex: openai, antigravity: google } = USAGE_PRICE_SOURCES;
  return `Price lists retrieved: ${anthropic.vendor} ${anthropic.retrievedOn}, ${openai.vendor} ${openai.retrievedOn}, ${google.vendor} ${google.retrievedOn}.`;
}

/** @returns {string} */
function usagePriceSourceText() {
  const { 'claude-code': anthropic, codex: openai, antigravity: google } = USAGE_PRICE_SOURCES;
  const mapping = USAGE_CODEX_ALIASES['codex-auto-review'].map(({ effectiveFrom, model, source }) => `${model} from ${effectiveFrom} (${source})`).join(', ');
  const pages = Object.entries(openai.modelPages).map(([model, page]) => `${model} from ${page.url}, retrieved ${page.retrievedOn}`).join('; ');
  return `${anthropic.vendor} prices from ${anthropic.url}, retrieved ${anthropic.retrievedOn}. `
    + `${openai.vendor} prices from ${openai.url}, retrieved ${openai.retrievedOn}; ${pages}; Codex does not charge for cache writes (${openai.rateCard.url}, retrieved ${openai.rateCard.retrievedOn}). `
    + `codex-auto-review is priced as the model OpenAI said served auto-review on the Turn's date: ${mapping}. `
    + `${google.vendor} prices from ${google.url}, retrieved ${google.retrievedOn}; release dates from ${google.changelog.url}; thinking-level model ids from ${google.models.url}, retrieved ${google.models.retrievedOn}. `
    + 'claude-opus-5-5-high is priced as claude-opus-5-5 at Anthropic prices, a lower bound.';
}

// A positive cost that rounds to zero at its digits reads as under the smallest amount shown, never as $0.
/** @param {number} usd @param {boolean} [lowerBound] */
function usageFormatCost(usd, lowerBound = false) {
  // Small lower bounds need enough precision to show the known cost of a single priced token.
  const maximumFractionDigits = usd >= 1 ? 2 : lowerBound && usd > 0 && usd < 0.0001 ? 9 : 4;
  const options = /** @type {Intl.NumberFormatOptions} */ ({
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits,
    ...(lowerBound ? { roundingMode: 'trunc' } : {}),
  });
  /** @param {number} value */
  const format = (value) => value.toLocaleString(undefined, options);
  const text = format(usd);
  return usd > 0 && text === format(0) ? `< ${format(0.0001)}` : text;
}

/** @param {number} amount @param {number} high */
function usageCostAxisTick(amount, high) {
  return high >= 0.01 ? usageFormatCost(amount) : amount.toLocaleString(undefined, {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 10,
  });
}

// A group's cost, or "Unpriced" when none of its Turns has a price, since its $0 is no real cost.
/** @param {number} usd @param {Pick<UsageCostSummary, 'turns'|'unpriced'>} tally */
function usageCostText(usd, tally) {
  return usageAllUnpriced(tally) ? 'Unpriced' : usageFormatCost(usd);
}

// A Turn count with thousands separators, as the data-quality text and the disclosures state it.
/** @param {number} n */
function usageTurnCount(n) {
  return `${n.toLocaleString()} ${n === 1 ? 'Turn' : 'Turns'}`;
}

// '' when every Turn of the tally recorded its output count.
/** @param {Pick<UsageTally, 'outputUnrecorded'>} tally */
function usageOutputCostNote(tally) {
  return tally.outputUnrecorded ? `Output not recorded on ${usageTurnCount(tally.outputUnrecorded)}; this cost is a lower bound.` : '';
}

// A token figure's note as a block under it, or '' when every Turn of the tally recorded its output count.
/** @param {Pick<UsageTally, 'outputUnrecorded'>} tally */
function usageTokensNote(tally) {
  return tally.outputUnrecorded ? html`<span class="usage-cost-note usage-tokens-note">Output not recorded on ${usageTurnCount(tally.outputUnrecorded)}; token figures are lower bounds.</span>` : '';
}

// A figure as written below USAGE_COMPACT_FROM, the rounded text from there. A lower bound rounds down, so the rounded text
// never overstates what is known.
/** @param {number} value @param {string} exact @param {'cost'|'count'} style @param {boolean} [lowerBound] */
function usageCompactText(value, exact, style, lowerBound = false) {
  if (value < USAGE_COMPACT_FROM) return exact;
  const options = /** @type {Intl.NumberFormatOptions} */ (lowerBound ? { ...USAGE_COMPACT_FORMATS[style], roundingMode: 'trunc' } : USAGE_COMPACT_FORMATS[style]);
  return value.toLocaleString(undefined, options);
}

// A figure as written below USAGE_COMPACT_FROM; from there a button reading the rounded value, whose tip and accessible
// name carry the exact one. A lower bound says "at least". `measures` says what the figure is, so a refresh finds its button.
/** @param {number} value @param {string} exact @param {'cost'|'count'} style @param {string} measures @param {boolean} [lowerBound] */
function usageCompactFigure(value, exact, style, measures, lowerBound = false) {
  if (value < USAGE_COMPACT_FROM) return exact;
  const compact = usageCompactText(value, exact, style, lowerBound);
  return html`<button type="button" class="linklike usage-exact" data-usage-place="${measures}" data-tip="${lowerBound ? 'At least ' : ''}${exact}" aria-label="${compact}, ${lowerBound ? 'at least' : 'exactly'} ${exact}">${compact}</button>`;
}

// A cost amount, behind the lower-bound marker when it is one, rounded when `measures` names it; "Unpriced" is never marked.
/** @param {number} usd @param {UsageCostSummary} tally @param {boolean} [pricedMean] @param {string} [measures] */
function usageCostAmount(usd, tally, pricedMean = false, measures = '') {
  const text = usageCostText(usd, tally);
  const marked = text !== 'Unpriced' && usageLowerBoundReasons(tally, pricedMean).length !== 0;
  return usageCostLine(measures ? usageCompactFigure(usd, text, 'cost', measures, marked) : text, marked);
}

/** @param {string|SafeHtml} amount @param {boolean} lowerBound */
function usageCostLine(amount, lowerBound) {
  return html`<span class="usage-cost-line">${lowerBound ? USAGE_LOWER_BOUND_MARK : ''}<span class="usage-cost-amount">${amount}</span></span>`;
}

// Whether a token figure is a lower bound: its tally is missing output counts.
/** @param {Pick<UsageTally, 'outputUnrecorded'>} tally */
function usageTokensLowerBound(tally) {
  return tally.outputUnrecorded > 0;
}

// A token figure, behind the lower-bound marker when it is one.
/** @param {string|SafeHtml} text @param {Pick<UsageTally, 'outputUnrecorded'>} tally */
function usageTokenAmount(text, tally) {
  return html`${usageTokensLowerBound(tally) ? USAGE_LOWER_BOUND_MARK : ''}<span>${text}</span>`;
}

// Explain the lower-bound figures in the supplied tallies. A token-only display passes `costs` false.
// `lines` are paragraphs ahead of the reasons.
/** @param {UsageSummaryTally[]} tallies @param {boolean} [costs] @param {string[]} [lines] */
function usageReasonsDisclosure(tallies, costs = true, lines = []) {
  /** @type {UsageLowerBoundReason[]} */
  const held = ['output', 'cache', 'unlogged', 'unpriced'];
  const reasons = held.filter((reason) => (costs || reason === 'output') && tallies.some((tally) => usageLowerBoundReasons(tally).includes(reason)));
  if (!reasons.length) return html``;
  const actions = usageUnpricedActions(tallies.map(({ unpriced }) => unpriced.reasons));
  return html`<details class="usage-reasons"><summary>Why some figures are incomplete</summary>${lines.map((line) => html`<p>${line}</p>`)}<p>A figure marked ≥ is a lower bound: the full amount is at least that.</p>${reasons.map((reason) => html`<p>${USAGE_LOWER_BOUND_COPY[reason].why(actions)}</p>`)}</details>`;
}

// A cost chart's tooltip footer: the group's unpriced and output notes, never the cache note.
/** @param {UsageSummaryTally} tally */
function usageCostFooter(tally) {
  return [usageUnpricedNote(tally), usageOutputCostNote(tally)].filter(Boolean);
}

// What makes the groups' unpriced Turns priced: each action once, in reason order.
/** @param {UsageTally['unpriced']['reasons'][]} reasonCounts */
function usageUnpricedActions(reasonCounts) {
  const actions = USAGE_UNPRICED_REASONS.filter((reason) => reasonCounts.some((counts) => counts[reason]))
    .map((reason) => USAGE_UNPRICED_COPY[reason].action);
  return [...new Set(actions)].join('; ');
}

// A group's unpriced Turns with what makes them priced, or '' when every Turn is priced.
/** @param {UsageSummaryTally} tally */
function usageUnpricedNote(tally) {
  const { count, reasons } = tally.unpriced;
  if (!count) return '';
  return `${count.toLocaleString()} of ${usageTurnCount(tally.turns)} unpriced: ${usageUnpricedActions([reasons])}.`;
}

// Why each unpriced Turn has no price, and what makes it priced.
/** @param {UsageSummaryTally} tally */
function usageUnpricedDisclosure(tally) {
  const { count, reasons } = tally.unpriced;
  if (!count) return '';
  const items = USAGE_UNPRICED_REASONS.filter((reason) => reasons[reason])
    .map((reason) => html`<li>${USAGE_UNPRICED_COPY[reason].what(reasons[reason])}: ${USAGE_UNPRICED_COPY[reason].action}.</li>`);
  return html`<div class="usage-disclosure" id="usageUnpriced"><p>${count.toLocaleString()} of ${usageTurnCount(tally.turns)} unpriced; the equivalent cost leaves them out:</p><ul>${items}</ul></div>`;
}

// The Turns whose output count is missing, recovered from telemetry or never checked, and what to do; '' when none.
/** @param {UsageSummaryTally} tally */
function usageOutputDisclosure(tally) {
  const { outputUnrecorded: unrecorded, outputRecovered: recovered, outputUnchecked: unchecked, turns } = tally;
  /** @type {(string|SafeHtml)[]} */
  const sentences = [];
  if (unrecorded) {
    sentences.push(html`Output not recorded on ${unrecorded.toLocaleString()} of ${usageTurnCount(turns)}: Claude Code wrote these transcripts without the reply's final output count, so their output tokens and output cost are missing.`,
      'Equivalent cost, average cost per day and Recorded tokens for this range are lower bounds.');
  }
  if (recovered) sentences.push(`${usageTurnCount(recovered)} ${recovered === 1 ? 'was' : 'were'} recovered from Claude Code telemetry.`);
  if (unrecorded) sentences.push('To record future Turns exactly, turn on Claude Code telemetry; open Pricing & data for the settings.');
  if (unchecked) {
    sentences.push(unchecked === 1
      ? '1 Turn was read before Flowgauge checked output counts and its transcript is no longer on this machine; its output may be under-counted.'
      : `${unchecked.toLocaleString()} Turns were read before Flowgauge checked output counts and their transcripts are no longer on this machine; their output may be under-counted.`);
  }
  return sentences.length ? html`<div class="usage-disclosure" id="usageOutputUnrecorded"><p>${sentences.map((sentence, i) => html`${i ? ' ' : ''}${sentence}`)}</p></div>` : '';
}

// Turns that did not report their cache fields, and the cost figures that leaves short; '' when none.
/** @param {UsageSummaryTally} tally */
function usageCacheDisclosure(tally) {
  const { unreportedCache: unreported, turns } = tally;
  return unreported ? html`<div class="usage-disclosure" id="usageCacheUnreported"><p>Cache fields not reported on ${unreported.toLocaleString()} of ${usageTurnCount(turns)}: their cost leaves out those classes, so Equivalent cost and average cost per day are lower bounds.</p></div>` : '';
}

// Turns whose Antigravity charges are not fully logged, and the cost figures that leaves short; '' when none.
/** @param {UsageSummaryTally} tally */
function usageUnloggedDisclosure(tally) {
  const { chargesUnlogged: unlogged, turns } = tally;
  return unlogged ? html`<div class="usage-disclosure" id="usageChargesUnlogged"><p>Antigravity charges not fully logged on ${unlogged.toLocaleString()} of ${usageTurnCount(turns)}: Antigravity's logs do not say whether their output count includes thinking tokens, which Google and Anthropic bill as output, and never log Gemini 3.8 Flash cache storage, so Equivalent cost and average cost per day are lower bounds.</p></div>` : '';
}

// A tally's data-quality counts as one line.
/** @param {UsageSummaryTally} tally */
function usageQualityLine(tally) {
  const { unpriced, turns, outputUnrecorded, outputUnchecked, unreportedCache, chargesUnlogged } = tally;
  return `${unpriced.count.toLocaleString()} of ${usageTurnCount(turns)} unpriced; ${outputUnrecorded.toLocaleString()} missing output${outputUnchecked ? `; ${outputUnchecked.toLocaleString()} with unchecked output` : ''}${unreportedCache ? `; ${unreportedCache.toLocaleString()} missing cache fields` : ''}${chargesUnlogged ? `; ${chargesUnlogged.toLocaleString()} with Antigravity charges not fully logged` : ''}.`;
}

// The view's data-quality line: when anything needs explaining it is the summary of a native disclosure holding the
// unpriced, output, cache and Antigravity explanations.
/** @param {UsageSummaryTally} tally */
function usageQualitySummary(tally) {
  const line = usageQualityLine(tally);
  const explanations = [usageUnpricedDisclosure(tally), usageOutputDisclosure(tally), usageCacheDisclosure(tally), usageUnloggedDisclosure(tally)].filter(Boolean);
  return explanations.length
    ? html`<details class="usage-quality" id="usageQuality"><summary data-usage-place="usageQuality">${line}</summary>${explanations}</details>`
    : html`<p class="usage-quality" id="usageQuality">${line}</p>`;
}

/** @param {string} label @param {string|SafeHtml} value @param {string|SafeHtml} context @param {string|SafeHtml} [under] @param {SafeHtml|string} [trend] @param {SafeHtml|string} [change] */
function usageTile(label, value, context, under = '', trend = '', change = '') {
  return html`<div class="kpi"><div class="kpi-label"><span>${label}</span></div><div class="kpi-value">${value}</div>${change}${under}<div class="kpi-context">${context}</div>${trend}</div>`;
}

// The top figures are four cards. Each is a `.kpi` and, beside it rather than inside its clipping box, a popover holding the
// figure's exact breakdown; usagePlaceKpiPop opens it on the side with room, and the card's button names it.
const USAGE_NO_TOKENS_SHARE = 'No share: no recorded tokens';
const USAGE_NO_PER_PR_USAGE = 'no merged PR with usage in this range';

/** @param {number} index @param {{label: string, chip?: SafeHtml|string, value: string|SafeHtml, valueId?: string, context: string|SafeHtml, under?: string|SafeHtml, trend?: SafeHtml|string, change?: SafeHtml|string, pop: SafeHtml}} card */
function usageKpiParts(index, { label, chip = '', value, valueId = '', context, under = '', trend = '', change = '', pop }) {
  const popId = `usageKpiPop${index}`;
  return html`<div class="kpi"><div class="kpi-label"><span>${label}</span>${chip}<button type="button" class="btn btn-ghost btn-icon usage-kpi-more" aria-label="${label} details" aria-describedby="${popId}">${icon('info', 'sm')}</button></div><div class="kpi-value"${valueId ? html` id="${valueId}"` : ''}>${value}</div>${change}${under}<div class="kpi-context">${context}</div>${trend}</div>
    <div class="usage-kpi-pop" id="${popId}" role="tooltip"><div class="usage-kpi-pop-body" tabindex="0" role="region" aria-label="${label} breakdown">${pop}</div></div>`;
}

/** @param {number} index @param {Parameters<typeof usageKpiParts>[1]} card */
function usageKpiCard(index, card) {
  return html`<div class="usage-kpi" id="usageKpiCard${index}">${usageKpiParts(index, card)}</div>`;
}

// A popover's table: one tbody, its groups of rows told apart by the `usage-kpi-group` class on a group's first row.
/** @param {string} label @param {SafeHtml[]} groups */
function usageKpiTable(label, groups) {
  return html`<table class="usage-kpi-table" aria-label="${label}"><tbody>${groups}</tbody></table>`;
}

/** @param {string} runtime */
function usageKpiToolName(runtime) {
  return html`<span class="usage-kpi-dot" data-tool="${runtime}"></span>${usageFlowTool(runtime)}`;
}

// Each tool's Turns and cost over the days, or null where the range has no day-by-day figures.
/** @param {NonNullable<UsageSummary['dailyByTool']>} daily */
function usageToolSums(daily) {
  /** @type {Map<string, {turns: number, cost: number, complete: boolean}>} */
  const sums = new Map();
  for (const { runtime, turns, cost, costComplete } of daily) {
    const sum = sums.get(runtime) ?? { turns: 0, cost: 0, complete: true };
    sum.turns += turns;
    sum.cost += cost;
    sum.complete &&= costComplete;
    sums.set(runtime, sum);
  }
  return [...sums];
}

// A tool's summed cost: "Unpriced" when no Turn of the range has a price, "at least" when some are short, and never a bare $0
// for a tool whose Turns hold no price.
/** @param {number} cost @param {boolean} complete @param {Pick<UsageCostSummary, 'turns'|'unpriced'>} total */
function usageToolCostText(cost, complete, total) {
  if (usageAllUnpriced(total)) return 'Unpriced';
  if (complete) return usageFormatCost(cost);
  return cost > 0 ? `at least ${usageFormatCost(cost, true)}` : 'No priced amount recorded';
}

const USAGE_KPI_TOOLS_UNAVAILABLE = 'Per-tool figures are not available for this range.';

// A model's name as every model figure shows it; a blank one reads as not recorded, never as an empty label.
/** @param {string|null} model */
function usageModelLabel(model) {
  return model === null ? USAGE_UNATTRIBUTED_LABEL : model.trim() ? model : 'No model recorded';
}

// Each model, costliest first, with whether its cost is a lower bound and its share of the models' summed cost; a model
// has no share when that sum is 0 or none of its Turns has a price. The Equivalent cost popover and Cost by model show these.
/** @template {string|null} K @param {Map<K, UsageSummaryTally>} byModel */
function usageModelShares(byModel) {
  const models = usageRanked(byModel);
  const total = models.reduce((sum, [, { cost }]) => sum + cost, 0);
  const tenths = total > 0 ? usageShareTenths(models.map(([, { cost }]) => cost), total) : [];
  return models.map(([model, tally], i) => {
    const priced = !usageAllUnpriced(tally);
    return { model, tally, lowerBound: priced && usageLowerBoundReasons(tally).length !== 0,
      share: total > 0 && priced ? usageShareText(tally.cost / total, tenths[i]) : null };
  });
}

// A model's cost as text; a lower bound is truncated, never rounded up past the figure it is at least.
/** @param {UsageModelShare} model */
function usageModelCostText({ tally, lowerBound }) {
  return usageAllUnpriced(tally) ? 'Unpriced' : usageFormatCost(tally.cost, lowerBound);
}

/** @param {UsageModelShare} model */
function usageModelCostAmount(model) {
  return usageCostLine(usageModelCostText(model), model.lowerBound);
}

// A model's cost behind "≥ " when a lower bound, then its share when it has one, as one line of text.
/** @param {UsageModelShare} model */
function usageModelMoneyLine(model) {
  return `${model.lowerBound ? '≥ ' : ''}${usageModelCostText(model)}${model.share === null ? '' : `, ${model.share}`}`;
}

/** @param {UsageSummary} summary */
function usageCostPop(summary) {
  const { figures: { total, byModel }, dailyByTool } = summary;
  const sums = (dailyByTool ? usageToolSums(dailyByTool) : []).sort(([a, x], [b, y]) => y.cost - x.cost || a.localeCompare(b));
  const toolTotal = sums.reduce((sum, [, { cost }]) => sum + cost, 0);
  const toolTenths = toolTotal > 0 ? usageShareTenths(sums.map(([, { cost }]) => cost), toolTotal) : [];
  const tools = !dailyByTool ? html`<tr><td colspan="3">${USAGE_KPI_TOOLS_UNAVAILABLE}</td></tr>`
    : sums.map(([runtime, { cost, complete }], i) => html`<tr><th scope="row">${usageKpiToolName(runtime)}</th><td class="usage-num">${usageToolCostText(cost, complete, total)}</td><td class="usage-num">${toolTotal > 0 && (complete || cost > 0) ? usageShareText(cost / toolTotal, toolTenths[i]) : 'No share'}</td></tr>`);
  const rows = usageModelShares(byModel).map((model, i) => html`<tr${i === 0 ? html` class="usage-kpi-group"` : ''}><th scope="row">${usageModelLabel(model.model)}</th><td class="usage-num">${usageModelCostAmount(model)}</td><td class="usage-num">${model.share ?? 'No share'}</td></tr>`);
  return usageKpiTable('Equivalent cost by tool and model', [html`${tools}`, html`${rows}`]);
}

/** @param {UsageSummary} summary @param {{turnsPerPrRow: SafeHtml}} kpi */
function usageTurnsPop(summary, kpi) {
  const { figures: { total }, dailyByTool, sessionTurns } = summary;
  const sums = (dailyByTool ? usageToolSums(dailyByTool) : []).sort(([a, x], [b, y]) => y.turns - x.turns || a.localeCompare(b));
  const tools = !dailyByTool ? html`<tr><td colspan="2">${USAGE_KPI_TOOLS_UNAVAILABLE}</td></tr>`
    : sums.map(([runtime, { turns }]) => html`<tr><th scope="row">${usageKpiToolName(runtime)}</th><td class="usage-num">${turns.toLocaleString()}</td></tr>`);
  const percentiles = usageSessionPercentiles(sessionTurns);
  const sessions = html`<tr class="usage-kpi-group"><th scope="row">Sessions</th><td class="usage-num">${total.sessions.toLocaleString()}</td></tr>${percentiles
    ? html`<tr><th scope="row">Turns per session P50</th><td class="usage-num">${percentiles.p50.toFixed(1)}</td></tr><tr><th scope="row">Turns per session P85</th><td class="usage-num">${percentiles.p85.toFixed(1)}</td></tr>`
    : html`<tr><td colspan="2">No sessions in this range.</td></tr>`}<tr id="usageTurnsPerPrRow">${kpi.turnsPerPrRow}</tr>`;
  return usageKpiTable('Turns by tool and per session', [html`${tools}`, sessions]);
}

// The four billed token classes in the order the card and its popover read them.
/** @param {UsageSummaryTally} total */
function usageTokenClasses(total) {
  const { tokens } = total;
  /** @type {[string, string, number][]} */
  const classes = [['Input', 'input', tokens.input], ['Output', 'output', tokens.output], ['Cache read', 'cache-read', tokens.cacheRead],
    ['Cache write', 'cache-write', tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.cacheWrite]];
  const processed = classes.reduce((sum, [, , count]) => sum + count, 0);
  const tenths = processed ? usageShareTenths(classes.map(([, , count]) => count), processed) : [];
  return { processed, classes: classes.map(([label, key, count], i) => ({ label, key, count, share: processed ? usageShareText(count / processed, tenths[i]) : USAGE_NO_TOKENS_SHARE })) };
}

/** @param {ReturnType<typeof usageTokenClasses>['classes']} classes */
function usageTokensPop(classes) {
  return usageKpiTable('Recorded tokens by class', [html`${classes.map(({ label, count, share }) => html`<tr><th scope="row">${label}</th><td class="usage-num">${count.toLocaleString()}</td><td class="usage-num">${share}</td></tr>`)}`]);
}

// A pull request cost: "At least" a partial figure, with the digits a tiny lower bound needs.
/** @param {number} usd @param {boolean} partial */
function usagePrCostAmount(usd, partial) {
  const formatted = partial && usd > 0 && usd < 1e-9
    ? usd.toLocaleString(undefined, /** @type {Intl.NumberFormatOptions} */ ({ style: 'currency', currency: 'USD', roundingMode: 'trunc', minimumFractionDigits: 2,
      maximumFractionDigits: Math.min(20, Math.ceil(-Math.log10(usd)) + 1) }))
    : usageFormatCost(usd, partial);
  return `${partial ? 'At least ' : ''}${formatted}`;
}

// What the held pull request read adds to the cards: the Turns card's turns per pull request (its context and its popover row)
// and the whole Cost per merged PR card, each empty or worded as having no read when `read` is null.
/** @param {UsageSummary} summary @param {UsagePullRequestRead|null} read */
function usageKpiRead(summary, read) {
  const cohort = read ? /** @type {UsagePullRequestAnalysis} */ (summary.pullRequests).cohort : null;
  const perPr = cohort ? usageTurnsPerPr(cohort.costs.map(({ tally }) => tally)) : null;
  const perPrText = perPr === null ? USAGE_NO_PER_PR_USAGE : `${perPr.toFixed(1)} turns/PR`;
  /** @type {Parameters<typeof usageKpiParts>[1]} */
  let card;
  if (!cohort) {
    const reason = state.usage.repo === USAGE_FILTER_ALL ? 'Cost per merged PR needs one repository.' : 'Refresh pull requests to see cost per merged PR.';
    card = { label: 'Cost per merged PR', value: 'Not loaded', valueId: 'usageKpiPr', context: reason, pop: html`<p>${reason}</p>` };
  } else {
    const { merged, withUsage, unpriced, priced, partial, summary: costs } = cohort;
    /** @type {[string, number][]} */
    const countRows = [['Priced pull requests', priced.length], ['Lower bound', priced.filter(({ lowerBound }) => lowerBound).length], ['Unpriced', unpriced], ['Without usage', merged - withUsage]];
    const counts = countRows.map(([label, count], i) => html`<tr${i === 0 ? html` class="usage-kpi-group"` : ''}><th scope="row">${label}</th><td class="usage-num">${count.toLocaleString()}</td></tr>`);
    /** @type {[string, number][]} */
    const figureRows = costs ? [['Median', costs.median], ['85th percentile', costs.p85], ['Mean', costs.mean]] : [];
    const figures = figureRows.map(([label, usd]) => html`<tr><th scope="row">${label}</th><td class="usage-num">${usagePrCostAmount(usd, partial)}</td></tr>`);
    card = costs
      ? { label: 'Cost per merged PR', chip: html`<span class="usage-chip usage-kpi-chip">P85 ${usagePrCostAmount(costs.p85, partial)}</span>`, value: usagePrCostAmount(costs.median, partial), valueId: 'usageKpiPr',
        context: `${withUsage} of ${merged} matched, ${/** @type {number} */ (usageMedianCycleHours(priced)).toFixed(1)}h cycle`,
        pop: usageKpiTable('Cost per merged pull request', [html`${figures}`, html`${counts}`]) }
      : { label: 'Cost per merged PR', value: 'Fewer than 5 priced', valueId: 'usageKpiPr', context: `${plural(priced.length, 'priced merged PR')}; needs 5.`,
        pop: usageKpiTable('Cost per merged pull request', [html`${counts}`]) };
  }
  return {
    turnsPerPr: html`${read ? `, ${perPrText}` : ''}`,
    turnsPerPrRow: read ? html`<th scope="row">Turns per PR</th><td class="usage-num">${perPrText}</td>` : html``,
    prParts: usageKpiParts(3, card),
  };
}

// Opens a card's popover on the side with room: below its card unless the whole popover does not fit there and above has more,
// held to the room on that side so its table scrolls inside it. Measured with the cap off, once its card is hovered or focused and the popover is displayed.
/** @param {HTMLElement} card */
function usagePlaceKpiPop(card) {
  const pop = /** @type {HTMLElement} */ (card.querySelector('.usage-kpi-pop'));
  card.style.removeProperty('--usage-kpi-room');
  const gap = parseFloat(getComputedStyle(card).getPropertyValue('--usage-kpi-gap'));
  const box = card.getBoundingClientRect();
  const below = document.documentElement.clientHeight - box.bottom - gap;
  const above = box.top - gap;
  const flip = pop.offsetHeight > below && above > below;
  card.toggleAttribute('data-above', flip);
  card.style.setProperty('--usage-kpi-room', `${Math.max(0, flip ? above : below)}px`);
}

// A popover is placed when it opens and never while it is open: a click or scroll inside it must not move it or reset its table.
// Placement waits a frame as well: a focus can scroll the page after focusin, which moves the card.
/** @param {HTMLElement} card */
function usagePlaceKpiPopTwice(card) {
  usagePlaceKpiPop(card);
  requestAnimationFrame(() => usagePlaceKpiPop(card));
}

// Hover opens a closed popover unless the card already holds focus; focus arriving from outside opens it unless the card is already hovered.
/** @param {Event} event */
function usagePlaceKpiPopOf(event) {
  const card = /** @type {Element} */ (event.target).closest('.usage-kpi');
  if (!(card instanceof HTMLElement)) return;
  const opens = event.type === 'pointerenter'
    ? card === event.target && !card.matches(':focus-within')
    : !card.contains(/** @type {Node|null} */ (/** @type {FocusEvent} */ (event).relatedTarget)) && !card.matches(':hover');
  if (opens) usagePlaceKpiPopTwice(card);
}

// A card left by pointer or focus may open again; one dismissed that is still hovered or focused opens again here, so it is placed.
/** @param {Event} event */
function usageResetKpiPop(event) {
  const card = /** @type {Element} */ (event.target).closest('.usage-kpi');
  if (!(card instanceof HTMLElement) || (event.type === 'pointerleave' && card !== event.target) || !card.hasAttribute('data-dismissed')) return;
  card.removeAttribute('data-dismissed');
  // Focus moving within the card may not match :focus-within during focusout in every engine.
  if (card.matches(':is(:hover, :focus-within)') || (event.type === 'focusout' && card.contains(/** @type {Node|null} */ (/** @type {FocusEvent} */ (event).relatedTarget)))) usagePlaceKpiPopTwice(card);
}

// Escape hides the open popover, wherever focus is; focus inside the popover moves to its card's More button.
/** @param {KeyboardEvent} event */
function usageDismissKpiPop(event) {
  if (event.key !== 'Escape') return;
  for (const card of document.querySelectorAll('#usageViewFigures .usage-kpi:is(:hover, :focus-within)')) {
    if (card.querySelector('.usage-kpi-pop')?.contains(document.activeElement)) /** @type {HTMLElement} */ (card.querySelector('.usage-kpi-more')).focus();
    card.setAttribute('data-dismissed', '');
  }
}

// The path of a daily line in a 100 x 32 box: y runs from 0 at the floor to the highest value at the top, x gives each
// calendar day its own point. A null is a day not known, which breaks the line; a lone day between breaks is a short stroke.
/** @param {(number|null)[]} values */
function usageTrendPath(values) {
  const peak = Math.max(0, ...values.filter((value) => value !== null));
  /** @param {number} n */
  const round = (n) => +n.toFixed(2);
  const x = (/** @type {number} */ i) => 1 + 98 * i / (values.length - 1);
  return values.map((value, i) => {
    if (value === null) return '';
    const y = round(30 - (peak ? 28 * value / peak : 0));
    if (values[i - 1] == null && values[i + 1] == null) return `M${round(x(i) - 0.5)} ${y}H${round(x(i) + 0.5)}`;
    return `${values[i - 1] == null ? 'M' : 'L'}${round(x(i))} ${y}`;
  }).join('');
}

// The fewest calendar days a daily line is drawn for: fewer are a point or one segment, not a trend.
const USAGE_TREND_MIN_DAYS = 3;

// A tile's daily line over the picked range, one point per calendar day. `read` gives a day's value, or null when it is not
// known; `format` words a value for the line's accessible name. Where no line is drawn, a caption says why: `nothing` when
// no day has a value above zero. Days not known are named under the line.
/** @param {UsageAggregate} usage @param {string} what @param {(tally: UsageSummaryTally) => number|null} read @param {(n: number) => string} format @param {string} [nothing] */
function usageTrend(usage, what, read, format, nothing = `No daily trend: no ${what} recorded in this range. Widen the range or clear a filter.`) {
  /** @param {string} text */
  const note = (text) => html`<div class="usage-trend-slot"><p class="usage-trend-note">${text}</p></div>`;
  if (!usage.days) return note(`No daily trend: this range covers ${usage.dayCount.toLocaleString()} days, more than the ${USAGE_MAX_DAYS.toLocaleString()} the day-by-day breakdowns show. Pick a shorter range.`);
  const values = usage.days.map(({ tally }) => read(tally));
  if (values.length < USAGE_TREND_MIN_DAYS) return note(`Too short for a daily trend: this range covers ${plural(values.length, 'day')}. Pick ${USAGE_TREND_MIN_DAYS} days or more.`);
  if (!values.some(Boolean)) return note(nothing);
  const word = (/** @type {number|null} */ value) => value === null ? 'unpriced' : format(value);
  const highest = Math.max(0, ...values.filter((value) => value !== null));
  const label = `Daily ${what} over ${plural(values.length, 'day')}: first day ${word(values[0])}, last day ${word(values[values.length - 1])}, highest ${format(highest)}.`;
  const gaps = values.includes(null) ? html`<p class="usage-trend-note">Gaps mark days with only unpriced Turns.</p>` : '';
  return html`<div class="usage-trend-slot"><svg class="usage-trend" viewBox="0 0 100 32" preserveAspectRatio="none" role="img" aria-label="${label}"><path d="${usageTrendPath(values)}"/></svg>${gaps}</div>`;
}

// `controls` are the card's header controls, which the chart's copy button joins as the rightmost.
/** @param {string} name @param {string} title @param {string} subtitle @param {string} ariaLabel @param {boolean} full @param {'h3'|'h4'} headingTag @param {SafeHtml|string} [extra] @param {SafeHtml|string} [controls] */
function usageChartCard(name, title, subtitle, ariaLabel, full, headingTag, extra = '', controls = '') {
  return html`<div class="card${full ? ' grid-full' : ''}"><div class="card-header"><div><${headingTag} class="card-title">${title}</${headingTag}><div class="card-subtitle">${subtitle}</div></div>${controls ? html`<div class="card-header-controls">${controls}</div>` : ''}</div>
    <div class="card-body"><div class="chart-wrap"><canvas id="${name}" data-export-exclude role="img" aria-label="${ariaLabel}"></canvas></div>${extra}</div></div>`;
}

// A group of options with one selected, `[value, label]` each; usageSyncSwitch paints the pick and usageBindSwitch
// listens. Its buttons carry data-usage-option, never data-period, which the Throughput period listeners select.
/** @param {string} id @param {string} label @param {[string, string][]} options */
function usageSwitch(id, label, options) {
  return html`<div class="period-toggle usage-switch" id="${id}" role="group" aria-label="${label}">${options.map(([value, text]) => html`<button type="button" data-usage-option="${value}" aria-pressed="false">${text}</button>`)}</div>`;
}

// Marks the picked option of a switch and hides the whole switch when `shown` is false.
/** @param {string} id @param {string} value @param {boolean} shown */
function usageSyncSwitch(id, value, shown) {
  const group = /** @type {HTMLElement} */ (document.getElementById(id));
  group.hidden = !shown;
  for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (group.querySelectorAll('button'))) {
    const picked = button.dataset.usageOption === value;
    button.classList.toggle('active', picked);
    button.setAttribute('aria-pressed', String(picked));
  }
}

// Mount the chart holder and disclosure once so a range change keeps the canvas and the reader's open state.
/** @returns {SafeHtml} */
function usageAllowanceFrame() {
  const extra = html`<p class="usage-view-sub" id="usageAllowanceScope"></p>
    <div class="usage-chart-notes"><span id="usageAllowanceNotes"></span></div>
    <details class="talking-preview" id="usageAllowanceData" hidden><summary>${icon('chevron-right', 'sm')}View data</summary>
      <div id="usageAllowanceTable" role="region" aria-label="Weekly allowance data"></div></details>`;
  return html`<div class="grid usage-breakdowns">
    ${usageChartCard(USAGE_ALLOWANCE_CHART, 'Weekly subscription allowance', 'Highest recorded share each day, as reported by the vendor for the plan.',
      'Highest recorded weekly allowance share by day. Open View data for exact percentages and reported reset times.', true, 'h3', extra)}
  </div>`;
}

/** @param {number} seconds */
function usageAllowanceResetTime(seconds) {
  const date = new Date(seconds * 1000);
  return date.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    ...(date.getSeconds() ? { second: '2-digit' } : {}), timeZoneName: 'short',
  });
}

/** @param {number} value */
const usageAllowancePercent = (value) => `${value}%`;

/** @param {number} value */
const usageAllowanceStatus = (value) => value >= USAGE_ALLOWANCE_LIMIT ? 'Limit reached' : 'Below limit';

/** @param {Date} day */
const usageAllowanceDate = (day) => day.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

// The days the summary answered for the weekly allowance; the store's reading counts per runtime say which tools saved any.
/** @param {UsageSummary['allowance']} allowance */
function usageRenderAllowance({ start, end, dayCount, days }) {
  const { extent, range, runtime } = state.usage;
  const counts = /** @type {UsageExtent} */ (extent).allowanceByRuntime.filter(([name]) => runtime === USAGE_FILTER_ALL || name === runtime);
  const scoped = counts.reduce((sum, [, count]) => sum + count, 0);
  const scope = /** @type {HTMLElement} */ (document.getElementById('usageAllowanceScope'));
  const tool = runtime === USAGE_FILTER_ALL ? 'All tools' : usageFlowTool(runtime);
  const dates = start === null ? '' : start.getTime() === end.getTime() ? usageAllowanceDate(start) : `${usageAllowanceDate(start)} to ${usageAllowanceDate(end)}`;
  const span = range.preset === 'all' ? (dates ? `All time (${dates})` : 'All time') : dates;
  scope.textContent = `Range ${span}. Tool ${tool}.`;

  const tools = runtime === USAGE_FILTER_ALL ? USAGE_ALLOWANCE_RUNTIMES : USAGE_ALLOWANCE_RUNTIMES.filter((key) => key === runtime);
  const recordedTools = new Set(counts.map(([name]) => name));
  const unavailable = tools.filter((key) => !recordedTools.has(key))
    .map((key) => `No weekly allowance readings were saved for ${usageFlowTool(key)}.`);
  const observed = days?.flatMap(({ day, peak, resets }) => peak === null ? [] : [{ day, peak, resets }]) ?? [];
  const hits = observed.filter(({ peak }) => peak >= USAGE_ALLOWANCE_LIMIT).reverse();
  const latestHits = new Intl.ListFormat().format(hits.slice(0, 3).map(({ day }) => usageAllowanceDate(day)));
  const remaining = hits.length - 3;
  const missing = dayCount - observed.length;
  // The sample has no logs to regenerate from.
  const regenerate = usageSampleHeld() ? '' : USAGE_ALLOWANCE_REGENERATE;
  const notes = /** @type {HTMLElement} */ (document.getElementById('usageAllowanceNotes'));
  setHtml(notes, html`
    ${observed.length ? html`<span class="usage-chart-note">Dashed line marks 100%.</span>` : ''}
    ${observed.length && missing ? html`<span class="usage-chart-note">${missing.toLocaleString()} ${missing === 1 ? 'day appears as a gap' : 'days appear as gaps'} because no reading was saved.</span>` : ''}
    ${hits.length ? html`<span class="usage-chart-note">Limit reached on ${latestHits}${remaining > 0 ? ` plus ${remaining.toLocaleString()} more` : ''}.</span>` : ''}
    ${(scoped || !days) && unavailable.length ? html`<span class="usage-chart-note">${[...unavailable, regenerate].filter(Boolean).join(' ')}</span>` : ''}`);

  const details = /** @type {HTMLDetailsElement} */ (document.getElementById('usageAllowanceData'));
  const table = /** @type {HTMLElement} */ (document.getElementById('usageAllowanceTable'));
  details.hidden = !observed.length;
  table.classList.toggle('usage-table-wrap', !!observed.length);
  const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById(USAGE_ALLOWANCE_CHART));
  if (!days || !observed.length) {
    table.replaceChildren();
    usageMoreBlocks.get('allowanceReadings')?.remove();
    const message = !days ? { lead: `This range spans ${dayCount.toLocaleString()} days, more than the ${USAGE_MAX_DAYS.toLocaleString()} days the day-by-day breakdowns show.`, rest: 'Pick a shorter range.' }
      : !tools.length ? { lead: `${usageFlowTool(/** @type {string} */ (runtime))} logs no weekly allowance readings.`, rest: 'Pick Claude Code, Codex or All tools to see them.' }
      : !scoped ? { lead: unavailable.join(' '), rest: regenerate }
        : { lead: 'No weekly allowance readings in this range.', rest: 'Widen the range or pick All time.' };
    renderEmpty(USAGE_ALLOWANCE_CHART, canvas, message);
    return;
  }

  // Show more moves focus to the first row it adds.
  const rows = observed.map(({ day, peak, resets }) => html`<tr tabindex="-1"><th scope="row">${usageAllowanceDate(day)}</th>
    <td class="usage-num">${usageAllowancePercent(peak)}</td>
    <td>${resets.length ? resets.map((seconds) => html`<div>${usageAllowanceResetTime(seconds)}</div>`) : 'Reset time unavailable'}</td>
    <td>${usageAllowanceStatus(peak)}</td></tr>`);
  setHtml(table, usageTable('Weekly allowance readings', ['Date', 'Highest recorded', 'Reported reset times', 'Status'], rows.slice(0, USAGE_PAGE_LENGTH), '', {
    headCell: (label, column) => html`<th scope="col" class="${column === 1 ? 'usage-num' : ''}">${label}</th>`,
  }));
  usageMoreRows('allowanceReadings', table, rows, rows.length);
  const axes = usageAxes('x', 'Highest recorded share', usageAllowancePercent);
  upsertChart(USAGE_ALLOWANCE_CHART, canvas, {
    type: 'bar',
    data: {
      labels: days.map(({ day }) => day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })),
      datasets: [{ label: 'Highest recorded', data: days.map(({ peak }) => peak),
        backgroundColor: chartAccentHex(), borderColor: chartAccentHex(), borderWidth: 1, borderRadius: 2, maxBarThickness: 48 }],
    },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: { ...axes, y: { ...axes.y, suggestedMax: USAGE_ALLOWANCE_LIMIT } },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: {
          title: (/** @type {UsageChartItem[]} */ items) => usageAllowanceDate(days[items[0].dataIndex].day),
          label: (/** @type {UsageChartItem} */ { parsed: { y } }) => y >= USAGE_ALLOWANCE_LIMIT
            ? [usageAllowancePercent(y), usageAllowanceStatus(y)] : usageAllowancePercent(y),
        } },
      },
    },
    plugins: [{
      id: 'usageAllowanceLimit',
      afterDatasetsDraw({ ctx, scales, chartArea: { left, right } }) {
        const y = scales.y.getPixelForValue(USAGE_ALLOWANCE_LIMIT);
        ctx.save();
        ctx.strokeStyle = chartDefaults.color;
        ctx.lineWidth = 1;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(right, y);
        ctx.stroke();
        ctx.restore();
      },
    }],
  });
}

// The cost trend below the allowance, mounted once per read; its grid lets the chart shrink on resize. Its notes row and
// View data disclosure are mounted with it, so an opened one stays open across every repaint.
/** @returns {SafeHtml} */
function usageCostTrendFrame() {
  const viewData = html`<details class="talking-preview" id="usageCostData"><summary>${icon('chevron-right', 'sm')}View data</summary><div class="usage-table-wrap" id="usagePeriodTable" role="region" aria-label="Cost trend data"></div></details>`;
  const notes = html`<div class="usage-chart-notes"><span id="usageCostPeriodNotes"></span><div id="usageCostReasons"></div></div>`;
  // The sample moves by whole weeks, so its calendar months hold no whole period.
  const options = Object.entries(USAGE_COST_GRANULARITY).filter(([value]) => value !== 'month' || !usageSampleHeld())
    .map(([value, { label }]) => /** @type {[string, string]} */ ([value, label]));
  return html`<div class="grid usage-breakdowns">
    ${usageChartCard('usageCostTrendChart', 'Cost trend', USAGE_COST_LABEL, USAGE_COST_GRANULARITY[state.usage.costPeriod].description, true, 'h3', html`${notes}${viewData}`, usageSwitch('usageCostPeriodSwitch', 'Cost trend period', options))}
  </div>`;
}

// The row above Largest sessions: the heatmap and Cost by model, side by side. No section heading sits over it, so
// each card's title is an h3. The heatmap scrolls inside its own region when its cells outgrow the card.
/** @returns {SafeHtml} */
function usageActivityTopFrame() {
  const ramp = [0, 1, 2, 3, 4].map((step) => html`<span class="usage-heat-key usage-heat-${step}"></span>`);
  return html`<div class="card" id="usageHeatmapCard">
      <div class="card-header"><div><h3 class="card-title" id="usageHeatmapTitle">Weekday × Hour Activity</h3><div class="card-subtitle">Turns by weekday and hour, local time</div></div>
        <div class="card-header-controls"><div class="usage-heat-legend" aria-hidden="true">Quiet${ramp}Peak</div></div></div>
      <div class="card-body">
        <div class="flow-bar-viewport" role="region" aria-labelledby="usageHeatmapTitle" aria-describedby="usageHeatmapHint" tabindex="0"><div id="usageHeatmap"></div></div>
        <p class="flow-bar-hint" id="usageHeatmapHint">Wide charts scroll horizontally. Focus the chart and use Left or Right Arrow, or drag the scrollbar.</p>
        <p class="usage-view-sub" id="usageHeatmapPeak"></p>
      </div>
    </div>
    ${usageChartCard('usageCostByModel', 'Cost by model', 'Split by token class', USAGE_CHART_DESCRIPTIONS.usageCostByModel, false, 'h3',
      html`<details class="talking-preview" id="usageCostByModelData"><summary>${icon('chevron-right', 'sm')}View data</summary><div class="usage-table-wrap" id="usageCostByModelTable" role="region" aria-label="Cost by model data"></div></details>`)}`;
}

// A table body: `rows` are row markup; a `message` stands in their place across `columns` columns.
/** @param {number} columns @param {SafeHtml[]} rows @param {string} message */
function usageTableBody(columns, rows, message) {
  return message ? html`<tr><td colspan="${columns}" class="usage-view-empty">${message}</td></tr>` : html`${rows}`;
}

// A table named by its caption, which carries the cost label only when `costLabel` says no card header
// does, then `note`, markup of what the table counts, then one disclosure of why the `tallies` of its
// rows are lower bounds, which names only missing output when `costs` is false for a table with no cost column.
// `rows` are row markup; a `message` stands in their place. `headCell` writes a whole head cell from its label and column.
/** @param {string} name @param {string[]} head @param {SafeHtml[]} rows @param {string} message @param {{note?: string|SafeHtml, tallies?: UsageSummaryTally[], costLabel?: boolean, costs?: boolean, headCell?: (label: string, column: number) => SafeHtml}} [options] */
function usageTable(name, head, rows, message, { note = '', tallies = [], costLabel = false, costs = true, headCell = (label, column) => html`<th scope="col"${column ? html` class="usage-num"` : ''}>${label}</th>` } = {}) {
  return html`<table class="usage-table"><caption><span class="usage-table-name">${name}</span>${costLabel ? html`<span class="usage-cost-label">${USAGE_COST_LABEL}</span>` : ''}${note ? html`<span class="usage-view-sub">${note}</span>` : ''}${usageReasonsDisclosure(tallies, costs)}</caption>
    <thead><tr>${head.map(headCell)}</tr></thead><tbody>${usageTableBody(head.length, rows, message)}</tbody></table>`;
}

// A tally's cost, or `usd` worked from it, marked when it is a lower bound; `basis` is markup naming a
// ratio's denominator, and `pricedMean` says `usd` is a mean over priced Turns.
/** @param {UsageSummaryTally} tally @param {number} [usd] @param {SafeHtml|string} [basis] @param {boolean} [pricedMean] */
function usageCostCell(tally, usd = tally.cost, basis = '', pricedMean = false) {
  return html`<td class="usage-cost-figure usage-num">${usageCostAmount(usd, tally, pricedMean)}${basis}</td>`;
}

// One row of the period table; a period without Turns reads "No usage recorded", never missing data. `label` is markup.
// Show more moves focus to the first row it adds.
/** @param {SafeHtml} label @param {UsageSummaryTally} tally */
function usagePeriodRow(label, tally) {
  if (!tally.turns) return html`<tr tabindex="-1"><th scope="row">${label}</th><td colspan="3" class="usage-no-usage">No usage recorded</td></tr>`;
  return html`<tr tabindex="-1"><th scope="row">${label}</th><td class="usage-num">${tally.turns.toLocaleString()}</td><td class="usage-num">${tally.sessions.toLocaleString()}</td>${usageCostCell(tally)}</tr>`;
}

const USAGE_UNATTRIBUTED_LABEL = 'Unattributed';

// A grouping's buckets, costliest first; the null key is the Unattributed bucket.
/** @template {string|null} K @param {Map<K, UsageSummaryTally>} map */
function usageRanked(map) {
  /** @param {K} key */
  const name = (key) => (key === null ? USAGE_UNATTRIBUTED_LABEL : key);
  return [...map.entries()].sort(([ka, a], [kb, b]) => b.cost - a.cost || b.turns - a.turns || name(ka).localeCompare(name(kb)));
}

/** @param {string|null} key */
function usageGroupLabel(key) {
  return key === null ? USAGE_UNATTRIBUTED_LABEL : key;
}

// The pull request table's columns in order. A column sorts from its `first` direction on its first press, ties break
// by number ascending whatever the direction, and a pull request whose Turns are all unpriced sorts last by cost in
// both directions, since Unpriced is not zero.
/**
 * @typedef {'number'|'merged'|'tool'|'cycle'|'turns'|'rate'|'cost'} UsagePrSortKey
 * @typedef {UsagePrFact & {names: string, aboveP85: boolean, markup: (highest: number) => SafeHtml, searchText: string}} UsagePrRow
 */
/** @type {Record<UsagePrSortKey, {label: string, first: 'ascending'|'descending', value: (row: UsagePrRow) => string|number|null}>} */
const USAGE_PR_SORTS = {
  number: { label: 'Pull request', first: 'ascending', value: row => row.pr.number },
  merged: { label: 'Merged', first: 'descending', value: row => Date.parse(/** @type {string} */ (row.pr.mergedAt)) },
  tool: { label: 'Tools', first: 'ascending', value: row => row.names },
  cycle: { label: 'Cycle time', first: 'descending', value: row => row.cycleHours },
  turns: { label: 'Turns', first: 'descending', value: row => row.tally.turns },
  rate: { label: 'Cost per hour', first: 'descending', value: row => row.costPerHour },
  cost: { label: 'Equivalent cost', first: 'descending', value: row => row.cost },
};
const USAGE_PR_COLUMNS = /** @type {UsagePrSortKey[]} */ (Object.keys(USAGE_PR_SORTS));

// The one paint path of the pull request table: it rewrites the body, the sort marks and the status and leaves the head,
// the caption and an opened disclosure alone, so a focused sort button keeps its focus.
function usagePaintPrRows() {
  const held = usagePrTableFocus();
  const { search, aboveP85, sortKey, sortDirection, rows, total } = state.usage.prTable;
  const query = search.trim().toLowerCase();
  const sign = sortDirection === 'ascending' ? 1 : -1;
  const { value } = USAGE_PR_SORTS[sortKey];
  const shown = rows.filter(row => row.searchText.includes(query) && (!aboveP85 || row.aboveP85)).sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    if (x === null || y === null) return Number(x === null) - Number(y === null) || a.pr.number - b.pr.number;
    return sign * (typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y)) || a.pr.number - b.pr.number;
  });
  const table = /** @type {HTMLElement} */ (document.getElementById('usagePullRequestTable'));
  const highest = Math.max(0, ...shown.map(row => row.cost ?? 0));
  for (const head of /** @type {NodeListOf<HTMLElement>} */ (table.querySelectorAll('thead th:has([data-usage-sort])'))) {
    if (/** @type {HTMLElement} */ (head.querySelector('[data-usage-sort]')).dataset.usageSort === sortKey) head.setAttribute('aria-sort', sortDirection);
    else head.removeAttribute('aria-sort');
  }
  const empty = aboveP85 && rows.every(row => usageAllUnpriced(row.tally))
    ? 'The 85th percentile is unavailable because all matching pull request costs are unpriced. Turn off the percentile filter to see matching pull requests.'
    : query && aboveP85 ? 'No pull request matches both filters. Clear the search or turn off the percentile filter.'
      : aboveP85 ? `No pull request is above the 85th percentile. Turn off the percentile filter to see all ${total}.`
        : `No pull request matches this search. Clear the search to see all ${total}.`;
  setHtml(/** @type {HTMLElement} */ (table.querySelector('tbody:not([data-usage-pr-cost-context-body])')), usageTableBody(USAGE_PR_COLUMNS.length, shown.map(row => row.markup(highest)), shown.length ? '' : empty));
  /** @type {HTMLElement} */ (document.getElementById('usagePrSearchStatus')).textContent = query || aboveP85
    ? `Showing ${shown.length} of ${plural(total, 'pull request')}. The totals above still count all of them.` : '';
  usageApplyPrSelection();
  usageRestorePrTableFocus(held);
}

// A column head's press: another column applies its first direction, the active one flips.
/** @param {UsagePrSortKey} key */
function usageSortPrTable(key) {
  const table = state.usage.prTable;
  table.sortDirection = table.sortKey === key ? (table.sortDirection === 'ascending' ? 'descending' : 'ascending') : USAGE_PR_SORTS[key].first;
  table.sortKey = key;
  usagePaintPrRows();
}

// When the pull request list was read, as the repository summary and the cost card both say it; '' for the sample's, which
// was read from nowhere.
/** @param {UsagePullRequestRead} read @param {boolean} updating */
function usagePrCheckedText(read, updating) {
  if (usageSampleHeld()) return '';
  return `${updating ? 'Last checked' : 'Checked'} ${new Date(read.readAt).toLocaleString()}${updating ? '; updating now' : ''}.`;
}

// Every unavailable or empty state names its next step.
/** @param {UsageAggregate} usage @param {UsagePullRequestRead|null} read @param {UsagePullRequestAnalysis|null} analysis */
function usagePrCostReadout(usage, read, analysis) {
  const { range, repo, branch, runtime } = state.usage;
  /** @param {string} label @param {string} target the id of the control the button moves focus to */
  const focusButton = (label, target) => html`<button type="button" class="btn btn-ghost" data-usage-focus="${target}">${label}</button>`;
  /** @param {string} text @param {string} label @param {string} target */
  const empty = (text, label, target) => html`<p class="usage-view-empty">${text}</p>${focusButton(label, target)}`;
  const unavailable = (/** @type {SafeHtml} */ readout) => ({ readout, notes: html`` });
  if (repo === USAGE_FILTER_ALL) return unavailable(empty('Cost per merged pull request needs one GitHub repository. Pick a repository above, then load its pull requests.', 'Pick a repository', 'usageRepo'));
  if (usageGithubRepository(repo) === null) return unavailable(empty('Pull requests are read only for a GitHub repository. Pick a repository recorded as github.com/owner/name.', 'Pick a repository', 'usageRepo'));
  if (!read || !analysis) return unavailable(empty("Pull requests not loaded. Refresh pull requests to check this repository's access.", 'Refresh pull requests now', 'usagePrLoad'));
  const { scoped, cohort: { merged, withUsage, unpriced, costs, priced: plotted, partial, summary } } = analysis;
  const checkedText = usagePrCheckedText(read, state.usage.pullRequests.status === 'updating');
  const checked = checkedText && ` ${checkedText}`;
  const filtered = branch !== USAGE_FILTER_ALL ? ' for this branch' : runtime !== USAGE_FILTER_ALL ? ' for this tool' : '';
  const exclusion = unpriced ? `${unpriced.toLocaleString()} excluded with only unpriced Turns` : '';
  const coverage = merged === 0
    ? html`<p class="usage-view-empty" id="usagePrCostCoverage">${range.preset === 'all'
      ? 'No pull request in the loaded list has merged since the first recorded Turn. Refresh pull requests again once one has merged.'
      : 'No pull request was merged in the picked range. Widen the range or pick All time.'}${checked}</p>${range.preset === 'all' ? focusButton('Refresh pull requests now', 'usagePrLoad') : focusButton('Go to More ranges', 'usageRangeMore')}`
    : html`<p id="usagePrCostCoverage">${withUsage} of ${plural(merged, 'merged pull request')} ${merged === 1 ? 'has' : 'have'} recorded usage${filtered}.${checked}${unpriced && !plotted.length ? ` ${exclusion}.` : ''}</p>`;
  /** @param {number} usd */
  const amount = (usd) => usagePrCostAmount(usd, partial);
  const restrictedFilters = branch !== USAGE_FILTER_ALL || runtime !== USAGE_FILTER_ALL;
  const action = range.preset !== 'all'
    ? restrictedFilters ? 'Widen the range or clear a Tool or Branch filter to reach five.' : 'Widen the range to reach five.'
    : restrictedFilters ? 'Clear a Tool or Branch filter to reach five.' : 'Record priced usage for more merged pull requests to reach five.';
  const figures = summary ? html`<dl id="usagePrCostSummary" class="usage-pr-summary">
    <div><dt>Median</dt><dd>${amount(summary.median)}</dd></div>
    <div><dt>85th percentile</dt><dd>${amount(summary.p85)}</dd></div>
    <div><dt>Mean</dt><dd>${amount(summary.mean)}</dd></div>
    <div><dt>Total equivalent cost</dt><dd>${amount(summary.total)}</dd></div>
    <div><dt>Priced pull requests</dt><dd>${plotted.length.toLocaleString()}${exclusion ? ` (${exclusion})` : ''}</dd></div>
    <div><dt>Top three share</dt><dd>${summary.topThreeShare === null ? 'Unavailable at zero total' : usageShareText(summary.topThreeShare)}</dd></div>
  </dl>${partial && summary.topThreeShare !== null ? html`<p class="usage-view-sub">Top three share uses recorded equivalent cost. Missing costs can change it.</p>` : ''}`
    : plotted.length ? html`<p id="usagePrCostSummaryEmpty" class="usage-view-empty">Only ${plotted.length.toLocaleString()} merged pull request${plotted.length === 1 ? ' has' : 's have'} priced usage. ${action}${exclusion ? ` ${exclusion}.` : ''}</p>` : html``;
  const body = plotted.length
    ? html`<p class="usage-view-sub">The plots and table include matched Turns from before the picked range, up to each merge.</p>
      ${unpriced ? html`<p id="usagePrCostUnpriced">${unpriced === 1 ? '1 of them has only unpriced Turns, so no dot: its cost is unknown, not zero.' : `${unpriced.toLocaleString()} of them have only unpriced Turns, so no dot: their cost is unknown, not zero.`}</p>` : ''}
      ${usageReasonsDisclosure(costs.map(({ tally }) => tally))}`
    : merged === 0 ? html`` : withUsage
      ? html`<p class="usage-view-empty" id="usagePrCostEmpty">Each merged pull request with usage has only unpriced Turns, so there is no cost to plot. Why some figures are incomplete, below, says how to price them.</p>${usageReasonsDisclosure(costs.map(({ tally }) => tally))}`
      : html`<p class="usage-view-empty" id="usagePrCostEmpty">No merged pull request in the picked range has matched usage, so there is nothing to plot. Check the repository and branch filters or widen the range.</p>`;
  const reasons = usageRanked(scoped.unlinkedByReason);
  const unmatched = usage.total.turns ? html`<p id="usagePrCostUnmatched">In the picked range, ${(usage.total.turns - scoped.matched).toLocaleString()} of ${usageTurnCount(usage.total.turns)} matched no pull request.</p>` : '';
  const why = reasons.length ? html`<details class="talking-preview" id="usagePrCostUnmatchedReasons"><summary>Why Turns matched no pull request</summary><ul>${reasons.map(([reason, tally]) => html`<li>${reason}: ${usageTurnCount(tally.turns)}, ${usageCostAmount(tally.cost, tally)}</li>`)}</ul></details>` : '';
  return { readout: html`${figures}${coverage}`, notes: html`${body}${unmatched}${why}` };
}

const USAGE_PR_TOOL_KEY = [
  { shape: 'circle', label: 'Claude Code', imageLabel: 'Circle: Claude Code' },
  { shape: 'rect', label: 'Codex', imageLabel: 'Square: Codex' },
  { shape: 'triangle', label: 'Antigravity', imageLabel: 'Triangle: Antigravity' },
  { shape: 'single', label: 'Single tool', imageLabel: null },
  { shape: 'multi', label: 'Multi-tool', imageLabel: 'Halo: Multi-tool' },
];
const USAGE_PR_LOWER_BOUND_KEY = 'At least this cost: some of its Turns are unpriced, lack output or cache counts, or have Antigravity charges not fully logged';
// Corner labels clear the button's 24px box (`--space-5`).
const USAGE_PR_TARGET = 24;

/** @param {UsagePrFact} fact */
function usagePrCostPoint({ pr, cost, lowerBound, tools, primaryTool, cycleHours }) {
  const shape = primaryTool === 'claude-code' ? 'circle' : primaryTool === 'antigravity' ? 'triangle' : 'rect';
  const color = usageDailyColor(/** @type {string} */ (primaryTool));
  const usd = /** @type {number} */ (cost);
  const label = `#${pr.number} ${pr.title}: ${lowerBound ? 'at least ' : ''}${usageFormatCost(usd, lowerBound)}`;
  return { x: Date.parse(/** @type {string} */ (pr.mergedAt)), y: usd, pr, label, lowerBound, shape, color, halo: [...tools].sort().map(usageDailyColor), cycleHours,
    tools: [...tools].sort().map(usageFlowTool).join(', ') };
}
/** @typedef {ReturnType<typeof usagePrCostPoint>} UsagePrPoint */
/** @typedef {'usagePrCostScatter'|'usagePrCycleScatter'} UsagePrPlot */

/** @param {boolean} partial */
function usagePrImageLines(partial) {
  return [USAGE_COST_LABEL, ...USAGE_PR_TOOL_KEY.flatMap(({ imageLabel }) => (imageLabel ? [imageLabel] : [])), ...(partial ? ['Hollow dots mark lower-bound costs'] : [])];
}

/** @param {MountedChart<UsagePrPoint>} chart @param {readonly {x: number, y: number}[]} display */
function usagePositionPrDots(chart, display) {
  // The layer stays in place, but a repaint replaces its buttons.
  const buttons = /** @type {NodeListOf<HTMLButtonElement>} */ (chart.canvas.nextElementSibling?.querySelectorAll('.usage-pr-dot'));
  if (buttons.length !== display.length) return;
  display.forEach(({ x, y }, index) => {
    const { style } = buttons[index];
    const left = `${x}px`, top = `${y}px`;
    if (style.left !== left) style.left = left;
    if (style.top !== top) style.top = top;
  });
}

// The live Chart.js centres also anchor each button and split tool halo, including during a resize.
/** @param {UsagePrPlot} name @returns {MountPlugin<UsagePrPoint>[]} */
function usagePrMarkPlugins(name) {
  return [{
    id: `${name}DotPositions`,
    afterDraw: (chart) => {
      const marks = chart.getDatasetMeta(0).data;
      const display = marks.map(({ x, y }) => ({ x, y }));
      /** @type {NonNullable<ChartRenderPayload[UsagePrPlot]>} */ (chartRenderPayload[name]).display = display;
      usagePositionPrDots(chart, display);
      const { ctx } = chart;
      // Shared percentile lines draw after datasets. Keep the same native marks above them.
      for (const mark of marks) {
        /** @type {typeof mark & {draw(ctx: CanvasRenderingContext2D): void}} */ (mark).draw(ctx);
      }
      ctx.save();
      ctx.lineWidth = 2;
      chart.data.datasets[0].data.forEach(({ halo }, index) => {
        if (halo.length < 2) return;
        const { x, y } = display[index];
        const arc = 2 * Math.PI / halo.length;
        halo.forEach((color, i) => {
          ctx.strokeStyle = color;
          ctx.beginPath();
          ctx.arc(x, y, 8.5, i * arc, (i + 1) * arc);
          ctx.stroke();
        });
      });
      ctx.restore();
    },
  }];
}

/** @param {readonly UsagePrPoint[]} points */
function usagePrMarks(points) {
  /** @param {{raw: UsagePrPoint}} ctx */
  const pointStyle = ({ raw }) => raw.shape;
  /** @param {{raw: UsagePrPoint}} ctx */
  const pointBorderColor = ({ raw }) => raw.color;
  /** @param {{raw: UsagePrPoint}} ctx */
  const pointBackgroundColor = ({ raw }) => raw.lowerBound ? 'transparent' : raw.color;
  return { data: [...points], clip: false, pointStyle, pointRadius: 5, pointBorderWidth: 2, pointBorderColor, pointBackgroundColor };
}

/** @param {Record<string, unknown>} y @param {readonly UsagePrPoint[]} points */
function usagePrCostAxis(y, points) {
  const highest = points.reduce((max, point) => Math.max(max, point.y), 0);
  return { ...y, type: 'linear', grace: '10%', suggestedMax: highest === 0 ? 0.01 : undefined,
    ticks: { callback: (/** @type {number} */ amount) => usageCostAxisTick(amount, highest) } };
}

/** @param {HTMLCanvasElement} canvas @param {UsagePrPoint[]} points @param {UsagePullRequestAnalysis['cohort']} cohort */
function usageMountPrCostScatter(canvas, points, { partial, summary }) {
  const name = 'usagePrCostScatter';
  /** @type {NonNullable<ChartRenderPayload[typeof name]>} */
  const payload = { overlays: [{ aggregate: true, bands: summary ? [
    { p: 50, val: summary.median, color: pctText(50), dash: [4, 4] },
    { p: 85, val: summary.p85, color: pctText(85), dash: [4, 4] },
  ] : [] }], capTier: 'rank', clippedCaption: '', display: [] };
  const subtitle = usageChartSubtitle(name, 'Equivalent cost per merged pull request by merge date', usagePrImageLines(partial), false);
  const frame = scatterBaseOptions({ emptyMsg: { rest: '' }, yTitle: 'Equivalent cost (USD)', xTitle: 'Merge date',
    tooltipSuffix: '', idPrefix: name, ariaLabel: '' }, { p50: null, p70: null, p85: null, p95: null },
    { gutter: scatterGutterForCanvas(canvas, payload.overlays, payload.capTier) });
  const { x, y } = /** @type {Record<'x'|'y', Record<string, unknown>>} */ (frame.scales);
  return mountCombinedTimeScatter(name, canvas, [usagePrMarks(points)], {
    ...frame, events: [], plugins: { legend: { display: false }, tooltip: { enabled: false }, subtitle },
    scales: { x: { ...x, bounds: 'ticks', time: { minUnit: 'day' } }, y: usagePrCostAxis(y, points) },
  }, name, payload, [scatterGutterResizePlugin('usagePrCostGutterResize', name), ...usagePrMarkPlugins(name)]);
}

// The cycle scatter: each priced pull request at its hours from creation to merge and its equivalent cost, split by
// dashed lines at the median of each, drawn beneath the marks, when five or more are priced.
/** @param {HTMLCanvasElement} canvas @param {UsagePrPoint[]} points @param {{hours: number, cost: number}|null} medians @param {boolean} partial */
function usageMountPrCycleScatter(canvas, points, medians, partial) {
  const name = 'usagePrCycleScatter';
  chartRenderPayload[name] = { medians, display: [] };
  const subtitle = usageChartSubtitle(name, 'Equivalent cost per merged pull request by cycle time', usagePrImageLines(partial), false);
  const frame = scatterBaseOptions({ emptyMsg: { rest: '' }, yTitle: 'Equivalent cost (USD)', xTitle: 'Cycle time (hours)',
    tooltipSuffix: '', idPrefix: name, ariaLabel: '' }, { p50: null, p70: null, p85: null, p95: null });
  const { x, y } = /** @type {Record<'x'|'y', Record<string, unknown>>} */ (frame.scales);
  /** @type {MountPlugin<UsagePrPoint>} */
  const medianLines = {
    id: 'usagePrCycleMedians',
    beforeDatasetsDraw: (chart) => {
      const lines = /** @type {NonNullable<ChartRenderPayload[typeof name]>} */ (chartRenderPayload[name]).medians;
      if (!lines) return;
      const { ctx, chartArea: { left, top, right, bottom }, scales } = chart;
      const hours = scales.x.getPixelForValue(lines.hours), cost = scales.y.getPixelForValue(lines.cost);
      ctx.save();
      ctx.strokeStyle = pctText(50);
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (const [x1, y1, x2, y2] of [[hours, top, hours, bottom], [left, cost, right, cost]]) {
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
      ctx.restore();
    },
  };
  return upsertChart(name, canvas, {
    type: 'scatter',
    data: { datasets: [usagePrMarks(points)] },
    options: { ...frame, events: [], plugins: { legend: { display: false }, tooltip: { enabled: false }, subtitle },
      scales: { x: { ...x, type: 'linear', min: 0, ticks: { maxTicksLimit: 8, callback: (/** @type {number} */ hours) => `${hours}h` } }, y: usagePrCostAxis(y, points) } },
    plugins: [medianLines, ...usagePrMarkPlugins(name), { id: 'usagePrCycleCorners', afterDraw: usagePlacePrCorners }],
  });
}

// "Fast & lean" starts at the chart area's bottom-left and slides right along the bottom edge, then up the left edge, in
// 4px steps, until its starting corner reaches each median line; "Slow & costly" mirrors it from the top-right. Each
// stays inside the chart area, takes the first position meeting no mark's box and not the other, and is hidden where
// none is free.
/** @param {MountedChart<UsagePrPoint>} chart */
function usagePlacePrCorners(chart) {
  const { medians, display } = /** @type {NonNullable<ChartRenderPayload['usagePrCycleScatter']>} */ (chartRenderPayload.usagePrCycleScatter);
  const corners = /** @type {NodeListOf<HTMLElement>} */ (chart.canvas.nextElementSibling?.querySelectorAll('.usage-pr-corner'));
  if (!medians || !corners.length) return;
  const { chartArea: { left, top, right, bottom }, scales } = chart;
  const hours = scales.x.getPixelForValue(medians.hours), cost = scales.y.getPixelForValue(medians.cost);
  const half = USAGE_PR_TARGET / 2;
  /** @typedef {{left: number, top: number, right: number, bottom: number}} UsagePrBox */
  /** @param {UsagePrBox} a @param {UsagePrBox} b */
  const meets = (a, b) => Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
  const marks = display.map(({ x, y }) => ({ left: x - half, top: y - half, right: x + half, bottom: y + half }));
  /** @type {UsagePrBox[]} */
  const placed = [];
  corners.forEach((corner, index) => {
    const { offsetWidth: width, offsetHeight: height } = corner;
    /** @param {number} x @param {number} y */
    const at = (x, y) => ({ left: x, top: y, right: x + width, bottom: y + height });
    const candidates = [];
    if (index === 0) {
      for (let x = left; x <= hours && x + width <= right; x += 4) candidates.push(at(x, bottom - height));
      for (let y = bottom - height - 4; y + height >= cost && y >= top; y -= 4) candidates.push(at(left, y));
    } else {
      for (let x = right - width; x + width >= hours && x >= left; x -= 4) candidates.push(at(x, top));
      for (let y = top + 4; y <= cost && y + height <= bottom; y += 4) candidates.push(at(right - width, y));
    }
    const box = candidates.find((candidate) => !marks.some((mark) => meets(candidate, mark)) && !placed.some((other) => meets(candidate, other)));
    const visibility = box ? '' : 'hidden';
    if (corner.style.visibility !== visibility) corner.style.visibility = visibility;
    if (!box) return;
    placed.push(box);
    const x = `${box.left}px`, y = `${box.top}px`;
    if (corner.style.left !== x) corner.style.left = x;
    if (corner.style.top !== y) corner.style.top = y;
  });
}

/** @param {UsageAggregate} usage @param {UsagePullRequestRead|null} read @param {UsagePullRequestAnalysis|null} analysis */
function usageRenderPrCosts(usage, read, analysis) {
  const card = /** @type {HTMLElement} */ (document.getElementById('usagePrCostCard'));
  const result = /** @type {HTMLElement} */ (document.getElementById('usagePrCostResult'));
  const hosts = ['usagePrCostScatterHost', 'usagePrCycleScatterHost'].map((id) => /** @type {HTMLElement} */ (document.getElementById(id)));
  const key = /** @type {HTMLElement} */ (result.querySelector('.usage-pr-key'));
  const list = /** @type {HTMLDetailsElement} */ (document.getElementById('usagePrCostList'));
  const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('usagePrCostScatter'));
  const cycleCanvas = /** @type {HTMLCanvasElement} */ (document.getElementById('usagePrCycleScatter'));
  const layer = /** @type {HTMLElement} */ (canvas.nextElementSibling);
  const cycleLayer = /** @type {HTMLElement} */ (cycleCanvas.nextElementSibling);

  const disclosures = ['.usage-reasons', '#usagePrCostUnmatchedReasons', '#usagePrCostList'];
  const opened = disclosures.filter(selector => result.querySelector(selector)?.hasAttribute('open'));
  const active = document.activeElement;
  const held = active instanceof HTMLElement && card.contains(active) ? active : null;
  const heldData = ['data-usage-pr-dot', 'data-usage-pr-cycle-dot', 'data-usage-pr-list', 'data-usage-pick', 'data-usage-focus'].find(attr => held?.hasAttribute(attr));
  const heldSummary = disclosures.find(selector => held?.matches(`${selector} > summary`));
  // The Inspector's controls, found again by place: the repaint rebuilds them only while the same pull request is selected.
  const heldInspector = ['#usagePrInspector [data-usage-pr-inspector-close]', '#usagePrInspector .usage-pr-inspector-title > a'].find(selector => held?.matches(selector));
  const { readout, notes } = usagePrCostReadout(usage, read, analysis);
  const cohort = analysis?.cohort;
  const facts = cohort ? usagePrFacts(cohort).filter(({ priced }) => priced) : [];
  const points = facts.map(usagePrCostPoint).sort((a, b) => a.x - b.x || a.pr.number - b.pr.number);
  const cyclePoints = points.map((point) => ({ ...point, x: point.cycleHours, label: `${point.label}, ${point.cycleHours.toFixed(1)}h cycle time` }))
    .sort((a, b) => a.x - b.x || a.pr.number - b.pr.number);
  const plotted = !!points.length;
  // The Inspector shows with a held read that has a merged pull request with usage; a selection outside it is dropped.
  const inspected = read && cohort?.costs.length ? { read, cohort } : null;
  const inspector = /** @type {HTMLElement} */ (document.getElementById('usagePrInspector'));
  const status = /** @type {HTMLElement} */ (document.getElementById('usagePrInspectorStatus'));
  if (!inspected?.cohort.costs.some(({ pr }) => pr.id === state.usage.selectedPr)) {
    if (state.usage.selectedPr !== null || !inspected) status.textContent = '';
    state.usage.selectedPr = null;
    usagePrSelectionOrigin = null;
  }
  inspector.hidden = !inspected;
  const picks = usagePrQuickPicks(facts);
  const pickNames = /** @type {[string, number|null][]} */ ([['Highest cost', picks.highestCost], ['Fastest', picks.fastest], ['Latest', picks.latest]])
    .filter(([, number], index, all) => number !== null && all.findIndex(([, other]) => other === number) === index);
  setHtml(/** @type {HTMLElement} */ (inspector.querySelector('.usage-pr-picks')), html`${pickNames.map(([name, number]) => html`
    <button type="button" class="btn btn-ghost usage-pr-pick" data-usage-pick="${number}" aria-pressed="false">${name} #${number}</button>`)}`);
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usagePrInspectorBody')), inspected ? usagePrInspectorBody(inspected.read, inspected.cohort) : html``);
  const medians = cohort?.summary ? { hours: /** @type {number} */ (usageMedianCycleHours(cohort.priced)), cost: cohort.summary.median } : null;
  for (const host of hosts) host.hidden = !plotted;
  key.hidden = list.hidden = !plotted;
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usagePrCostReadout')), readout);
  const medianNote = plotted && medians && cohort ? html`<p class="usage-view-sub" id="usagePrCycleNote">Lines mark the median cycle time, ${medians.hours.toFixed(1)}h, and the median equivalent cost, ${cohort.partial ? 'at least ' : ''}${usageFormatCost(medians.cost, cohort.partial)}.</p>` : '';
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usagePrCostNotes')), html`<div class="usage-cost-label">${USAGE_COST_LABEL}</div>${medianNote}${notes}`);
  setHtml(key, plotted ? html`${USAGE_PR_TOOL_KEY.map(({ shape, label }) => html`<span class="usage-pr-key-item"><span class="usage-pr-key-mark" data-shape="${shape}" aria-hidden="true"></span>${label}</span>`)}
    ${cohort?.partial ? html`<span class="usage-pr-key-item"><span class="usage-pr-key-mark" data-shape="hollow" aria-hidden="true"></span>${USAGE_PR_LOWER_BOUND_KEY}</span>` : ''}` : html``);
  setHtml(/** @type {HTMLElement} */ (list.querySelector('ul')), html`${points.map(({ pr, x, tools, label }) => html`
    <li><button type="button" class="btn btn-ghost usage-pr-list-entry" data-usage-pr-list="${pr.number}">${fmtFullDate(new Date(x))} · ${label} · ${tools}</button></li>`)}`);
  setHtml(layer, html`${points.map(({ pr, label, tools }) => html`
    <button type="button" class="btn btn-icon usage-pr-dot" data-usage-pr-dot="${pr.number}" data-icon-tip="${label}" aria-label="${label}" aria-description="${tools}" aria-pressed="false"></button>`)}`);
  setHtml(cycleLayer, html`${cyclePoints.map(({ pr, label, tools }) => html`
    <button type="button" class="btn btn-icon usage-pr-dot" data-usage-pr-cycle-dot="${pr.number}" data-icon-tip="${label}" aria-label="${label}" aria-description="${tools}" aria-pressed="false"></button>`)}
    ${medians ? html`<span class="usage-pr-corner">Fast & lean</span><span class="usage-pr-corner">Slow & costly</span>` : ''}`);
  // A dot, a list entry or a quick pick selects its pull request, by the attribute that names it; the close button clears.
  result.onclick = inspected ? (event) => {
    const target = /** @type {Element} */ (event.target);
    if (target.closest('[data-usage-pr-inspector-close]')) {
      usageClearPrSelection();
      return;
    }
    const button = target.closest('[data-usage-pr-dot], [data-usage-pr-cycle-dot], [data-usage-pr-list], [data-usage-pick]');
    const route = ['data-usage-pr-dot', 'data-usage-pr-cycle-dot', 'data-usage-pr-list', 'data-usage-pick'].find(attr => button?.hasAttribute(attr));
    const number = route && button?.getAttribute(route);
    if (number) usageSelectPr(Number(number), `[${route}="${number}"]`);
  } : null;
  /** @type {MountedChart<UsagePrPoint>[]} */
  const charts = [];
  if (read && analysis && plotted) {
    charts.push(usageMountPrCostScatter(canvas, points, analysis.cohort), usageMountPrCycleScatter(cycleCanvas, cyclePoints, medians, analysis.cohort.partial));
  } else {
    for (const name of /** @type {const} */ (['usagePrCostScatter', 'usagePrCycleScatter'])) {
      destroyChart(name);
      delete chartRenderPayload[name];
    }
  }
  for (const selector of opened) result.querySelector(selector)?.setAttribute('open', '');
  if ((held && !held.isConnected) || (list.hidden && heldSummary === '#usagePrCostList')) {
    const target = heldData ? result.querySelector(`[${heldData}="${held?.getAttribute(heldData)}"]`)
      : heldSummary ? result.querySelector(`${heldSummary}:not([hidden]) > summary`)
        : heldInspector ? result.querySelector(heldInspector) : null;
    const chart = target?.classList.contains('usage-pr-dot') ? charts.find((plot) => plot.canvas.nextElementSibling?.contains(target)) : undefined;
    if (chart) usagePositionPrDots(chart, /** @type {NonNullable<ChartRenderPayload[UsagePrPlot]>} */ (chartRenderPayload[chart === charts[0] ? 'usagePrCostScatter' : 'usagePrCycleScatter']).display);
    /** @type {HTMLElement} */ (target ?? document.getElementById('usagePrCostTitle')).focus();
  }
  usageApplyPrSelection();
}

/**
 * @typedef {NonNullable<UsageSummary['pullRequests']>} UsagePullRequestAnalysis
 * @typedef {UsagePullRequestAnalysis['scoped']} UsageRepositoryWork
 * @typedef {{runtime: string, outcome: string, tokens: number, outputUnrecorded: number}} UsageFlowEdge
 * @typedef {{labels: Map<string, string>, clip: string, minimum: number, sources: Map<string, string>}} UsageFlowPlotOptions
 */

const USAGE_INEXACT_RECORDED_TOKENS = 'Recorded token total is too large to show exactly';

/** @param {string} runtime */
function usageFlowTool(runtime) {
  return USAGE_RUNTIME_LABELS.get(runtime) ?? (runtime.trim() ? `Unrecognized tool: ${runtime}` : 'Tool not recorded');
}

// The flow sources in plot order: Codex, Claude Code and Antigravity, then any other runtime by name.
/** @param {UsageRepositoryWork['flows']} partition */
function usageFlowRuntimes(partition) {
  return ['codex', 'claude-code', 'antigravity', ...[...partition.keys()].filter(runtime => !USAGE_RUNTIME_LABELS.has(runtime)).sort()];
}

/** @typedef {{key: string, tokens: number, outputUnrecorded: number, start: number, slot: number, next: number}} UsageFlowNode */

/** @param {number} count */
function usageFlowCount(count) {
  const unit = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']].find(([size]) => count >= Number(size));
  if (!unit || count % (Number(unit[0]) / 10)) return count.toLocaleString();
  return `${(count / Number(unit[0])).toLocaleString()}${unit[1]}`;
}

/** @param {number} count @param {number} total */
function usageFlowShare(count, total) {
  if (!total) return 'Unavailable';
  const tenths = Math.round(1000 * count / total);
  if (!tenths && count) return '< 0.1%';
  if (tenths === 1000 && count < total) return '> 99.9%';
  return `${(tenths / 10).toLocaleString()}%`;
}

/** @param {number} left @param {number} right @param {number} height @param {number} width */
function usageFlowPath(left, right, height, width) {
  const mid = width / 2;
  return `M0 ${left} C${mid} ${left} ${mid} ${right} ${width} ${right} L${width} ${right + height} C${mid} ${right + height} ${mid} ${left + height} 0 ${left + height} Z`;
}

// Destinations follow `plot.labels`, clip ids are `${plot.clip}${index}`, a destination's slot is at least `plot.minimum`, and
// `plot.sources` adds text after a source's count.
/** @param {UsageFlowEdge[]} flows @param {HTMLElement} host @param {number} recordedTokens @param {UsageFlowPlotOptions} plot */
function usageRepositoryFlowPlot(flows, host, recordedTokens, plot) {
  const { labels } = plot;
  const style = getComputedStyle(host);
  const size = (/** @type {string} */ token) => parseFloat(style.getPropertyValue(token));
  const height = size('--usage-flow-height'), inset = size('--space-3'), gap = size('--space-4');
  const sourceSlot = size('--space-5') + size('--space-1');
  /** @param {string[]} keys */
  const rail = keys => new Map(keys.map(key => [key, { key, tokens: 0, outputUnrecorded: 0, start: 0, slot: 0, next: 0 }]));
  const tools = rail([...new Set(flows.map(flow => flow.runtime))]);
  const outcomes = rail([...labels.keys()].filter(outcome => flows.some(flow => flow.outcome === outcome)));
  const edges = flows.map((flow, index) => {
    const tool = /** @type {UsageFlowNode} */ (tools.get(flow.runtime));
    const outcome = /** @type {UsageFlowNode} */ (outcomes.get(flow.outcome));
    for (const node of [tool, outcome]) {
      node.tokens += flow.tokens;
      node.outputUnrecorded += flow.outputUnrecorded;
    }
    return { tool, outcome, flow, index, thickness: 0, anchor: 0, path: '', clip: '' };
  });
  const shares = edges.map(({ flow, tool }) => usageFlowShare(flow.tokens, tool.tokens));
  const usable = (/** @type {number} */ nodes) => height - 2 * inset - (nodes - 1) * gap;
  if (tools.size * sourceSlot >= usable(tools.size)) return { markup: html``, edges, shares, forceList: true, labels };

  // A small run reserves its label slot before the remaining space is divided among larger runs.
  /** @param {UsageFlowNode[]} nodes @param {number} minimum */
  const railScale = (nodes, minimum) => {
    let available = usable(nodes.length), tokens = recordedTokens;
    for (const node of [...nodes].sort((a, b) => a.tokens - b.tokens)) {
      if (node.tokens * available / tokens >= minimum) break;
      available -= minimum;
      tokens -= node.tokens;
    }
    return available / tokens;
  };
  const left = [...tools.values()], right = [...outcomes.values()];
  const scale = Math.min(railScale(left, sourceSlot), railScale(right, plot.minimum));
  /** @param {UsageFlowNode[]} nodes @param {number} minimum */
  const layout = (nodes, minimum) => {
    for (const node of nodes) node.slot = Math.max(minimum, node.tokens * scale);
    let top = height - inset - gap * (nodes.length - 1) - nodes.reduce((sum, node) => sum + node.slot, 0);
    for (const node of nodes) {
      node.start = top;
      node.next = top + (node.slot - node.tokens * scale) / 2;
      top += node.slot + gap;
    }
  };
  layout(left, sourceSlot);
  layout(right, plot.minimum);
  for (const edge of edges) {
    if (!edge.flow.tokens) continue;
    const start = edge.tool.next, end = edge.outcome.next;
    const thickness = edge.flow.tokens * scale;
    edge.thickness = thickness;
    edge.anchor = (start + end + thickness) / 2;
    edge.path = usageFlowPath(start, end, thickness, 100);
    edge.clip = usageFlowPath(start / height, end / height, thickness / height, 1);
    edge.tool.next += thickness;
    edge.outcome.next += thickness;
  }

  /** @param {UsageFlowNode} node @param {'source'|'destination'} side @param {string} label @param {boolean} count */
  const endpoint = (node, side, label, count) => {
    const after = side === 'source' ? plot.sources.get(node.key) : undefined;
    return html`<div class="usage-flow-endpoint usage-flow-${side}" data-usage-node="${node.key}" style="top: ${node.start}px; height: ${node.slot}px;">
    <span class="usage-flow-node" style="height: ${node.tokens * scale}px;"></span>
    <span class="usage-flow-label"><span>${label}</span>${count ? html`<span class="usage-flow-node-count">${usageTokenAmount(usageFlowCount(node.tokens), node)}${after ? `, ${after}` : ''}</span>` : ''}</span>
  </div>`;
  };
  const ribbons = edges.filter(edge => edge.path);
  const markup = html`<div class="usage-flow-plot" aria-hidden="true">
    <svg class="usage-flow-ribbons" viewBox="0 0 100 ${height}" preserveAspectRatio="none" focusable="false">
      <defs>${ribbons.map(({ index, clip }) => html`<clipPath id="${plot.clip}${index}" clipPathUnits="objectBoundingBox"><path d="${clip}"></path></clipPath>`)}</defs>
      ${ribbons.map(({ flow, index, path }) => html`<path data-usage-ribbon="${index}" data-runtime="${flow.runtime}" d="${path}"></path>`)}
      <path class="usage-flow-focus" vector-effect="non-scaling-stroke"></path>
    </svg>
    ${left.map(node => endpoint(node, 'source', usageFlowTool(node.key), true))}
    ${right.map(node => endpoint(node, 'destination', /** @type {string} */ (labels.get(node.key)), node.slot >= size('--space-7')))}
    <div class="usage-flow-readout" hidden></div>
  </div>`;
  return { markup, edges, shares, forceList: edges.some(edge => edge.thickness < 1), labels };
}

/** @param {KeyboardEvent} event */
function usageDismissFlowReadout(event) {
  if (event.key !== 'Escape') return;
  // Only a shown sub-view's readout is on screen; another's may still be unhidden.
  const readout = [...document.querySelectorAll('.usage-flow-readout:not([hidden])')].find(shown => shown.getClientRects().length);
  if (readout) {
    event.preventDefault();
    readout.dispatchEvent(new Event('dismiss'));
  }
}

/** @param {HTMLElement} plot @param {HTMLButtonElement[]} controls @param {ReturnType<typeof usageRepositoryFlowPlot>} layout */
function usageBindFlowPlot(plot, controls, layout) {
  const { edges, shares, labels } = layout;
  const stage = /** @type {HTMLElement} */ (plot.parentElement);
  const readout = /** @type {HTMLElement} */ (plot.querySelector('.usage-flow-readout'));
  const focusRing = /** @type {SVGPathElement} */ (plot.querySelector('.usage-flow-focus'));
  const ribbons = [...plot.querySelectorAll('[data-usage-ribbon]')];
  const nodes = /** @type {HTMLElement[]} */ ([...plot.querySelectorAll('[data-usage-node]')]);
  /** @type {{index: number, x: number, y: number}|null} */
  let pointer = null;
  let focused = -1, shown = -1, dismissed = false;

  function sync() {
    const inspected = dismissed ? -1 : pointer?.index ?? focused;
    const active = edges[inspected]?.flow ?? null;
    const routeNodes = nodes.filter(node => node.dataset.usageNode === (node.classList.contains('usage-flow-source') ? active?.runtime : active?.outcome));
    plot.toggleAttribute('data-inspecting', active !== null);
    for (const ribbon of ribbons) ribbon.classList.toggle('usage-flow-active', edges[Number(ribbon.getAttribute('data-usage-ribbon'))].flow === active);
    for (const node of nodes) node.classList.toggle('usage-flow-active', routeNodes.includes(node));
    if (focused < 0) focusRing.removeAttribute('d');
    else focusRing.setAttribute('d', edges[focused].path);
    readout.hidden = inspected < 0 || !plot.getClientRects().length;
    if (readout.hidden) return;

    const { flow, anchor } = edges[inspected];
    if (shown !== inspected) {
      shown = inspected;
      setHtml(readout, html`<strong>${usageFlowTool(flow.runtime)} → ${labels.get(flow.outcome)}</strong>
        <dl><dt>Count</dt><dd>${usageTokenAmount(usageFlowCount(flow.tokens), flow)}</dd>
        <dt>Share of source</dt><dd>${shares[inspected]}</dd></dl>`);
    }
    const box = plot.getBoundingClientRect();
    const x = pointer ? pointer.x - box.left : box.width / 2;
    const y = pointer ? pointer.y - box.top : anchor;
    const gap = parseFloat(getComputedStyle(plot).getPropertyValue('--space-3'));
    const width = readout.offsetWidth, height = readout.offsetHeight;
    const preferred = x + gap + width <= box.width ? x + gap : x - gap - width;
    const left = Math.max(0, Math.min(preferred, box.width - width));
    let top = Math.max(0, Math.min(y + gap, box.height - height));
    for (const node of routeNodes) {
      const label = node.querySelector('.usage-flow-label')?.getBoundingClientRect();
      if (!label || label.right - box.left <= left || label.left - box.left >= left + width) continue;
      if (label.bottom - box.top <= top || label.top - box.top >= top + height) continue;
      const below = label.bottom - box.top + gap;
      top = below + height <= box.height ? below : Math.max(0, label.top - box.top - height - gap);
    }
    readout.style.left = `min(${left}px, 100% - ${width}px)`;
    readout.style.top = `${top}px`;
  }

  readout.addEventListener('dismiss', () => {
    dismissed = true;
    sync();
  });
  document.addEventListener('keydown', usageDismissFlowReadout);
  function clearPointer() {
    if (!pointer) return;
    pointer = null;
    dismissed = false;
    sync();
  }

  /**
   * @param {number} pointerDistance @param {number} edgeDistance
   * @param {number} crossDistance @param {number} crossStartDistance @param {number} crossEndDistance
   */
  function isInReadoutTriangle(pointerDistance, edgeDistance, crossDistance, crossStartDistance, crossEndDistance) {
    if (edgeDistance === 0) return false;
    const progress = pointerDistance / edgeDistance;
    if (progress <= 0 || progress > 1) return false;

    // Allow one CSS pixel for rounding at each side of the triangle.
    return crossDistance >= progress * crossStartDistance - 1 && crossDistance <= progress * crossEndDistance + 1;
  }

  /** @param {{x: number, y: number}} pin @param {number} x @param {number} y */
  function isInReadoutBridge(pin, x, y) {
    const { left, right, top, bottom } = readout.getBoundingClientRect();
    const verticalEdgeDistance = Math.max(left, Math.min(pin.x, right)) - pin.x;
    const horizontalEdgeDistance = Math.max(top, Math.min(pin.y, bottom)) - pin.y;
    const xDistance = x - pin.x;
    const yDistance = y - pin.y;
    return isInReadoutTriangle(xDistance, verticalEdgeDistance, yDistance, top - pin.y, bottom - pin.y)
      || isInReadoutTriangle(yDistance, horizontalEdgeDistance, xDistance, left - pin.x, right - pin.x);
  }

  stage.addEventListener('pointermove', ({ target, clientX: x, clientY: y }) => {
    if (!(target instanceof Element) || readout.contains(target)) return;
    if (pointer && !readout.hidden && isInReadoutBridge(pointer, x, y)) return;
    const attribute = stage.hasAttribute('data-list') ? 'data-usage-ribbon' : 'data-usage-flow';
    const route = target.closest(`[${attribute}]`);
    if (!route) {
      clearPointer();
      return;
    }
    const index = Number(route.getAttribute(attribute));
    if (pointer?.index !== index) dismissed = false;
    pointer = { index, x, y };
    sync();
  });
  stage.addEventListener('pointerleave', clearPointer);
  for (const ribbon of ribbons) {
    const index = Number(ribbon.getAttribute('data-usage-ribbon'));
    const control = controls[index];
    ribbon.addEventListener('click', () => control.click());
    control.addEventListener('focus', () => {
      if (!control.matches(':focus-visible')) return;
      focused = index;
      dismissed = false;
      sync();
    });
    control.addEventListener('blur', () => {
      focused = -1;
      sync();
    });
  }
  sync();
}

// What a flow card says before its flows: the read's check or the next step without one, and why no flows show.
/** @param {UsageAggregate} usage @param {UsagePullRequestRead|null} read @param {number|null} recordedTokens @param {string} message */
function usageFlowAvailability(usage, read, recordedTokens, message) {
  const load = state.usage.pullRequests;
  const github = usageGithubRepository(state.usage.repo) !== null;
  const recovery = read ? '' : github
    ? html`<button type="button" class="btn btn-ghost" data-usage-focus="usagePrLoad">Refresh pull requests now</button>`
    : html`<button type="button" class="btn btn-ghost" data-usage-focus="usageRepo">Pick a repository</button>`;
  const checked = read ? [usagePrCheckedText(read, load.status === 'updating'), load.error].filter(Boolean).join(' ') : '';
  const matching = read ? checked && html`<p class="usage-view-sub">${checked}</p>` : html`
    <p class="usage-view-empty">${!github ? 'Pick a GitHub repository to show where these tokens went.'
      : load.status === 'unavailable' ? 'Pull request matching is unavailable.'
        : 'Refresh pull requests to show where these tokens went'}</p>`;
  const availability = message ? html`<p class="usage-view-empty">${message}</p>`
    : recordedTokens === null ? html`<p class="usage-view-empty">${USAGE_INEXACT_RECORDED_TOKENS}</p><p class="usage-view-sub">Narrow the date range or filters.</p>`
      : recordedTokens === 0 ? html`<p class="usage-view-empty">No recorded tokens in this selection. Change the date range or filters</p>${usageTokensLowerBound(usage.total) ? html`<p class="usage-view-sub">Output tokens are missing on some Turns.</p>` : ''}` : '';
  return html`${matching}${availability}${recovery}`;
}

// The loaded repository paths as one block per repository, in descending cost order, then the paths' Show more block.
/** @param {HTMLDetailsElement} details @param {(string|null)[]} repositories */
function usageFillPaths(details, repositories) {
  const paths = /** @type {UsageSummary} */ (state.usage.summary).paths;
  for (const stale of details.querySelectorAll('.usage-view-source')) stale.remove();
  /** @type {HTMLElement|null} */
  let block = null;
  /** @type {string|null|undefined} */
  let blockRepository;
  for (const [repository, path] of paths?.items ?? []) {
    if (block === null || repository !== blockRepository) {
      block = document.createElement('div');
      block.className = 'usage-view-source';
      blockRepository = repository;
      const label = document.createElement('span');
      label.textContent = repository ?? USAGE_UNATTRIBUTED_LABEL;
      block.append(label);
      details.append(block);
    }
    const line = document.createElement('p');
    line.tabIndex = -1;
    line.textContent = path || 'No working directory recorded.';
    block.append(line);
  }
  usageMoreControl('paths', block ?? /** @type {HTMLElement} */ (details.querySelector('summary')), paths && paths.items.length, paths?.total ?? 0,
    (offset) => usageAskPaths(repositories, offset));
}

// The pairs Rust answers follow the repositories in the order they are sent.
/** @param {(string|null)[]} repositories @param {number} offset */
function usageAskPaths(repositories, offset) {
  usageAskPage('paths', { kind: 'paths', repositories }, offset, (page, focus) => {
    const summary = /** @type {UsageSummary} */ (state.usage.summary);
    const items = /** @type {[string|null, string][]} */ (page.items);
    if (summary.paths) summary.paths.items.push(...items);
    else summary.paths = { items, total: page.total };
    // A repaint since the request replaced the disclosure.
    const shown = /** @type {HTMLDetailsElement|null} */ (document.getElementById('usageRepositoryPaths'));
    if (!shown) return;
    usageFillPaths(shown, repositories);
    if (focus) /** @type {HTMLElement|null} */ (shown.querySelectorAll('.usage-view-source p')[offset])?.focus();
  });
}

// No figure may outlive the pull request list it came from, even while a new summary is pending.
/** @param {UsageSummary} summary */
function usageWithdrawPullRequestFigures(summary) {
  const held = usagePrTableFocus();
  const { repo } = state.usage;
  const message = repo === USAGE_FILTER_ALL
    ? 'Merged pull requests need one GitHub repository. Pick a repository above.'
    : usageGithubRepository(repo) === null
      ? 'This selection has no GitHub repository. Pick a repository recorded as github.com/owner/name.'
      : 'Pull requests not loaded. Refresh pull requests to check this repository.';
  document.getElementById('usageRepositoryTables')?.replaceChildren(message);
  usagePrScope = null;
  usageRestorePrTableFocus(held);

  /** @type {HTMLElement} */ (document.getElementById('usagePrSearchField')).hidden = true;
  usageRenderPrCosts(summary.figures, null, null);
  if (summary.figures.total.turns > 0) {
    usageRenderTakeaway(summary, '', null);
    usageRenderTokenFlow(summary, '', null);
    usageRenderDaily(summary, null, null);
    usageWithdrawKpiRead(summary);
  }
}

// The cards go back to the no-read state; a card button that held focus is rebuilt and takes it again.
/** @param {UsageSummary} summary */
function usageWithdrawKpiRead(summary) {
  const { turnsPerPr, turnsPerPrRow, prParts } = usageKpiRead(summary, null);
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageTurnsPerPr')), turnsPerPr);
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageTurnsPerPrRow')), turnsPerPrRow);
  const card = /** @type {HTMLElement} */ (document.getElementById('usageKpiCard3'));
  const focused = card.contains(document.activeElement);
  setHtml(card, prParts);
  if (focused) /** @type {HTMLElement} */ (card.querySelector('.usage-kpi-more')).focus();
}

// The pull request read held for the picked repository, or null with none.
/** @returns {UsagePullRequestRead|null} */
function usageHeldRead() {
  const load = state.usage.pullRequests;
  return load.repository === state.usage.repo ? load.read : null;
}

// The Overview's one-line takeaway: the share of tokens that landed in merged pull requests (only from a held read) and
// the peak day, each in words, or why not. A non-empty `message` replaces the strip.
/** @param {UsageSummary} summary @param {string} message @param {UsagePullRequestRead|null} read */
function usageRenderTakeaway(summary, message, read) {
  const host = /** @type {HTMLElement} */ (document.getElementById('usageTakeaway'));
  if (message) {
    setHtml(host, html`<p class="usage-takeaway">${message}</p>`);
    return;
  }
  const { days } = summary.figures;
  /** @type {string} */
  let peakText = 'daily figures are not available for this range';
  let costed = false;
  if (days) {
    const peak = usagePeakDay(days, read ? usageDailyMergedCounts(read, days) : []);
    costed = !!peak;
    peakText = !peak ? 'no priced day in this range'
      : `peak day ${peak.day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} (${peak.lowerBound ? 'at least ' : ''}${usageFormatCost(peak.cost, peak.lowerBound)}${read ? `, ${plural(peak.merged, 'PR')} merged` : ''})`;
  }
  const share = read ? usageMergedTokenShare(/** @type {UsagePullRequestAnalysis} */ (summary.pullRequests).scoped.flows, read) : null;
  const text = !read ? peakText.charAt(0).toUpperCase() + peakText.slice(1)
    : `${share === null ? 'No recorded tokens to place' : `${usageFlowShare(share, 1)} of tokens landed in merged pull requests`}; ${peakText}`;
  setHtml(host, html`<p class="usage-takeaway"><span class="usage-takeaway-text">${text}.</span>${costed ? html` <span class="usage-cost-label">${USAGE_COST_LABEL}</span>` : ''}${read ? html` <button type="button" class="btn btn-ghost" data-usage-focus="usagePrCostTitle">Inspect merged PRs</button>` : ''}</p>`);
}

// Overview's Token flow destinations, in plot order.
/** @type {Map<string, string>} */
const USAGE_TOKEN_FLOW_LABELS = new Map([
  ['merged', 'Merged PRs'],
  ['inflight', 'In-flight PRs'],
  ['main', 'Main / coordinator'],
  ['unlinked', 'Unlinked branches'],
  ['other', 'Other'],
]);

// Each tool's recorded tokens by Token flow destination, tools in plot order and empty edges left out. With `otherOpen`,
// Other becomes one destination per reason summed across tools, `other-<i>` in first-seen order. The reply gives no output
// count per destination, so a tool missing output on any Turn marks every one of its edges a lower bound.
/** @param {UsageReceivedFlows} partition @param {UsagePullRequestRead} read @param {boolean} otherOpen @returns {{flows: UsageFlowEdge[], labels: Map<string, string>}} */
function usageTokenFlowEdges(partition, read, otherOpen) {
  const destinations = usageSankeyDestinations(partition, read);
  const labels = new Map([...USAGE_TOKEN_FLOW_LABELS].filter(([key]) => !otherOpen || key !== 'other'));
  /** @type {Map<string, string>} */
  const reasonKeys = new Map();
  /** @type {UsageFlowEdge[]} */
  const flows = [];
  for (const runtime of usageFlowRuntimes(partition)) {
    const outcomes = partition.get(runtime);
    if (!outcomes) continue;
    const { merged, inflight, main, unlinked, other, otherReasons } = destinations[runtime];
    const outputUnrecorded = [...outcomes.values()].reduce((sum, { tally }) => sum + tally.outputUnrecorded, 0);
    /** @type {[string, number][]} */
    const parts = [['merged', merged], ['inflight', inflight], ['main', main], ['unlinked', unlinked]];
    if (!otherOpen) parts.push(['other', other]);
    else for (const { reason, tokens } of otherReasons) {
      if (!tokens) continue;
      if (!reasonKeys.has(reason)) {
        reasonKeys.set(reason, `other-${reasonKeys.size}`);
        labels.set(/** @type {string} */ (reasonKeys.get(reason)), reason);
      }
      parts.push([/** @type {string} */ (reasonKeys.get(reason)), tokens]);
    }
    for (const [outcome, tokens] of parts) if (tokens > 0) flows.push({ runtime, outcome, tokens, outputUnrecorded });
  }
  return { flows, labels };
}

// Overview's Token flow card: each tool's recorded tokens into the destinations the held read gives them, or why not. A
// tool or flow press filters the view to that tool, or clears the filter when it is that tool; focus follows the paint. The
// pair it painted is kept, so Other reasons repaint the same figures while a newer read waits for its summary.
// The paint yields between sections, so a press's focus move goes ahead only while focus is still on the control the card's
// last repaint handed it to, or on nothing: a keyboard user who moved on during the paint keeps their place.
/** @type {HTMLElement|null} */
let usageTokenFlowRefocused = null;

/** @param {UsageSummary} summary @param {string} message @param {UsagePullRequestRead|null} read */
function usageRenderTokenFlow(summary, message, read) {
  const host = /** @type {HTMLElement} */ (document.getElementById('usageTokenFlow'));
  state.usage.tokenFlowPainted = { summary, read };
  const { figures: usage, dailyByTool } = summary;
  const { runtime } = state.usage;
  const total = usageTokensProcessed(usage.total.tokens);
  const recordedTokens = Number.isSafeInteger(total) ? total : null;
  const { flows, labels } = read && recordedTokens
    ? usageTokenFlowEdges(/** @type {UsagePullRequestAnalysis} */ (summary.pullRequests).scoped.flows, read, state.usage.sankeyOtherOpen)
    : { flows: [], labels: new Map() };
  const active = document.activeElement;
  const held = active instanceof HTMLElement && host.contains(active) ? active : null;
  const heldName = held?.getAttribute('aria-label');

  // The plot grows so each destination keeps a labelled slot of at least --space-7.
  host.style.removeProperty('--usage-flow-height');
  const root = getComputedStyle(document.documentElement);
  const px = (/** @type {string} */ token) => parseFloat(root.getPropertyValue(token));
  const destinations = [...labels.keys()].filter(key => flows.some(flow => flow.outcome === key)).length;
  host.style.setProperty('--usage-flow-height', `${Math.max(px('--usage-flow-height'),
    2 * px('--space-3') + (destinations - 1) * px('--space-4') + 2 * destinations * px('--space-7'))}px`);
  const sums = new Map(dailyByTool ? usageToolSums(dailyByTool) : []);
  /** @type {Map<string, string>} */
  const sources = new Map();
  for (const flow of flows) {
    if (sources.has(flow.runtime)) continue;
    const tokens = flows.reduce((sum, each) => sum + (each.runtime === flow.runtime ? each.tokens : 0), 0);
    const toolSum = sums.get(flow.runtime);
    const cost = toolSum ? usageToolCostText(toolSum.cost, toolSum.complete, usage.total) : 'cost not available for this range';
    sources.set(flow.runtime, `${cost}, ${usageFlowShare(tokens, /** @type {number} */ (recordedTokens))}`);
  }
  const layout = flows.length ? usageRepositoryFlowPlot(flows, host, /** @type {number} */ (recordedTokens),
    { labels, clip: 'usageTokenFlowClip', minimum: px('--space-7'), sources }) : null;

  const tools = layout && !layout.forceList ? [...new Set(layout.edges.map(({ tool }) => tool))] : [];
  const buttons = flows.map((flow, index) => {
    const route = `${usageFlowTool(flow.runtime)} to ${labels.get(flow.outcome)}`;
    const count = flow.tokens.toLocaleString();
    // The name already says "at least", so the visible mark is the ≥ alone: a hidden "At least" would clip in the list.
    const lowerBound = usageTokensLowerBound(flow);
    const name = `${route} ${lowerBound ? '≥' : ''}${count} recorded tokens${lowerBound ? ', at least' : ''}. Filter to ${usageFlowTool(flow.runtime)}`;
    return html`<li><button type="button" class="btn btn-ghost usage-flow-button" data-usage-flow="${index}" data-usage-place="${route}" data-outcome="${flow.outcome}" aria-label="${name}" aria-description="Share of source: ${layout?.shares[index]}" aria-pressed="${flow.runtime === runtime}"${layout?.edges[index].clip ? html` style="clip-path: url('#usageTokenFlowClip${index}');"` : ''}>
      <span class="usage-flow-swatch" aria-hidden="true"></span><span class="usage-flow-name">${route}</span> <span class="usage-flow-count">${lowerBound ? html`<span class="usage-lower-bound" aria-hidden="true">≥</span>` : ''}<span>${count}</span></span>
      <progress class="usage-flow-track" aria-hidden="true" max="${recordedTokens}" value="${flow.tokens}"></progress>
    </button></li>`;
  });
  const picks = tools.map(tool => html`<button type="button" class="usage-flow-pick" aria-label="Filter to ${usageFlowTool(tool.key)}" aria-pressed="${tool.key === runtime}" style="top: ${tool.start}px; height: ${tool.slot}px;"></button>`);
  const filtered = runtime === USAGE_FILTER_ALL ? '' : html`<button type="button" class="btn btn-ghost" id="usageFilteredBadge" aria-description="Clears the Tool filter">Filtered: ${usageFlowTool(/** @type {string} */ (runtime))}</button>`;
  const otherOpen = state.usage.sankeyOtherOpen;
  const other = flows.some(flow => flow.outcome === 'other' || flow.outcome.startsWith('other-'))
    ? html`<button type="button" class="btn btn-ghost" id="usageSankeyOther" aria-expanded="${otherOpen}">${otherOpen ? 'Hide Other reasons' : 'Show Other reasons'}</button>` : '';
  setHtml(host, html`<div class="grid usage-breakdowns"><div class="card grid-full">
    <div class="card-header"><div><h3 class="card-title" id="usageTokenFlowTitle" tabindex="-1">Token flow</h3><div class="card-subtitle">Where each tool's recorded tokens went</div>${flows.length ? html`<div class="usage-cost-label">${USAGE_COST_LABEL}</div>` : ''}</div>
      ${filtered || other ? html`<div class="card-header-controls">${filtered}${other}</div>` : ''}</div>
    <div class="card-body usage-token-flow">
      ${usageFlowAvailability(usage, read, recordedTokens, message)}
      ${flows.length ? html`<p class="usage-view-sub">Flow size shows recorded tokens. Select a tool or flow to filter the view to that tool.</p>
        ${usageTokensLowerBound(usage.total) ? html`<p class="usage-view-sub">Output tokens are missing on some Turns, so these flows are lower bounds.</p>` : ''}
        <div class="usage-flow-stage"${layout?.forceList ? html` data-list` : ''}>
          ${layout?.markup}<ul class="usage-flow-controls" role="list">${buttons}</ul>${picks.length ? html`<div class="usage-flow-picks">${picks}</div>` : ''}
        </div>` : ''}
    </div>
  </div></div>`);

  const title = /** @type {HTMLElement} */ (document.getElementById('usageTokenFlowTitle'));
  /** @param {UsageRuntimeFilter} pick */
  const filterTo = pick => usagePickTool(pick === runtime ? USAGE_FILTER_ALL : pick).then(painted => {
    const active = document.activeElement;
    if (painted && (active === usageTokenFlowRefocused || active === document.body)) /** @type {HTMLElement} */ (document.getElementById(state.usage.runtime === USAGE_FILTER_ALL ? 'usageTokenFlowTitle' : 'usageFilteredBadge')).focus();
  });
  const controls = /** @type {HTMLButtonElement[]} */ ([...host.querySelectorAll('[data-usage-flow]')]);
  for (const [index, control] of controls.entries()) control.addEventListener('click', () => filterTo(flows[index].runtime));
  for (const [index, pick] of host.querySelectorAll('.usage-flow-pick').entries()) pick.addEventListener('click', () => filterTo(tools[index].key));
  document.getElementById('usageFilteredBadge')?.addEventListener('click', () => filterTo(runtime));
  document.getElementById('usageSankeyOther')?.addEventListener('click', () => {
    state.usage.sankeyOtherOpen = !otherOpen;
    const painted = /** @type {NonNullable<UsageState['tokenFlowPainted']>} */ (state.usage.tokenFlowPainted);
    usageRenderTokenFlow(painted.summary, '', painted.read);
    /** @type {HTMLElement} */ (document.getElementById('usageSankeyOther')).focus();
  });
  const plot = /** @type {HTMLElement|null} */ (host.querySelector('.usage-flow-plot'));
  if (plot && layout) usageBindFlowPlot(plot, controls, layout);
  // The title takes focus from a control that is gone, except in a refresh, whose held place sends it to the view's title.
  usageTokenFlowRefocused = held && ((held.id ? document.getElementById(held.id)
    : [...host.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === heldName)) ?? (usagePlace ? null : title));
  usageTokenFlowRefocused?.focus();
}

// The daily chart below Token flow, mounted once per read so a metric pick keeps the canvas, the focused switch and an opened
// View data disclosure.
/** @returns {SafeHtml} */
function usageDailyFrame() {
  const viewData = html`<details class="talking-preview" id="usageDailyData"><summary>${icon('chevron-right', 'sm')}View data</summary><div class="usage-table-wrap" id="usageDailyTable" role="region" aria-label="Daily chart data"></div></details>`;
  const notes = html`<div class="usage-chart-notes"><span id="usageDailyNotes"></span></div>`;
  /** @type {[string, string][]} */
  const options = [['cost', 'Cost'], ['tokens', 'Tokens'], ['turns', 'Turns']];
  return html`<div class="grid usage-breakdowns">
    ${usageChartCard('usageDailyChart', 'Daily cost and merged PRs', 'Each tool’s day, beside the pull requests merged that day', 'Daily figures by tool', true, 'h3', html`${notes}${viewData}`, usageSwitch('usageDailyMetric', 'Daily metric', options))}
  </div>`;
}

const USAGE_DAILY_UNAVAILABLE = 'Daily figures are not available for this range.';
const USAGE_DAILY_UNPRICED = 'Every Turn in this range is unpriced, so there is no cost to chart. Switch to Tokens or Turns.';
const USAGE_DAILY_LIGHTER = 'Lighter bars are at least the amount shown: some of that day’s Turns lack a price or a full record.';

// What each daily metric plots of a tool's day, and the title of the value axis it plots on.
/** @type {Record<UsageState['dailyMetric'], {title: string, figure: (row: NonNullable<UsageSummary['dailyByTool']>[number]) => number}>} */
const USAGE_DAILY_METRICS = {
  cost: { title: 'Equivalent cost (USD)', figure: (row) => row.cost },
  tokens: { title: 'Recorded tokens', figure: (row) => row.tokens },
  turns: { title: 'Turns', figure: (row) => row.turns },
};

// A tool's colour on the daily chart: the tokens Token flow uses, the unknown ink for a tool the page has no name for.
/** @param {string} runtime */
function usageDailyColor(runtime) {
  return runtime === 'claude-code' ? chartTheme.usageFlowClaude : runtime === 'codex' ? chartTheme.usageFlowCodex
    : runtime === 'antigravity' ? chartTheme.usageFlowAntigravity : chartTheme.usageFlowUnknown;
}

// The daily chart: one stacked bar per tool on each day of the range, in the picked metric, beside the pull requests the held
// read says merged that day. A day a tool has no Turn on is a gap, a lower-bound cost a lighter bar, and a chart that cannot
// draw says why in its place, the data table holding the same words. `emptyParts` is the selection's empty message, if any.
/** @param {UsageSummary} summary @param {UsageEmptyMessage|null} emptyParts @param {UsagePullRequestRead|null} read */
function usageRenderDaily(summary, emptyParts, read) {
  const { figures: { total, days }, dailyByTool } = summary;
  const { dailyMetric: metric } = state.usage;
  const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('usageDailyChart'));
  const notes = /** @type {HTMLElement} */ (document.getElementById('usageDailyNotes'));
  const table = /** @type {HTMLElement} */ (document.getElementById('usageDailyTable'));
  const unpriced = metric === 'cost' && usageAllUnpriced(total);
  usageSyncSwitch('usageDailyMetric', metric, !emptyParts && !!days && !!dailyByTool);
  const reason = emptyParts ?? (!days || !dailyByTool ? { lead: '', rest: USAGE_DAILY_UNAVAILABLE } : unpriced && !read ? { lead: '', rest: USAGE_DAILY_UNPRICED } : null);
  if (reason || !days || !dailyByTool) {
    const message = /** @type {UsageEmptyMessage} */ (reason);
    renderEmpty('usageDailyChart', canvas, message);
    notes.replaceChildren();
    setHtml(table, usageTable('Daily figures by tool', ['Day'], [], [message.lead, message.rest].filter(Boolean).join(' ')));
    return;
  }

  const byDay = new Map(dailyByTool.map((row) => [`${row.day.getTime()}|${row.runtime}`, row]));
  const series = [...new Set(dailyByTool.map(({ runtime }) => runtime))].sort()
    .map((runtime) => ({ runtime, name: usageFlowTool(runtime), rows: days.map(({ day }) => byDay.get(`${day.getTime()}|${runtime}`) ?? null) }));
  const merged = read ? usageDailyMergedCounts(read, days).map(({ count }) => count) : null;
  const { title, figure } = USAGE_DAILY_METRICS[metric];
  const caption = `Daily ${title[0].toLowerCase()}${title.slice(1)} by tool`;
  /** @param {NonNullable<UsageSummary['dailyByTool']>[number]|null} row */
  const textOf = (row) => (!row ? 'No Turns' : metric === 'cost' ? usageToolCostText(row.cost, row.costComplete, total) : figure(row).toLocaleString());
  const lighter = metric === 'cost' && !unpriced && series.some(({ rows }) => rows.some((row) => row && !row.costComplete));
  /** @param {{day: Date}} entry */
  const dayLabel = ({ day }) => day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  const reasons = [
    metric === 'cost' && !unpriced ? USAGE_COST_LABEL : '',
    lighter ? USAGE_DAILY_LIGHTER : '',
    unpriced ? USAGE_DAILY_UNPRICED : '',
    merged ? '' : state.usage.repo === USAGE_FILTER_ALL ? 'Merged PRs need one repository.' : 'Refresh pull requests to add merged PRs.',
  ].filter(Boolean);
  setHtml(notes, html`${reasons.map((note) => html`<span class="usage-chart-note">${note}</span>`)}`);
  const subtitle = usageChartSubtitle('usageDailyChart', caption, metric === 'cost' && !unpriced ? [USAGE_COST_LABEL, ...(lighter ? [USAGE_DAILY_LIGHTER] : [])] : [], false);
  canvas.setAttribute('aria-label', `${caption}${merged ? ', with pull requests merged each day' : ''}. ${reasons.join(' ')}`.trim());

  /** @param {string} hex @param {number} alpha */
  const fade = (hex, alpha) => chartRgbaOf([1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)), alpha);
  const bars = unpriced ? [] : series;
  const datasets = [
    ...bars.map(({ runtime, name, rows }) => {
      const color = usageDailyColor(runtime);
      return { type: 'bar', label: name, data: rows.map((row) => (row ? figure(row) : null)), yAxisID: 'y', order: 1, borderColor: color, borderWidth: 1, maxBarThickness: 48,
        backgroundColor: rows.map((row) => (metric === 'cost' && row && !row.costComplete ? fade(color, 0.3) : color)) };
    }),
    ...(merged ? [{ type: 'line', label: 'Merged PRs', data: merged, yAxisID: 'y1', order: 0, borderColor: chartTheme.text, backgroundColor: chartTheme.text, borderWidth: 2, pointRadius: 2, tension: 0 }] : []),
  ];
  const highest = Math.max(0, ...days.map((_, i) => series.reduce((sum, { rows }) => sum + (rows[i]?.cost ?? 0), 0)));
  const tick = metric === 'cost' ? (/** @type {number} */ v) => usageCostAxisTick(v, highest) : (/** @type {number} */ v) => v.toLocaleString();
  const axes = usageAxes('x', title, tick, true);
  upsertChart('usageDailyChart', canvas, {
    type: 'bar',
    data: { labels: days.map(dayLabel), datasets },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', align: 'end' },
        subtitle,
        tooltip: { callbacks: {
          title: (/** @type {UsageChartItem[]} */ items) => usageFullDate(days[items[0].dataIndex].day),
          label: (/** @type {UsageChartItem} */ item) => (item.datasetIndex < bars.length ? ` ${item.dataset.label}: ${textOf(bars[item.datasetIndex].rows[item.dataIndex])}` : ` ${item.dataset.label}: ${item.parsed.y.toLocaleString()}`),
        } },
      },
      scales: {
        x: axes.x,
        y: { ...axes.y, display: bars.length > 0, ticks: { callback: tick, ...(metric === 'cost' ? {} : { precision: 0 }) } },
        ...(merged ? { y1: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, ticks: { precision: 0 },
          title: { display: true, text: 'Merged PRs', color: chartDefaults.color, font: { size: 11 } } } } : {}),
      },
    },
  });

  const head = ['Day', ...series.map(({ name }) => name), ...(merged ? ['Merged PRs'] : [])];
  const rows = days.map((entry, i) => html`<tr><th scope="row">${dayLabel(entry)}</th>${series.map(({ rows: each }) => html`<td class="usage-num">${textOf(each[i])}</td>`)}${merged ? html`<td class="usage-num">${merged[i].toLocaleString()}</td>` : ''}</tr>`);
  setHtml(table, usageTable(caption, head, rows, ''));
}

// usageViewSection and usageMountFigures create these render targets before any figure render.
/** @param {UsageSummary} summary @param {string} message */
function usageRenderRepository(summary, message) {
  const { figures: usage } = summary;
  const repository = state.usage.repo;
  const result = /** @type {HTMLElement} */ (document.getElementById('usageRepositoryResult'));

  const previousPaths = /** @type {HTMLDetailsElement|null} */ (result.querySelector('#usageRepositoryPaths'));
  const pathsOpen = previousPaths?.open ?? false;
  const pathsFocused = previousPaths?.contains(document.activeElement) ?? false;
  /** @type {HTMLElement} */ (document.getElementById('usagePrControls')).hidden = repository === USAGE_FILTER_ALL;
  /** @type {HTMLElement} */ (document.getElementById('usageSubnavRight')).hidden = repository === USAGE_FILTER_ALL;
  result.replaceChildren();
  if (repository === USAGE_FILTER_ALL) {
    const ranked = usageRanked(usage.byRepository);

    if (!message) {
      insertHtml(result, 'beforeend', html`<details class="talking-preview" id="usageRepositoryPaths"><summary>${icon('chevron-right', 'sm')}Repository paths</summary></details>`);
      const details = /** @type {HTMLDetailsElement} */ (result.querySelector('#usageRepositoryPaths'));
      const summary = /** @type {HTMLElement} */ (details.querySelector('summary'));
      details.open = pathsOpen;
      usageFillPaths(details, ranked.map(([key]) => key));
      // The paths are asked for when the disclosure first opens, a reopen after a new summary included; a replaced one asks nothing.
      details.addEventListener('toggle', () => {
        if (details.isConnected && details.open && !state.usage.summary?.paths && !state.usage.pages.has('paths')) usageAskPaths(ranked.map(([key]) => key), 0);
      });
      details.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && details.open) {
          event.stopPropagation();
          details.open = false;
          summary.focus();
        }
      });
      if (pathsFocused) summary.focus();
    } else if (pathsFocused) {
      usagePricingClose();
      /** @type {HTMLElement} */ (document.getElementById('usageRepo')).focus();
    }
    usageWithdrawPullRequestFigures(summary);
    return;
  }
  usagePaintPrStatus();
  const read = usageHeldRead();
  const analysis = /** @type {UsagePullRequestAnalysis} */ (summary.pullRequests);
  usageRenderRepositoryTables(read, analysis.cohort, message);
  usageRenderPrCosts(usage, read, analysis);
}

/** @param {UsagePullRequestRead|null} read @param {UsagePullRequest} pr */
function usageRepositoryPrLink(read, pr) {
  // The sample's repository does not exist, so its titles link nowhere.
  if (usageSampleHeld()) return html`#${pr.number} ${pr.title}`;
  // A PR link is rendered only from scoped results admitted against this same read.
  return html`<a href="https://github.com/${/** @type {UsagePullRequestRead} */ (read).repository.nameWithOwner}/pull/${pr.number}" target="_blank" rel="noopener noreferrer">#${pr.number} ${pr.title}</a>`;
}

// What the pull request tables, the selection and the Inspector last painted from; null without a held read.
/** @type {{read: UsagePullRequestRead, cohort: UsagePullRequestAnalysis['cohort']}|null} */
let usagePrScope = null;
// The control that made the selection, as a selector by route and number, so a clear can hand focus back to it.
/** @type {string|null} */
let usagePrSelectionOrigin = null;

// What in the pull request tables holds focus before a paint replaces it: an Inspect button, a row or the context row,
// as a selector for its replacement, or null.
function usagePrTableFocus() {
  const active = document.activeElement;
  const inspect = active?.getAttribute('data-usage-pr-inspect');
  if (inspect) return `[data-usage-pr-inspect="${inspect}"]`;
  const row = active?.getAttribute('data-usage-pr-row');
  if (row) return `[data-usage-pr-row="${row}"]`;
  const context = active?.closest('[data-usage-pr-cost-context]')?.getAttribute('data-usage-pr-cost-context');
  return context ? `[data-usage-pr-cost-context="${context}"], [data-usage-pr-row="${context}"]` : null;
}

/** @param {string|null} selector */
function usageRestorePrTableFocus(selector) {
  if (selector) /** @type {HTMLElement|null} */ (document.querySelector(selector) ?? document.getElementById('usagePrCostTitle'))?.focus();
}

// Selects a pull request of the held cohort by number from the control `origin` names; focus stays where it is.
/** @param {number} number @param {string} origin */
function usageSelectPr(number, origin) {
  const entry = usagePrScope?.cohort.costs.find(({ pr }) => pr.number === number);
  if (!entry) return;
  state.usage.selectedPr = entry.pr.id;
  usagePrSelectionOrigin = origin;
  usagePaintPrSelection(`Inspecting #${number}.`);
}

// Clears the selection and hands focus to the control that made it, or to the card's title once that is gone or hidden.
function usageClearPrSelection() {
  const origin = usagePrSelectionOrigin;
  state.usage.selectedPr = null;
  usagePrSelectionOrigin = null;
  usagePaintPrSelection('Inspector cleared.');
  const control = origin ? document.querySelector(origin) : null;
  /** @type {HTMLElement} */ (control?.checkVisibility() ? control : document.getElementById('usagePrCostTitle')).focus();
}

/** @param {string} announcement */
function usagePaintPrSelection(announcement) {
  if (!usagePrScope) return;
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usagePrInspectorBody')), usagePrInspectorBody(usagePrScope.read, usagePrScope.cohort));
  /** @type {HTMLElement} */ (document.getElementById('usagePrInspectorStatus')).textContent = announcement;
  usageApplyPrSelection();
}

// The Inspector under the plots: the selected pull request's figures by term, or how to pick one.
/** @param {UsagePullRequestRead} read @param {UsagePullRequestAnalysis['cohort']} cohort */
function usagePrInspectorBody(read, cohort) {
  const fact = usagePrFacts(cohort).find(({ pr }) => pr.id === state.usage.selectedPr);
  if (!fact) return html`<p class="usage-view-sub">Pick a pull request from a scatter, the table or a quick pick.</p>`;
  const { pr, tally, tools, priced, cost, lowerBound, cycleHours, costPerHour, turnsPerHour } = fact;
  const mergedAt = /** @type {string} */ (pr.mergedAt);
  const recordedTokens = usageTokensProcessed(tally.tokens);
  const noTime = 'No elapsed time';
  /** @type {[string, string|SafeHtml][]} */
  const terms = [
    ['Merged', html`<time datetime="${mergedAt}">${fmtFullDate(new Date(mergedAt))}</time>`],
    ['Tools', [...tools].sort().map(usageFlowTool).join(', ')],
    ['Turns', tally.turns.toLocaleString()],
    ['Cycle time', `${cycleHours.toFixed(1)}h`],
    ['Equivalent cost', priced ? usagePrCostAmount(/** @type {number} */ (cost), lowerBound) : 'No plotted cost: all its Turns are unpriced'],
    ['Cost per hour', !priced ? 'No priced cost' : costPerHour === null ? noTime : usagePrCostAmount(costPerHour, lowerBound)],
    ['Turns per hour', turnsPerHour === null ? noTime : turnsPerHour.toLocaleString(undefined, { maximumSignificantDigits: 3 })],
    ['Estimated tokens', html`${Number.isSafeInteger(recordedTokens) ? usageTokenAmount(recordedTokens.toLocaleString(), tally) : USAGE_INEXACT_RECORDED_TOKENS}
      <span class="usage-cost-note">From recorded token counts.</span>${usageTokensNote(tally)}`],
    ['Repository', read.repository.nameWithOwner],
  ];
  return html`<div class="usage-pr-inspector-head">
      <p class="usage-pr-inspector-title">${usageRepositoryPrLink(read, pr)}</p>
      <span class="usage-view-sub">Esc to close</span>
      <button type="button" class="btn btn-ghost" data-usage-pr-inspector-close>Close inspector</button>
    </div>
    <dl class="usage-pr-inspector-facts">${terms.map(([term, value]) => html`<div><dt>${term}</dt><dd>${value}</dd></div>`)}</dl>`;
}

// Shows the selected pull request wherever it appears: its dots, quick pick and Inspect button pressed and its row marked,
// or, with no row shown, a context row saying why. Focus stays where it is.
function usageApplyPrSelection() {
  const selected = usagePrScope?.cohort.costs.find(({ pr }) => pr.id === state.usage.selectedPr)?.pr;
  const number = selected ? String(selected.number) : null;
  for (const control of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-usage-pr-dot], [data-usage-pr-cycle-dot], [data-usage-pick], [data-usage-pr-inspect]'))) {
    const { usagePrDot, usagePrCycleDot, usagePick, usagePrInspect } = control.dataset;
    control.setAttribute('aria-pressed', String((usagePrDot ?? usagePrCycleDot ?? usagePick ?? usagePrInspect) === number));
  }
  for (const row of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-usage-pr-row]'))) row.classList.toggle('usage-pr-selected', row.dataset.usagePrRow === number);
  document.querySelector('[data-usage-pr-cost-context-body]')?.remove();
  if (!usagePrScope || !selected || document.querySelector(`[data-usage-pr-row="${number}"]`)) return;
  const { read } = usagePrScope;
  const matched = state.usage.prTable.rows.find(item => item.pr.number === selected.number);
  const reason = state.usage.prTable.aboveP85 && !matched?.aboveP85
    ? 'This pull request is hidden by the percentile filter.' : 'This pull request is hidden by the current search.';
  const context = html`<tr data-usage-pr-cost-context="${selected.number}" tabindex="-1" aria-describedby="usagePrCostContextReason">
    <th scope="row" colspan="${USAGE_PR_COLUMNS.length}">
      <div class="usage-pr-context-content">
        ${usageRepositoryPrLink(read, selected)} <span>Merged</span>
        <div id="usagePrCostContextReason">Selected pull request. ${reason}</div>
      </div>
    </th>
  </tr>`;
  const ordinary = /** @type {HTMLElement} */ (document.querySelector('#usagePullRequestTable tbody'));
  insertHtml(ordinary, 'beforebegin', html`<tbody data-usage-pr-cost-context-body>${context}</tbody>`);
}

// A pull request's cost as a share of the costliest one shown; an Unpriced or zero cost draws nothing.
/** @param {number|null} cost @param {number} highest @param {boolean} aboveP85 */
function usagePrCostBar(cost, highest, aboveP85) {
  if (!cost) return '';
  return html`<span class="usage-pr-cost-track" aria-hidden="true"><span class="usage-pr-cost-fill${aboveP85 ? ' usage-pr-cost-fill-p85' : ''}" style="width: ${cost / highest * 100}%"></span></span>`;
}

/** @param {UsagePullRequestRead|null} read @param {UsagePullRequestAnalysis['cohort']} cohort @param {string} message */
function usageRenderRepositoryTables(read, cohort, message) {
  const held = usagePrTableFocus();
  usagePrScope = read ? { read, cohort } : null;
  const tables = /** @type {HTMLElement} */ (document.getElementById('usageRepositoryTables'));
  const searchField = /** @type {HTMLElement} */ (document.getElementById('usagePrSearchField'));
  const entries = read ? usagePrFacts(cohort) : [];
  const priced = entries.filter(row => row.priced);
  // Compare at the billionths-of-a-dollar scale the summary's exact amounts use, so split Turns stay tied.
  /** @param {number} cost */
  const costBillionths = (cost) => Math.round(cost * 1e9);
  const threshold = priced.length ? percentile(priced.map(({ tally }) => costBillionths(tally.cost)), 85) : null;

  /** @type {UsagePrRow[]} */
  const prs = entries.map(fact => {
    const { pr, tally, tools, cycleHours, costPerHour, lowerBound, priced, cost } = fact;
    const sortedTools = [...tools].sort();
    const names = sortedTools.map(usageFlowTool).join(', ');
    const aboveP85 = priced && threshold !== null && costBillionths(tally.cost) > threshold;
    const merged = /** @type {string} */ (pr.mergedAt);
    // A repaint only rescales the cost bar, so everything else in the row is formatted once.
    const cells = html`<th scope="row">${usageRepositoryPrLink(read, pr)} <button type="button" class="linklike usage-pr-inspect" data-usage-pr-inspect="${pr.number}" aria-pressed="false">Inspect<span class="visually-hidden"> #${pr.number}</span></button>${aboveP85 ? html`<span class="usage-pr-percentile">Above 85th percentile</span>` : ''} </th>
        <td><time datetime="${merged}">${fmtFullDate(new Date(merged))}</time></td><td>${sortedTools.map((tool, index) => html`${index ? ', ' : ''}${usageKpiToolName(tool)}`)}</td>
        <td class="usage-num">${cycleHours.toFixed(1)}h</td><td class="usage-num">${tally.turns.toLocaleString()}</td>
        <td class="usage-num">${!priced ? 'No priced cost' : costPerHour === null ? 'No elapsed time' : usagePrCostAmount(costPerHour, lowerBound)}</td>`;
    const costFigure = cost === null ? 'Unpriced' : usageCostLine(usageFormatCost(cost, lowerBound), lowerBound);
    return { ...fact, names, aboveP85, searchText: `#${pr.number} ${pr.title} ${names}`.toLowerCase(),
      markup: highest => html`<tr data-usage-pr-row="${pr.number}" tabindex="-1">
        ${cells}
        <td class="usage-num">${costFigure}${usagePrCostBar(cost, highest, aboveP85)}</td></tr>` };
  });
  Object.assign(state.usage.prTable, { rows: prs, total: prs.length });
  if (!prs.length && state.usage.pullRequests.status === 'unavailable' && searchField.contains(document.activeElement)) {
    const retry = /** @type {HTMLButtonElement} */ (document.getElementById('usagePrLoad'));
    if (!retry.disabled) retry.focus();
  }
  searchField.hidden = !prs.length;

  /** @param {string} label @param {number} column */
  const sortHead = (label, column) => {
    const key = USAGE_PR_COLUMNS[column];
    const content = prs.length
      ? html`<button type="button" class="linklike usage-sort" data-usage-sort="${key}">${label}${icon('arrow-up', 'sm')}</button>`
      : label;
    return html`<th scope="col"${column > 2 ? html` class="usage-num"` : ''}>${content}</th>`;
  };
  setHtml(tables, html`<div class="usage-table-wrap" id="usagePullRequestTable" role="region" aria-label="Pull requests">${usageTable('Merged pull requests',
    USAGE_PR_COLUMNS.map(key => USAGE_PR_SORTS[key].label), [], prs.length ? '' : message || (read
      ? 'No merged pull requests with matched usage. Check the range and filters above.'
      : 'Pull requests not checked. Refresh pull requests to match these Turns.'),
    { tallies: prs.map(({ tally }) => tally), headCell: sortHead })}</div>`);
  tables.querySelector('.usage-table-name')?.classList.add('visually-hidden');
  if (prs.length) usagePaintPrRows();
  else usageApplyPrSelection();
  usageRestorePrTableFocus(held);

}

/** @param {number} ms */
function usageSessionStart(ms) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** @param {number} ms */
function usageSessionTime(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { timeStyle: 'short' });
}

// Turns, recorded tokens and equivalent cost cells, each marked when it is a lower bound.
/** @param {UsageSummaryTally} tally */
function usageQuantityCells(tally) {
  return html`<td class="usage-num">${tally.turns.toLocaleString()}</td><td class="usage-num">${usageTokenAmount(usageTokensProcessed(tally.tokens).toLocaleString(), tally)}</td>${usageCostCell(tally)}`;
}

// Focus the session's row button; a day's session not listed focuses the list's Show more while it is on the page, else the title.
/** @param {string|null} sessionId */
function usageFocusSession(sessionId) {
  const index = sessionId === null ? -1 : state.usage.sessionsShown.indexOf(sessionId);
  const more = state.usage.costDay && sessionId !== null ? usageMoreBlocks.get('daySessions')?.querySelector('button') : null;
  const target = index >= 0 ? document.querySelector(`[data-usage-session="${index}"]`) : more?.isConnected ? more : null;
  /** @type {HTMLElement} */ (target ?? document.getElementById('usageSessionTitle')).focus();
}

/** @param {Date} day @param {'chart'|'table'} origin */
function usageOpenCostDay(day, origin) {
  state.usage.costDay = { day, origin, session: null };
  usagePickSubview('activity');
  renderUsageView().then((painted) => painted && usageFocusSession(null));
}

async function usageCloseCostDay() {
  const costDay = state.usage.costDay;
  if (!costDay) return;
  state.usage.costDay = null;
  usagePickSubview('overview');
  if (!await renderUsageView()) return;
  const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('usageCostTrendChart'));
  const data = /** @type {HTMLDetailsElement} */ (document.getElementById('usageCostData'));
  // A table day past the periods shown hands focus to the table's Show more.
  const source = costDay.origin === 'table'
    ? data.querySelector(`[data-usage-cost-day="${costDay.day.getTime()}"]`) ?? data.querySelector('[data-usage-more="periods"]') ?? null
    : canvas.closest('.chart-wrap[hidden]') ? null : canvas;
  if (source && costDay.origin === 'table') data.open = true;
  /** @type {HTMLElement} */ (source ?? data.querySelector('summary')).focus();
}

/** @type {[keyof UsageSessionTurn['counts'], string, string][]} */
const USAGE_TURN_TOKEN_CLASSES = [
  ['input', 'input', 'Input'],
  ['cacheRead', 'cache-read', 'Cache read'],
  ['cacheWrite', 'cache-write', 'Cache write'],
  ['output', 'output', 'Output'],
];

// A session's Turns as a radio group of token stacks on the scale of the session's largest Turn, the loaded page first; Show
// more appends the next Turns in place, so the checked Turn and its readout stay.
/** @param {HTMLElement} timeline @param {NonNullable<UsageSummary['session']>} detail @param {number} selected */
function usageRenderSessionTurns(timeline, { turns, peak }, selected) {
  const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  /** @param {UsageSessionTurn} turn */
  const labelOf = ({ time, model }) => ({ time: dateTime.format(time).replace(/\s/g, ' '), model: model.trim() ? model : 'No model recorded' });
  /** @param {number} index */
  const readout = (index) => {
    const turn = turns.items[index];
    const { counts, outputUnchecked } = turn;
    const { time, model } = labelOf(turn);
    return html`<p>Turn ${index + 1} · ${time} · ${model}</p>
      <dl>${USAGE_TURN_TOKEN_CLASSES.map(([key, , label]) => html`<div>
        <dt>${label}</dt><dd>${counts[key]?.toLocaleString() ?? 'Not recorded'}${key === 'output' && outputUnchecked ? ' (recording unchecked)' : ''}</dd>
      </div>`)}</dl>`;
  };
  /** @param {number} from */
  const choices = (from) => turns.items.slice(from).map((turn, offset) => {
    const index = from + offset;
    const { identity, counts, model } = turn;
    const previousModel = turns.items[index - 1]?.model;
    const changed = Boolean(previousModel?.trim() && model.trim() && previousModel !== model);
    const number = `Turn ${index + 1}`;
    const label = labelOf(turn);
    const segments = USAGE_TURN_TOKEN_CLASSES.map(([key, tokenClass]) => {
      const count = counts[key] ?? 0;
      // Validated counts are finite, and a positive count makes the session's peak positive.
      return count > 0 ? html`<span data-token-class="${tokenClass}" style="block-size:${count / peak * 100}%"></span>` : '';
    });
    return html`<label class="usage-turn-choice">
      <input class="visually-hidden" type="radio" name="usage-session-turn" value="${index}" data-usage-turn="${identity}"${index === selected ? html` checked` : ''}
        aria-description="${label.time}, ${label.model}">
      <span class="usage-turn-stack" aria-hidden="true">${segments}</span>
      <span class="usage-turn-number">${number}</span>
      <span class="usage-turn-change">${changed ? 'Model change' : ''}</span>
    </label>`;
  });
  setHtml(timeline, html`
    <h5 id="usageSessionTurnsLabel">Tokens by Turn</h5>
    <ul class="usage-turn-key" role="list">
      ${USAGE_TURN_TOKEN_CLASSES.map(([, tokenClass, label]) => html`<li><span class="flow-bar-swatch" data-token-class="${tokenClass}" aria-hidden="true"></span>${label}</li>`)}
    </ul>
    <div class="flow-bar-viewport" tabindex="-1">
      <div class="usage-turn-plot">
        <div class="usage-turn-axis">${peak ? html`<span><span class="visually-hidden">Peak recorded tokens </span><span>${peak.toLocaleString()}</span></span>` : ''}<span>0</span></div>
        <div class="usage-turn-choices" role="radiogroup" aria-labelledby="usageSessionTurnsLabel" aria-describedby="usageSessionTurnsHint">
          ${choices(0)}
        </div>
      </div>
    </div>
    <p class="flow-bar-hint" id="usageSessionTurnsHint">Select a Turn to see its details. Use the arrow keys to move between Turns, or scroll the plot to see more.</p>
    ${peak === 0 ? html`<p class="usage-view-sub usage-turn-empty">No positive token counts were recorded. Pick another session to see token bars.</p>` : ''}
    <section class="usage-turn-details" aria-labelledby="usageSessionTurnDetailsLabel">
      <h6 id="usageSessionTurnDetailsLabel">Turn details</h6>
      <div id="usageSessionTurnReadout" aria-live="polite" aria-atomic="true">${readout(selected)}</div>
    </section>`);
  const details = /** @type {HTMLElement} */ (timeline.querySelector('#usageSessionTurnReadout'));
  timeline.addEventListener('change', ({ target }) => {
    if (!(target instanceof HTMLInputElement) || target.dataset.usageTurn === undefined) return;
    if (document.activeElement !== target) target.focus();
    setHtml(details, readout(Number(target.value)));
  });
  // A page appends to the timeline shown when it lands, which a repaint of the same summary may have drawn afresh.
  /** @param {HTMLElement} shown */
  const more = (shown) => usageMoreControl('sessionTurns', /** @type {HTMLElement} */ (shown.querySelector('.flow-bar-viewport')), turns.items.length, turns.total,
    (offset) => usageAskPage('sessionTurns', { kind: 'sessionTurns' }, offset, (page, focus) => {
      const live = /** @type {HTMLElement} */ (document.getElementById('usageSessionTurns'));
      const group = /** @type {HTMLElement} */ (live.querySelector('.usage-turn-choices'));
      turns.items.push(.../** @type {UsageSessionTurn[]} */ (page.items));
      insertHtml(group, 'beforeend', html`${choices(offset)}`);
      more(live);
      if (focus) /** @type {HTMLElement|null} */ (group.querySelectorAll('input')[offset])?.focus();
    }));
  more(timeline);
}

// Names the sessions card for the opened Cost trend day or the picked range. Clearing the view calls it too, so a hidden
// card never keeps the day.
function usageNameSessions() {
  const { costDay } = state.usage;
  const title = /** @type {HTMLElement} */ (document.getElementById('usageSessionTitle'));
  const subtitle = /** @type {HTMLElement} */ (document.getElementById('usageSessionSubtitle'));
  const back = /** @type {HTMLButtonElement} */ (document.getElementById('usageBackToCostTrend'));
  title.textContent = costDay ? `Sessions on ${usageFullDate(costDay.day)}` : 'Largest sessions';
  subtitle.textContent = costDay ? 'Each session’s Turns on this day with the current filters' : 'Each session’s Turns in the picked range and filters';
  back.hidden = costDay === null;
}

// usageViewSection and usageMountFigures create these render targets before any figure render.
// A Cost trend day the figures no longer list was dropped before the summary was asked for (usageSummaryRequest).
/** @param {UsageSummary} summary @param {string} message */
function usageRenderSessions(summary, message) {
  const { costDay } = state.usage;
  let { session } = state.usage;
  let sessions = summary.figures.sessions;
  const result = /** @type {HTMLElement} */ (document.getElementById('usageSessionResult'));
  const title = /** @type {HTMLElement} */ (document.getElementById('usageSessionTitle'));
  const back = /** @type {HTMLButtonElement} */ (document.getElementById('usageBackToCostTrend'));
  if (costDay) {
    const day = /** @type {NonNullable<UsageSummary['costDay']>} */ (summary.costDay);
    sessions = day.sessions;
    session = costDay.session;
    message = day.total.turns ? '' : 'No usage was recorded on this day with the current filters.';
  }

  // A repaint rewrites the card, so carry forward focus on the session or Turn where it survives.
  const held = document.activeElement;
  usageNameSessions();
  back.onclick = usageCloseCostDay;
  if (back.hidden && held === back) title.focus();
  const refocus = held !== null && result.contains(held);
  // A row button names its session by its index; focus anywhere else in the card returns to the open session's row.
  const heldId = refocus && held instanceof HTMLElement && held.dataset.usageSession !== undefined
    ? state.usage.sessionsShown[Number(held.dataset.usageSession)] ?? null : session;
  // The range's list came limited to USAGE_SESSIONS_SHOWN; a day's lists its sessions a page at a time.
  const { ranked: shown, count: total, unpriced } = sessions;
  state.usage.sessionsShown = shown.map(({ sessionId }) => sessionId);
  const detail = session === null ? null : summary.session;
  const open = detail ? state.usage.sessionsShown.indexOf(/** @type {string} */ (session)) : -1;
  const count = total === 1 ? 'The only session in this selection.'
    : shown.length === total ? `All ${total.toLocaleString()} sessions in this selection, costliest first.`
      : `The ${shown.length.toLocaleString()} costliest of ${total.toLocaleString()} sessions in this selection.`;
  const note = message ? '' : unpriced ? `${count} Sessions with no priced Turn: ${unpriced.toLocaleString()}, ranked last by tokens.` : count;

  const scope = JSON.stringify([session, costDay?.day.getTime() ?? null]);
  let focusedTurn = -1;
  if (detail && open >= 0 && held instanceof HTMLInputElement && held.closest('#usageSessionTurns')?.getAttribute('data-scope') === scope) {
    focusedTurn = detail.turns.items.findIndex(({ identity }) => identity === held.dataset.usageTurn);
  }
  const heading = detail ? `First Turn in this selection ${usageSessionStart(detail.days[0].first)}` : 'Session not in this selection';
  const named = html`<h4>${heading}</h4><p class="usage-view-sub" id="usageSessionId">Session ${session}</p>`;
  /** @type {SafeHtml|string} */
  let opened = '';
  if (detail && open >= 0) {
    const { tally } = detail;
    /** @param {string} id @param {SafeHtml} table */
    const wrap = (id, table) => html`<div class="usage-table-wrap" id="${id}">${table}</div>`;
    const models = usageRanked(detail.byModel);
    const linked = usageRanked(detail.byWorkItem).filter(([key]) => key !== null);
    const unnamed = detail.byWorkItem.get(null);
    const workRows = linked.map(([key, workTally]) => html`<tr><th scope="row">${usageGroupLabel(key)}</th>${usageQuantityCells(workTally)}</tr>`);
    if (unnamed) workRows.push(html`<tr><th scope="row">No work item named</th>${usageQuantityCells(unnamed)}</tr>`);
    const noWork = linked.length ? '' : html`<span id="usageSessionNoWork">No Turn of this session names a work item. To link later sessions, work on a job/&lt;number&gt; branch or in a job-&lt;number&gt; worktree of a recorded repository, or on a branch named with one Jira key.</span> <span>For Codex, use a checkout the log identifies for that Turn.</span>`;
    opened = html`${named}<p id="usageSessionTotal">${usageTurnCount(tally.turns)}; ${usageTokenAmount(usageTokensProcessed(tally.tokens).toLocaleString(), tally)} recorded tokens; ${usageCostAmount(tally.cost, tally)}</p>
      <section class="usage-turn-timeline" id="usageSessionTurns" aria-labelledby="usageSessionTurnsLabel" data-scope="${scope}"></section>
      <div class="usage-tables">
        ${wrap('usageSessionModels', usageTable('Models', ['Model', 'Turns', 'Recorded tokens', 'Equivalent cost'], models.map(([model, modelTally]) =>
    html`<tr><th scope="row">${model}</th>${usageQuantityCells(modelTally)}</tr>`), '', { tallies: models.map(([, modelTally]) => modelTally) }))}
        ${wrap('usageSessionDays', usageTable('Turns by day', ['Day', 'Time', 'Turns', 'Recorded tokens', 'Equivalent cost'], detail.days.map(({ day, tally: dayTally, first, last }) => {
    const [from, to] = [usageSessionTime(first), usageSessionTime(last)];
    return html`<tr><th scope="row">${usageFullDate(new Date(day))}</th><td>${from === to ? from : `${from} to ${to}`}</td>${usageQuantityCells(dayTally)}</tr>`;
  }), '', { tallies: detail.days.map(({ tally: dayTally }) => dayTally), headCell: (label, column) => html`<th scope="col"${column > 1 ? html` class="usage-num"` : ''}>${label}</th>` }))}
        ${wrap('usageSessionWork', usageTable('Work items named', ['Work item', 'Turns', 'Recorded tokens', 'Equivalent cost'], workRows, '', { note: noWork, tallies: [...linked.map(([, workTally]) => workTally), ...(unnamed ? [unnamed] : [])] }))}
      </div>`;
  }
  // An open session with no row to open below says why above the list, and closes from there. Only a day's list pages, so
  // only it can offer more sessions.
  const gone = detail ? `This session is not among the sessions listed. ${costDay && shown.length < total ? 'Close it, or show more sessions.' : 'Close it.'}`
    : costDay ? 'This session has no Turns on this day with the current filters. Clear a filter to see it again, or close it.'
      : 'This session has no Turns in the picked range and filters. Widen the range or clear a filter to see it again, or close it.';
  const goneNote = session !== null && open < 0 ? html`<div class="usage-session-gone">${named}<p class="usage-view-empty" id="usageSessionGone">${gone}</p>
    <div class="usage-view-actions"><button type="button" class="btn btn-ghost" id="usageSessionClose">Close session</button></div></div>` : '';

  const head = ['First Turn', 'Work items', 'Tool', 'Repository', 'Turns', 'Recorded tokens', 'Equivalent cost'];
  const rows = shown.flatMap(({ tally, runtimes, repositories, first, workItems }, index) => {
    // A reference ending #<digits> shows as its number; its repository is the row's.
    const chips = workItems.length ? workItems.map((reference) => html`<span class="usage-chip">${/#\d+$/.exec(reference)?.[0] ?? reference}</span>`) : html`<span class="usage-chip">None</span>`;
    const pills = [...runtimes].sort().map((key) => html`<span class="usage-tool-pill"><span class="usage-pr-key-mark" data-shape="${USAGE_RUNTIME_SHAPES.get(key) ?? 'single'}" aria-hidden="true"></span>${USAGE_RUNTIME_LABELS.get(key) ?? key}</span>`);
    const repositoryLabels = [...repositories].filter(key => key !== null).sort().map(usageGroupLabel);
    const labels = repositories.has(null) ? [...repositoryLabels, usageGroupLabel(null)] : repositoryLabels;
    const expanded = index === open;
    const start = usageSessionStart(first);
    // The sample holds no session's detail to open.
    const toggle = usageSampleHeld() ? start : html`<button type="button" class="btn btn-ghost usage-session-toggle" data-usage-session="${index}" aria-expanded="${String(expanded)}"${expanded ? html` aria-controls="usageSessionDetail"` : ''}>${icon('chevron-right', 'sm')}${start}</button>`;
    const row = html`<tr tabindex="-1"><th scope="row">${toggle}</th><td><span class="usage-session-tags">${chips}</span></td><td><span class="usage-session-tags">${pills}</span></td><td>${labels.join(', ')}</td>${usageQuantityCells(tally)}</tr>`;
    return expanded ? [row, html`<tr class="usage-session-detail" id="usageSessionDetail"><td colspan="${head.length}">${opened}</td></tr>`] : [row];
  });
  setHtml(result, html`${goneNote}<div class="usage-table-wrap" id="usageSessionTable">${usageTable('Sessions', head, rows, message, { note, tallies: shown.map(({ tally }) => tally), headCell: (label, column) => html`<th scope="col"${column > 2 ? html` class="usage-num"` : ''}>${label}</th>` })}</div>`);
  /** @param {string|null} picked */
  const pick = (picked) => {
    if (costDay) costDay.session = picked;
    else state.usage.session = picked;
  };
  // A row opens its session, or closes it when it is the open one.
  for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (result.querySelectorAll('[data-usage-session]'))) button.addEventListener('click', () => {
    const picked = state.usage.sessionsShown[Number(button.dataset.usageSession)];
    pick(picked === (costDay ? costDay.session : state.usage.session) ? null : picked);
    renderUsageView().then((painted) => painted && usageFocusSession(picked));
  });
  result.querySelector('#usageSessionClose')?.addEventListener('click', () => {
    pick(null);
    renderUsageView().then((painted) => painted && usageFocusSession(session));
  });
  if (costDay) {
    const table = /** @type {HTMLElement} */ (result.querySelector('#usageSessionTable'));
    usageMoreControl('daySessions', table, shown.length, total, (offset) => usageAskPage('daySessions', { kind: 'daySessions' }, offset, (page, focus) => {
      shown.push(...usageReceiveSessions({ ranked: /** @type {UsageAnswerSessions['ranked']} */ (page.items), count: total, unpriced }).ranked);
      usageRenderSessions(summary, message);
      if (focus) /** @type {HTMLElement|null} */ (document.querySelector(`[data-usage-session="${offset}"]`)?.closest('tr') ?? null)?.focus();
    }));
  }
  if (detail && open >= 0) {
    const timeline = /** @type {HTMLElement} */ (result.querySelector('#usageSessionTurns'));
    usageRenderSessionTurns(timeline, detail, Math.max(0, focusedTurn));
    if (focusedTurn >= 0) /** @type {HTMLInputElement} */ (timeline.querySelector('input:checked')).focus();
  }
  if (refocus && focusedTurn < 0) usageFocusSession(heldId);
}

/** @param {Date} day */
function usageFullDate(day) {
  return day.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
}

// What a partial period counts: its one day, or its first and last day inside the range.
/** @param {UsagePeriod} period */
function usagePartialText({ from, to }) {
  /** @param {Date} day */
  const date = (day) => day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `Partial: ${from.getTime() === to.getTime() ? date(from) : `${date(from)} to ${date(to)}`} only`;
}

// The one table under the cost trend, for the picked granularity; `dayMessage` stands in for its rows. The chart's card
// holds the cost label and the lower-bound reasons. It shows a page of periods, and Show more appends the next page into the
// same table.
/** @param {UsageAggregate} usage @param {string} dayMessage */
function usageRenderPeriodTable(usage, dayMessage) {
  const { costPeriod } = state.usage;
  const granularity = USAGE_COST_GRANULARITY[costPeriod];
  // Null days always come with a dayMessage.
  const periods = usageCostPeriods(usage, usage.days ?? [], costPeriod);
  const table = /** @type {HTMLElement} */ (document.getElementById('usagePeriodTable'));
  const rows = periods.map((period) => {
    const date = granularity.name(period.start);
    const label = costPeriod === 'day' && !usageSampleHeld()
      ? html`<button type="button" class="btn btn-ghost chart-list-btn" data-usage-cost-day="${period.start.getTime()}" aria-label="View sessions on ${date}">${date}</button>`
      : html`${date}${period.partial ? html` <span class="usage-period-partial">${usagePartialText(period)}</span>` : ''}`;
    return usagePeriodRow(label, period.tally);
  });
  setHtml(table, usageTable(granularity.caption, [granularity.label, 'Turns', 'Sessions', 'Cost'], rows.slice(0, USAGE_PAGE_LENGTH), dayMessage));
  const body = /** @type {HTMLTableSectionElement} */ (table.querySelector('tbody'));
  /** @param {number} from */
  const wire = (from) => {
    for (const row of [...body.rows].slice(from)) {
      row.querySelector('[data-usage-cost-day]')?.addEventListener('click', ({ currentTarget }) =>
        usageOpenCostDay(new Date(Number(/** @type {HTMLElement} */ (currentTarget).dataset.usageCostDay)), 'table'));
    }
  };
  wire(0);
  // A message's table shows no periods, so it has no Show more.
  usageMoreRows('periods', table, rows, dayMessage ? 0 : rows.length, wire);
}

// Weekday rows from Monday, the house week start; each cell's title names its weekday, hour and count.
/** @param {number[][]} grid @param {string} message */
function usageRenderHeatmap(grid, message) {
  const el = /** @type {HTMLElement} */ (document.getElementById('usageHeatmap'));
  const peak = /** @type {HTMLElement} */ (document.getElementById('usageHeatmapPeak'));
  peak.textContent = '';
  if (message) {
    setHtml(el, html`<p class="usage-view-empty">${message}</p>`);
    return;
  }
  const max = Math.max(...grid.flat());
  /** @param {number} h */
  const hour = (h) => `${String(h).padStart(2, '0')}:00`;
  const order = [1, 2, 3, 4, 5, 6, 0];
  // The first maximum scanning Monday to Sunday, then hour 0 to 23.
  const peakDay = order.find((day) => grid[day].includes(max)) ?? 0;
  peak.textContent = `Busiest hour: ${USAGE_WEEKDAYS[peakDay]} ${hour(grid[peakDay].indexOf(max))}, ${usageTurnCount(max)}`;
  const head = html`<span></span>${Array.from({ length: 24 }, (_, h) => html`<span class="usage-heat-hour">${h % 3 ? '' : hour(h)}</span>`)}`;
  const rows = order.map((day) => html`<span class="usage-heat-day">${USAGE_WEEKDAYS[day].slice(0, 3)}</span>${grid[day].map((count, h) => {
    const tip = `${USAGE_WEEKDAYS[day]} ${hour(h)}–${hour(h + 1)}: ${usageTurnCount(count)}`;
    return html`<span class="usage-heat-cell usage-heat-${count ? Math.ceil(4 * count / max) : 0}" role="img" title="${tip}" aria-label="${tip}"></span>`;
  })}`);
  setHtml(el, html`<div class="usage-heatmap">${head}${rows}</div>`);
}

// Thinking is part of output, so it is disclosed under output and never added as a class.
/** @param {UsageSummaryTally} total */
function usageThinkingLine(total) {
  if (!total.thinkingReported) return `Output, of which thinking: not reported on any of the ${usageTurnCount(total.turns)}.`;
  return `Output, of which thinking: ${total.tokens.thinking.toLocaleString()} (reported on ${total.thinkingReported.toLocaleString()} of ${usageTurnCount(total.turns)}).`;
}

/** @param {UsageAggregate} usage @param {string} message */
function usageRenderTokenNotes(usage, message) {
  const el = /** @type {HTMLElement} */ (document.getElementById('usageTokenNotes'));
  if (message) {
    setHtml(el, html`<p class="usage-view-empty">Cache hit ratio unavailable. ${message}</p>`);
    return;
  }
  const ratio = usage.cacheHitRatio === null
    ? 'Cache hit ratio unavailable: this selection records no input, cache read or cache write tokens.'
    : html`Cache hit ratio: <strong>${(usage.cacheHitRatio * 100).toFixed(1)}%</strong>`;
  const { cacheWriteUnreported, codexCacheWriteUnreported, antigravityCacheWriteUnreported, longContext, turns } = usage.total;
  const codexNote = codexCacheWriteUnreported ? '; Codex does not charge for cache writes (OpenAI\'s Codex rate card)' : '';
  const googleNote = antigravityCacheWriteUnreported ? '; Google bills Gemini implicit caching with no cache write charge' : '';
  const cacheWrite = cacheWriteUnreported
    ? html`<p id="usageCacheWrite">Cache write not reported on ${cacheWriteUnreported.toLocaleString()} of ${usageTurnCount(turns)}${codexNote}${googleNote}.</p>`
    : '';
  const { above, inputRates, output } = USAGE_OPENAI_LONG_CONTEXT;
  const longContextNote = longContext
    ? html`<p id="usageLongContext">Long-context rates applied to ${longContext.toLocaleString()} of ${usageTurnCount(turns)}: OpenAI prices a prompt over ${above.toLocaleString()} tokens at ${inputRates}x input and cache rates and ${output}x output.</p>`
    : '';
  const { cacheWrite5m, cacheWrite1h, cacheWrite: cacheWriteUnknown } = usage.total.tokens;
  const split = html`<p id="usageCacheWriteSplit">Cache write by duration: 5-minute ${cacheWrite5m.toLocaleString()}; 1-hour ${cacheWrite1h.toLocaleString()}${cacheWriteUnknown ? `; duration not recorded ${cacheWriteUnknown.toLocaleString()}` : ''}.</p>`;
  setHtml(el, html`<p id="usageThinking">${usageThinkingLine(usage.total)}</p><p id="usageCacheHit" title="${USAGE_CACHE_HIT_DEFINITION}">${ratio}</p>${split}${cacheWrite}${longContextNote}`);
}

// A label wrapped into lines no wider than `room`: it breaks after a hyphen, underscore, dot, slash or space,
// and inside a part only when the part alone is wider; the lines join back to the name.
/** @param {string} name @param {number} room @param {(text: string) => number} measure @returns {string[]} */
function wrapToWidth(name, room, measure) {
  const parts = name.match(/[^-_./ ]*[-_./ ]|[^-_./ ]+/g) ?? [name];
  /** @type {string[]} */
  const lines = [];
  let line = '';
  for (const part of parts) {
    if (measure(line + part) <= room) { line += part; continue; }
    if (line) lines.push(line);
    line = '';
    if (measure(part) <= room) { line = part; continue; }
    for (const char of part) {
      if (line && measure(line + char) > room) { lines.push(line); line = ''; }
      line += char;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Axes in the house chart colours; the value axis carries the figure.
/** @param {'x'|'y'} indexAxis @param {string} valueTitle @param {((value: number) => string)|undefined} [valueTick] @param {boolean} [stacked] */
function usageAxes(indexAxis, valueTitle, valueTick, stacked = false) {
  const value = {
    beginAtZero: true, stacked, grid: { color: chartDefaults.grid }, ticks: valueTick ? { callback: valueTick } : { precision: 0 },
    title: { display: true, text: valueTitle, color: chartDefaults.color, font: { size: 11 } },
  };
  const index = { stacked, grid: { color: chartDefaults.grid } };
  return indexAxis === 'y' ? { x: value, y: index } : { x: index, y: value };
}

// Lines a chart carries under its plot, so a copied image has them; its canvas's accessible name carries them too.
// A chart passes `shown` false when the page holds the lines as text, and chartExportCanvas then draws them under
// the plot of the image alone.
/** @param {'usageCostTrendChart'|'usageCostByModel'|'usagePrCostScatter'|'usagePrCycleScatter'|'usageDailyChart'} name @param {string} description @param {string[]} lines @param {boolean} [shown] */
function usageChartSubtitle(name, description, lines, shown = true) {
  /** @type {HTMLCanvasElement} */ (document.getElementById(name)).setAttribute('aria-label', [description, ...lines.map((line) => `${line}.`)].join(' '));
  return { display: shown && lines.length !== 0, text: lines, position: 'bottom', align: 'start', color: chartDefaults.color, font: { size: 11 }, padding: { top: 8 } };
}

/** @param {UsageAggregate} usage @param {NonNullable<UsageAggregate['days']>} days */
function usageRenderTrendCharts(usage, days) {
  const { total } = usage;
  const { costPeriod } = state.usage;
  const granularity = USAGE_COST_GRANULARITY[costPeriod];
  const periods = usageCostPeriods(usage, days, costPeriod);
  // The sample holds no day's sessions to open.
  const opensDay = costPeriod === 'day' && !usageSampleHeld();
  const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('usageCostTrendChart'));
  if (opensDay) canvas.tabIndex = -1;
  else canvas.removeAttribute('tabindex');
  canvas.style.cursor = '';
  const partial = periods.some((period) => period.partial);
  const bar = { backgroundColor: chartAccentRgba(0.75), borderColor: chartAccentHex(), borderWidth: 1, borderRadius: 2, maxBarThickness: 48 };

  // The notes under the chart, one span each; the key's swatch wears the partial bars' fill and border.
  const notes = /** @type {HTMLElement} */ (document.getElementById('usageCostPeriodNotes'));
  setHtml(notes, html`${partial ? html`<span class="usage-chart-note"><span class="usage-partial-swatch" aria-hidden="true"></span>${USAGE_PARTIAL_KEY}</span>` : ''}${costPeriod === 'week' ? html`<span class="usage-chart-note">Weeks start on Monday</span>` : ''}${opensDay ? html`<span class="usage-chart-note">Select a day in the chart or View data to see sessions</span>` : ''}`);
  const swatch = /** @type {HTMLElement|null} */ (notes.querySelector('.usage-partial-swatch'));
  if (swatch) Object.assign(swatch.style, { background: chartAccentRgba(0.3), borderColor: chartAccentHex() });

  // A period without Turns is a zero bar that reads "No usage recorded"; hovering its column shows it.
  upsertChart('usageCostTrendChart', canvas, {
    type: 'bar',
    data: { labels: periods.map((period) => period.start.toLocaleDateString(undefined, granularity.tick)), datasets: [{ label: 'Equivalent cost', data: periods.map(({ tally }) => tally.cost), ...bar, backgroundColor: periods.map((period) => chartAccentRgba(period.partial ? 0.3 : 0.75)) }] },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      ...(opensDay ? {
        onClick: (/** @type {unknown} */ _event, /** @type {{index: number}[]} */ [hit]) => {
          if (hit) usageOpenCostDay(periods[hit.index].start, 'chart');
        },
        onHover: (/** @type {unknown} */ _event, /** @type {{index: number}[]} */ hits) => {
          canvas.style.cursor = hits.length ? 'pointer' : '';
        },
      } : {}),
      plugins: {
        legend: { display: false },
        subtitle: usageChartSubtitle('usageCostTrendChart', granularity.description, [USAGE_COST_LABEL, ...(partial ? USAGE_PARTIAL_LINES : []), ...usageLowerBoundReasons(total).map((reason) => USAGE_LOWER_BOUND_COPY[reason].line(total))], false),
        tooltip: { callbacks: {
          title: (/** @type {UsageChartItem[]} */ items) => granularity.name(periods[items[0].dataIndex].start),
          label: (/** @type {UsageChartItem} */ item) => {
            const tally = periods[item.dataIndex].tally;
            return tally.turns ? ` ${usageCostText(tally.cost, tally)} · ${usageTurnCount(tally.turns)}` : ' No usage recorded';
          },
          footer: (/** @type {UsageChartItem[]} */ items) => {
            const period = periods[items[0].dataIndex];
            return [...(period.partial ? [usagePartialText(period)] : []), ...usageCostFooter(period.tally)];
          },
        } },
      },
      scales: usageAxes('x', granularity.axis, (v) => usageFormatCost(v)),
    },
  });

}

/** @param {UsageAggregate} usage @param {UsageEmptyMessage|null} message @param {UsageEmptyMessage|null} dayMessage */
function usageRenderCharts(usage, message, dayMessage) {
  /** @param {string[]} names @param {UsageEmptyMessage} msg */
  const empty = (names, msg) => { for (const name of names) renderEmpty(name, /** @type {HTMLCanvasElement} */ (document.getElementById(name)), msg); };
  usageSyncSwitch('usageCostPeriodSwitch', state.usage.costPeriod, !dayMessage);

  // renderUsageView supplies a day message whenever the summary withholds days; the cost trend's notes go with its chart.
  if (dayMessage) {
    empty(['usageCostTrendChart'], dayMessage);
    /** @type {HTMLElement} */ (document.getElementById('usageCostPeriodNotes')).replaceChildren();
  } else usageRenderTrendCharts(usage, /** @type {NonNullable<UsageAggregate['days']>} */ (usage.days));
  const table = /** @type {HTMLElement} */ (document.getElementById('usageCostByModelTable'));
  const head = ['Model', ...USAGE_COST_CLASSES.map(([, label]) => label), 'Equivalent cost', 'Share'];
  // No pointer event hides the tip once the chart empties or rebuilds, so it would show the old figures over the new.
  const tip = document.getElementById('usageCostByModelTip');
  if (tip) tip.hidden = true;
  if (message) {
    empty(['usageCostByModel'], message);
    setHtml(table, usageTable('Cost by model', head, [], [message.lead, message.rest].filter(Boolean).join(' ')));
    return;
  }
  const { byModel, total } = usage;
  const pal = BREAKDOWN_PALETTE;
  const colours = [pal[1], pal[0], pal[3], pal[2]];

  const models = usageModelShares(byModel);
  const labels = models.map(({ model }) => usageModelLabel(model));
  const classRows = models.map(({ tally }) => usageCostClassRows(tally));
  /** @type {(row: [string, string, string|null]) => string} */
  const classText = ([, cost, share]) => (share === null ? cost : `${cost}, ${share}`);
  setHtml(table, usageTable('Cost by model', head, models.map((model, i) => html`<tr><th scope="row">${labels[i]}</th>${classRows[i].map((row) => html`<td class="usage-num">${classText(row)}</td>`)}<td class="usage-num">${usageModelCostAmount(model)}</td><td class="usage-num">${model.share ?? 'No share'}</td></tr>`),
    '', { tallies: models.map(({ tally }) => tally), costLabel: true }));
  const costByModel = /** @type {HTMLCanvasElement} */ (document.getElementById('usageCostByModel'));
  upsertChart('usageCostByModel', costByModel, {
    type: 'bar',
    data: { labels, datasets: USAGE_COST_CLASSES.map(([cls, label], i) => ({
      label, data: models.map(({ tally }) => tally.costByClass[cls]), backgroundColor: colours[i].color, borderColor: colours[i].color, borderWidth: 1, maxBarThickness: 32,
    })) },
    options: {
      indexAxis: 'y', responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false, axis: 'y' },
      plugins: {
        legend: { position: 'top', align: 'end' },
        subtitle: usageChartSubtitle('usageCostByModel', USAGE_CHART_DESCRIPTIONS.usageCostByModel, [USAGE_COST_LABEL, ...usageLowerBoundReasons(total).map((reason) => USAGE_LOWER_BOUND_COPY[reason].line(total))]),
        // The tip is HTML, so its figures can sit in columns; Chart.js still works out the title, lines and footer it shows.
        tooltip: { enabled: false,
          external: (/** @type {{chart: MountedChart, tooltip: UsageChartTooltip}} */ { chart, tooltip }) => usagePaintCostByModelTip(chart, tooltip, models, classRows),
          callbacks: {
            label: (/** @type {UsageChartItem} */ item) => `${item.dataset.label}: ${classText(classRows[item.dataIndex][item.datasetIndex])}`,
            footer: (/** @type {UsageChartItem[]} */ items) => usageCostFooter(models[items[0].dataIndex].tally),
          } },
      },
      scales: (() => {
        const axes = usageAxes('y', 'Equivalent cost (USD)', (v) => usageFormatCost(v), true);
        return { ...axes, y: { ...axes.y, ticks: {
          autoSkip: false,
          /** @this {UsageCategoryScale} @param {number} value */
          callback(value) {
            const name = this.getLabelForValue(value);
            const saved = this.ctx.font;
            this.ctx.font = `${chartDefaults.font.size}px ${chartDefaults.font.family}`;
            const lines = wrapToWidth(name, this.maxWidth - this.options.grid.tickLength - 2 * this.options.ticks.padding, (text) => this.ctx.measureText(text).width);
            this.ctx.font = saved;
            return [...lines, usageModelMoneyLine(models[value])];
          },
        } } };
      })(),
    },
    plugins: [USAGE_COST_BY_MODEL_BAND],
  });
}

// A model's cost per token class in stack order as `[label, cost, share]`, each share of the model's cost by largest
// remainder; a model whose cost is 0 gives no shares.
/** @param {UsageSummaryTally} tally @returns {[string, string, string|null][]} */
function usageCostClassRows(tally) {
  const costs = USAGE_COST_CLASSES.map(([cls]) => tally.costByClass[cls]);
  const tenths = tally.cost ? usageShareTenths(costs, tally.cost) : [];
  return USAGE_COST_CLASSES.map(([, label], i) => [label, usageCostText(costs[i], tally), tally.cost ? usageShareText(costs[i] / tally.cost, tenths[i]) : null]);
}

// Cost by model's tip, inside the chart's holder: the model and its money line, a row per class Chart.js lists with the
// class's own bar colour as its dot, then the footer notes. It is hidden from assistive technology, which reads the
// same figures in View data, and kept inside the holder.
/** @param {MountedChart} chart @param {UsageChartTooltip} tooltip @param {UsageModelShare[]} models @param {[string, string, string|null][][]} classRows */
function usagePaintCostByModelTip(chart, tooltip, models, classRows) {
  const wrap = /** @type {HTMLElement} */ (chart.canvas.parentElement);
  if (!document.getElementById('usageCostByModelTip')) insertHtml(wrap, 'beforeend', html`<div class="usage-chart-tip" id="usageCostByModelTip" aria-hidden="true" hidden></div>`);
  const tip = /** @type {HTMLElement} */ (document.getElementById('usageCostByModelTip'));
  if (tooltip.opacity === 0 || !tooltip.dataPoints.length) {
    tip.hidden = true;
    return;
  }
  const model = tooltip.dataPoints[0].dataIndex;
  const rows = tooltip.dataPoints.map(({ datasetIndex }) => {
    const [label, cost, share] = classRows[model][datasetIndex];
    return html`<tr><td><span class="usage-kpi-dot"></span></td><th scope="row">${label}</th><td class="usage-num">${cost}</td><td class="usage-num">${share ?? ''}</td></tr>`;
  });
  setHtml(tip, html`<p class="usage-chart-tip-title">${tooltip.title.join(' ')}</p><p class="usage-chart-tip-money">${usageModelMoneyLine(models[model])}</p>${usageKpiTable('Cost by token class', [html`${rows}`])}${tooltip.footer.map((line) => html`<p class="usage-chart-tip-note">${line}</p>`)}`);
  tip.querySelectorAll('.usage-kpi-dot').forEach((dot, i) => { /** @type {HTMLElement} */ (dot).style.backgroundColor = tooltip.labelColors[i].backgroundColor; });
  tip.hidden = false;
  const gap = 12;
  const right = tooltip.caretX + gap + tip.offsetWidth <= wrap.clientWidth;
  const left = right ? tooltip.caretX + gap : tooltip.caretX - gap - tip.offsetWidth;
  tip.style.left = `${Math.max(0, Math.min(left, wrap.clientWidth - tip.offsetWidth))}px`;
  tip.style.top = `${Math.max(0, Math.min(tooltip.caretY - tip.offsetHeight / 2, wrap.clientHeight - tip.offsetHeight))}px`;
}

/** @returns {UsageWorkItemSource|null} */
function usageWorkItemSource() {
  if (state.githubProject !== null) return 'github';
  if (state.githubRepository !== null || !state.rows.length || state.rows.some(isGithubRow)) return null;
  return 'jira';
}

// Parent items leave the delivered cohort through isExcludedContainer, the same gate as the delivery
// metrics; their Turns still count as loaded work items.
/** @returns {UsageWorkItem[]} */
function usageLoadedWorkItems() {
  const delivered = new Set(getCompleted(state.rows.filter((r) => !isExcludedContainer(r))));
  return state.rows.map((row) => ({ key: row.key, completionDate: getCompletionDate(row), delivered: delivered.has(row),
    parentKey: row.parentKey, summary: row.summary, parentItem: isContainerRow(row),
    childSplit: workItemTypeLevel(workItemTypeSource(row), row.type) === 'child-split' }));
}

// Allocate tenths by largest remainder so the displayed shares sum to 100%.
/** @param {number[]} values @param {number} total */
function usageShareTenths(values, total) {
  const whole = 1000;
  const exact = values.map((value) => value * whole / total);
  const tenths = exact.map(Math.floor);
  const spare = whole - tenths.reduce((sum, tenth) => sum + tenth, 0);
  const byRemainder = [...exact.keys()].sort((a, b) => (exact[b] - tenths[b]) - (exact[a] - tenths[a]));
  for (const i of byRemainder.slice(0, spare)) tenths[i] += 1;
  return tenths;
}

// A positive rate that rounds to 0.00 reads as under the smallest step shown, never as zero.
/** @param {number} value */
function usageRateText(value) {
  /** @param {number} v */
  const format = (v) => v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const text = format(value);
  return value > 0 && text === format(0) ? `< ${format(0.01)}` : text;
}

// A share as a percentage to one decimal place, `tenths` the tenths of a percent shown (a
// usageShareTenths allocation, else the share rounded); a positive share shown as none reads "< 0.1%".
/** @param {number} share @param {number} [tenths] */
function usageShareText(share, tenths = Math.round(share * 1000)) {
  return share > 0 && tenths === 0 ? '< 0.1%' : `${(tenths / 10).toFixed(1)}%`;
}

const USAGE_WATERFALL_TITLE = 'Equivalent cost waterfall';
const USAGE_WATERFALL_PERIODS = ['Comparison period', 'Selected period'];

/** @param {bigint} units */
const usageWaterfallDollars = (units) => Number(units) / 1e9;

// Sort the signed steps before walking them, so the scale includes the peak between the totals.
/** @param {UsageAggregate} before @param {UsageAggregate} after */
function usageWaterfallWalk(before, after) {
  const first = before.comparisonCost;
  const last = after.comparisonCost;
  if (!first || !last || first.total === null || last.total === null) return null;
  const steps = [...new Set([...before.byRepository.keys(), ...after.byRepository.keys()])].map((key) => ({
    key,
    delta: (last.byRepository.get(key) ?? 0n) - (first.byRepository.get(key) ?? 0n),
    unpriced: !first.byRepository.has(key) && !last.byRepository.has(key),
  }));
  steps.sort((a, b) => {
    if (a.delta !== b.delta) {
      if (a.delta > 0n || b.delta > 0n) return a.delta > b.delta ? -1 : 1;
      return a.delta < b.delta ? -1 : 1;
    }
    if (a.key === b.key) return 0;
    if (a.key === null) return 1;
    if (b.key === null) return -1;
    return a.key < b.key ? -1 : 1;
  });
  let level = first.total;
  let high = level;
  const walk = steps.map((step) => {
    const incoming = level;
    level += step.delta;
    if (level > high) high = level;
    return { ...step, incoming, outgoing: level };
  });
  return level === last.total ? { start: first.total, end: last.total, high, steps: walk } : null;
}

/** @param {UsageBounds} before @param {UsageBounds} after @param {string} zone */
function usageWaterfallScope(before, after, zone) {
  const { readSeq, range, compare, runtime, repo, branch } = state.usage;
  return JSON.stringify([readSeq, zone, range.preset, compare.mode, before.start, before.end, after.start, after.end,
    ...[runtime, repo, branch].map((filter) => filter === USAGE_FILTER_ALL ? [] : [filter])]);
}

// What the reader opened and focused in the chart, by name: a repaint sorts the steps again, so a position may be another
// repository's.
function usageWaterfallSnapshot() {
  const chart = document.getElementById('usageCostWaterfall');
  const viewport = chart?.querySelector('.flow-bar-viewport');
  if (!chart || !viewport) return null;
  const active = document.activeElement;
  const opened = [...chart.querySelectorAll('details[open] > summary')].map(usageControlName);
  const summary = active?.matches('summary') ? usageControlName(active) : null;
  return { scope: chart.dataset.scope, opened, summary, focused: chart.contains(active), scrollLeft: viewport.scrollLeft };
}

/** @param {ReturnType<typeof usageWaterfallSnapshot>} snapshot */
function usageRestoreWaterfall(snapshot) {
  if (!snapshot) return;
  const chart = document.getElementById('usageCostWaterfall');
  if (!chart || chart.dataset.scope !== snapshot.scope) return;
  const viewport = /** @type {HTMLElement} */ (chart.querySelector('.flow-bar-viewport'));
  const summaries = [...chart.querySelectorAll('summary')];
  for (const summary of summaries) {
    if (snapshot.opened.includes(usageControlName(summary))) /** @type {HTMLDetailsElement} */ (summary.parentElement).open = true;
  }
  if (snapshot.focused) {
    const target = summaries.find((summary) => usageControlName(summary) === snapshot.summary) ?? viewport;
    target.focus({ preventScroll: true });
  }
  viewport.scrollLeft = snapshot.scrollLeft;
}

/** @param {UsageAggregate} before @param {UsageAggregate} after */
function usageWaterfall(before, after) {
  // The comparison renders only for a store with Turns, so its first instant is known.
  const firstDay = startOfDay(/** @type {number} */ (/** @type {UsageExtent} */ (state.usage.extent).firstMs));
  const periods = [before, after].map((usage, index) => ({
    label: USAGE_WATERFALL_PERIODS[index],
    dates: `${fmtFullDate(usage.start)} to ${fmtFullDate(usage.end)}`,
    // The comparison validates the dates and passes two calendar ranges with bounds.
    partial: /** @type {Date} */ (usage.start) < firstDay,
    unrecorded: /** @type {Date} */ (usage.end) < firstDay,
    total: usage.total,
  }));
  const heading = html`<h3 class="card-title" id="usageCostWaterfallTitle">${USAGE_WATERFALL_TITLE}</h3>`;
  /** @param {string} message */
  const empty = (message) => html`<div class="card usage-waterfall" id="usageCostWaterfall">${heading}<p class="usage-view-empty">${message}</p></div>`;
  const unavailable = periods.find((period) => period.partial && (period.unrecorded || !period.total.turns));
  if (unavailable) {
    const basis = unavailable.unrecorded ? 'is before' : 'has no matching Turns and starts before';
    return empty(`${unavailable.label} (${unavailable.dates}) ${basis} ${fmtFullDate(firstDay)}, the first day in the usage file. Pick a period within the recorded history or clear a filter.`);
  }
  const unpriced = periods.find((period) => usageAllUnpriced(period.total));
  if (unpriced) {
    return empty(`Every Turn in the ${unpriced.label.toLowerCase()} (${unpriced.dates}) is unpriced. To price these Turns, ${usageUnpricedActions([unpriced.total.unpriced.reasons])}, or pick another period.`);
  }
  if (!before.total.turns && !after.total.turns) {
    return empty('Neither period has matching Turns. Widen a period or clear a filter.');
  }
  const walk = usageWaterfallWalk(before, after);
  if (!walk || !Number.isFinite(Number(walk.high))) {
    return empty('The recorded prices cannot be reconciled for this comparison. Pick a narrower period or update Flowgauge.');
  }
  const { high, steps } = walk;
  /** @param {bigint} value */
  const percent = (value) => high === 0n ? 0 : 100 * (Number(value) / Number(high));
  /** @param {bigint} incoming @param {bigint} outgoing @param {boolean} connect */
  const mark = (incoming, outgoing, connect) => {
    const start = percent(incoming);
    const end = percent(outgoing);
    const magnitude = percent(outgoing > incoming ? outgoing - incoming : incoming - outgoing);
    return html`<span class="usage-waterfall-mark" aria-hidden="true">
      ${incoming === outgoing ? '' : html`<span class="usage-waterfall-bar" style="bottom: ${Math.min(start, end)}%; height: ${magnitude}%"></span>`}
      ${connect ? html`<span class="usage-waterfall-connector ${incoming === outgoing ? 'usage-waterfall-connector-flat' : ''}" style="bottom: ${end}%"></span>` : ''}
    </span>`;
  };
  /** @param {bigint} units @param {UsageCostSummary} tally */
  const annotatedCost = (units, tally) => {
    if (usageAllUnpriced(tally) || !usageLowerBoundReasons(tally).length) return usageCostAmount(usageWaterfallDollars(units), tally);
    const unitsPerDollar = 1_000_000_000n;
    const digits = units >= unitsPerDollar ? 2 : units >= 100_000n ? 4 : 9;
    const wholeDollars = units / unitsPerDollar;
    const remainder = units % unitsPerDollar;
    // Truncate before converting the bounded fraction so rounding cannot overstate the minimum.
    const quantum = 10n ** BigInt(9 - digits);
    const fractionDollars = usageWaterfallDollars((remainder / quantum) * quantum);
    const formatter = new Intl.NumberFormat(undefined, {
      style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: digits,
    });
    const fraction = /** @type {Intl.NumberFormatPart} */ (
      formatter.formatToParts(fractionDollars).find(({ type }) => type === 'fraction')
    ).value;
    const amount = formatter.formatToParts(wholeDollars).map(({ type, value }) =>
      type === 'fraction' ? fraction : value).join('');
    return usageCostLine(amount, true);
  };
  /** @param {number} index @param {bigint} amount */
  const endpoint = (index, amount) => {
    const { label, dates, total, partial } = periods[index];
    const coverage = partial ? `Recorded portion starts ${fmtFullDate(firstDay)}.` : total.turns ? '' : 'No matching Turns.';
    const unchecked = total.outputUnchecked;
    return html`<div class="usage-waterfall-endpoint" role="group" aria-label="${label}">
      ${mark(0n, amount, index === 0)}
      <div class="usage-waterfall-label"><strong>${label}</strong><span class="usage-view-sub">${dates}</span>
        ${annotatedCost(amount, total)}${coverage ? html`<span class="usage-view-sub">${coverage}</span>` : ''}
        ${unchecked > 0 ? html`<span class="usage-view-sub">${usageTurnCount(unchecked)} ${unchecked === 1 ? 'has' : 'have'} unchecked output. The equivalent cost may be understated.</span>` : ''}
      </div>
    </div>`;
  };
  /** @param {UsageAggregate} usage @param {string|null} key @param {number} index */
  const detail = (usage, key, index) => {
    const tally = usage.byRepository.get(key);
    const label = USAGE_WATERFALL_PERIODS[index];
    const amount = usage.comparisonCost?.byRepository.get(key) ?? 0n;
    return html`<div role="group" aria-label="${label}"><span class="usage-view-sub">${label}</span>
      ${tally ? annotatedCost(amount, tally) : html`${usageCostLine(usageFormatCost(0), false)}<span class="usage-view-sub">No matching Turns.</span>`}
    </div>`;
  };
  /** @param {typeof steps[number]} step */
  const repository = ({ key, delta, unpriced, incoming, outgoing }) => {
    const signed = unpriced ? 'Unpriced' : delta === 0n ? 'No change'
      : `${delta > 0n ? '+' : '−'}${usageFormatCost(usageWaterfallDollars(delta > 0n ? delta : -delta))}`;
    return html`<details class="usage-waterfall-step"><summary data-usage-place="${key}">
      ${mark(incoming, outgoing, true)}
      <span class="usage-waterfall-label"><span class="usage-waterfall-name">${icon('chevron-right', 'sm')}<span>${usageGroupLabel(key)}${key === USAGE_UNATTRIBUTED_LABEL ? ' (repository name)' : ''}</span></span>
        <span class="usage-waterfall-delta">${signed}</span>
      </span>
    </summary><div class="usage-waterfall-detail">${detail(before, key, 0)}${detail(after, key, 1)}</div></details>`;
  };
  const dollars = usageWaterfallDollars(high);

  return html`<div class="card usage-waterfall flow-bar-frame" id="usageCostWaterfall" data-scope="${usageWaterfallScope(before, after, usageTimeZone())}">
    ${heading}
    <p class="usage-view-sub">Repository changes use the recorded priced portions at equivalent list-price API rates.</p>
    <div class="flow-bar-viewport" role="region" aria-labelledby="usageCostWaterfallTitle" aria-describedby="usageCostWaterfallHint" tabindex="0">
      <div class="usage-waterfall-plot ${high === 0n ? 'usage-waterfall-flat-scale' : ''}">
        <div class="usage-waterfall-scale" role="group" aria-label="Equivalent cost scale">
          ${high === 0n ? '' : html`<span>${usageCostAxisTick(dollars, dollars)}</span><span>${usageCostAxisTick(dollars / 2, dollars)}</span>`}
          <span>${usageFormatCost(0)}</span>
        </div>
        ${endpoint(0, walk.start)}${steps.map(repository)}${endpoint(1, walk.end)}
      </div>
    </div>
    <p class="flow-bar-hint" id="usageCostWaterfallHint">Wide charts scroll horizontally. Focus the chart and use Left or Right Arrow, or drag the scrollbar.</p>
    ${usageReasonsDisclosure(periods.map(({ total }) => total), true, periods.map(({ label, total }) => `${label}: ${usageQualityLine(total)}`))}
  </div>`;
}

// No Turns or Compare off returns null. An invalid comparison returns its notice, otherwise the summary's
// Before figures, under the same filters as After.
/** @param {UsageSummary} summary @returns {UsageAggregate|string|null} */
function usagePrepareComparison(summary) {
  const { range, compare } = state.usage;
  const after = summary.figures;
  if (!(/** @type {UsageExtent} */ (state.usage.extent).turns)) return null;
  const period = usageComparisonPeriod(range.preset, after, compare);
  if (period.kind === 'off') return null;
  // After spans the picked range here, so its bounds are dates.
  const start = /** @type {Date} */ (after.start);
  if (period.kind === 'all') return 'All time has no period before it. Pick 7d, 14d, 30d or From a date, then compare.';
  if (period.kind === 'order') return 'The comparison period ends before it starts. Pick an end on or after the start.';
  if (period.kind === 'epoch') return 'The period before the picked range starts before 1970, which Flowgauge does not read. Pick a later From date, then compare.';
  if (period.kind === 'same') return 'The comparison period is the picked range. Pick a different period.';
  if (period.kind === 'overlap') return `The periods overlap, so they are not a before and an after. Pick a comparison period ending before ${fmtFullDate(start)}.`;
  // A comparison period with a range was asked for with the summary.
  return /** @type {UsageAggregate} */ (summary.comparison);
}

// The picked range (After) sits beside Before. Delivered items are every item the Project delivered
// in each period, whatever the filters. A Repository filter outside the Project withholds the two
// per-item figures.
/** @param {UsageAggregate} after @param {UsageAggregate|string|null} comparison */
function usageRenderComparison(after, comparison) {
  if (comparison === null) return;
  const figures = /** @type {HTMLElement} */ (document.getElementById('usageViewFigures'));
  if (typeof comparison === 'string') {
    insertHtml(figures, 'beforeend', html`<p class="usage-view-empty" id="usageComparison">${comparison}</p>`);
    return;
  }
  const { runtime, repo, branch } = state.usage;
  const before = comparison;
  const workItems = state.githubProject === null ? null : usageLoadedWorkItems();
  const periods = [before, after].map((usage) => ({ usage, delivered: workItems === null ? null : usageDeliveredCohort(workItems, usage.start, usage.end).size }));
  /** @param {string} text @param {string} [className] */
  const cell = (text, className = 'usage-num') => html`<td class="${className}">${text}</td>`;
  const noUsage = cell('No usage recorded in this period. Widen it or clear a filter.', 'usage-view-empty');
  /** @param {string|SafeHtml} label @param {SafeHtml[]} cells */
  const row = (label, cells) => html`<tr><th scope="row">${label}</th>${cells}</tr>`;
  // A figure over Turns, or the no-usage copy for a period without any.
  /** @param {(usage: UsageAggregate) => SafeHtml} figure */
  const overTurns = (figure) => periods.map(({ usage }) => (usage.total.turns ? figure(usage) : noUsage));
  const offProject = workItems !== null && repo !== USAGE_FILTER_ALL && (repo === null || !usageProjectRepositories(workItems).has(repo.toLowerCase()));
  const withheld = offProject && cell(repo === null ? 'Repository not recorded; a per-delivered-item figure is unavailable. Pick a recorded repository.'
    : `Turns in ${repo} did not produce this Project’s deliveries, so a per-item figure has no meaning. Clear the Repository filter, or pick this Project’s repository.`, 'usage-view-empty');
  // A figure per delivered item, gated on the Project, the Repository filter, a Turn and a delivery.
  /** @param {(total: UsageSummaryTally, count: number) => SafeHtml} figure */
  const perItem = (figure) => periods.map(({ usage, delivered }) => {
    if (delivered === null) return cell(USAGE_NEEDS_PROJECT, 'usage-view-empty');
    if (withheld) return withheld;
    if (!usage.total.turns) return noUsage;
    return delivered ? figure(usage.total, delivered) : cell('No work items delivered in this period. Widen it.', 'usage-view-empty');
  });
  const delivered = periods.map(({ usage, delivered: count }) => {
    if (count === null) return cell(USAGE_NEEDS_PROJECT, 'usage-view-empty');
    return cell(count ? usageRateText(count / usage.dayCount) : `None delivered in ${plural(usage.dayCount, 'day')}`);
  });
  // Model mix sub-rows: most After Turns first, then most Before Turns, then by name.
  /** @param {UsageAggregate} usage @param {string} model */
  const turnsOf = (usage, model) => usage.byModel.get(model)?.turns ?? 0;
  const models = [...new Set([...before.byModel.keys(), ...after.byModel.keys()])]
    .sort((a, b) => turnsOf(after, b) - turnsOf(after, a) || turnsOf(before, b) - turnsOf(before, a) || a.localeCompare(b));
  const tenths = periods.map(({ usage }) => (usage.total.turns ? usageShareTenths(models.map((model) => turnsOf(usage, model)), usage.total.turns) : []));
  const modelRows = models.map((model, m) => row(html`&emsp;${model.trim() ? model : 'No model recorded'}`, periods.map(({ usage }, p) => (usage.total.turns
    ? cell(usageShareText(turnsOf(usage, model) / usage.total.turns, tenths[p][m]))
    : cell('No usage recorded', 'usage-no-usage')))));
  /** @param {UsageAggregate} usage */
  const costPerTurn = ({ total }) => {
    const priced = total.turns - total.unpriced.count;
    if (!priced) return usageCostCell(total, 0);
    const basis = priced < total.turns ? `over ${plural(priced, 'priced Turn')}` : `over ${usageTurnCount(total.turns)}`;
    return usageCostCell(total, total.cost / priced, html`<span class="usage-view-sub">${basis}</span>`, true);
  };
  const filters = [
    runtime !== USAGE_FILTER_ALL && `Tool ${USAGE_RUNTIME_LABELS.get(runtime) ?? runtime}`,
    repo !== USAGE_FILTER_ALL && `Repository ${usageGroupLabel(repo)}`,
    branch !== USAGE_FILTER_ALL && `Branch ${usageGroupLabel(branch)}`,
  ].filter(Boolean);
  const note = `Every row but Delivered work items per day counts every Turn passing the filters (${filters.length ? filters.join(', ') : 'none picked, so every tool, repository and branch'}); `
    + 'delivered items are every item this Project delivered in the period, whatever the filters. '
    + 'Equivalent cost ÷ items delivered and Turns ÷ items delivered use every filtered Turn in the period and every item delivered in it.';
  // Before uses explicit dates; After spans mounted rows, so both headings have bounds.
  /** @param {string} label @param {UsageAggregate} usage */
  const head = (label, { start, end, dayCount }) => `${label} · ${fmtFullDate(start)} to ${fmtFullDate(end)} · ${plural(dayCount, 'day')}`;
  const table = usageTable('Before and after', ['Figure', head('Before', before), head('After', after)], [
    row('Delivered work items per day', delivered),
    row('Equivalent cost ÷ items delivered', perItem((total, count) => usageCostCell(total, total.cost / count))),
    row('Turns ÷ items delivered', perItem((total, count) => cell(usageRateText(total.turns / count)))),
    // overTurns calls this only for a nonempty total, whose daily average is numeric.
    row('Average cost per day', overTurns((usage) => usageCostCell(usage.total, /** @type {number} */ (usage.averageCostPerDay)))),
    row('Model mix, share of Turns', overTurns(() => html`<td></td>`)),
    ...modelRows,
    row('Subagent share of Turns', overTurns((usage) => cell(usageShareText((usage.byThread.get('subagent')?.turns ?? 0) / usage.total.turns)))),
    row('Equivalent cost per Turn', overTurns((usage) => costPerTurn(usage))),
  ], '', { note, tallies: periods.map(({ usage }) => usage.total), costLabel: true });
  insertHtml(figures, 'beforeend', html`${usageWaterfall(before, after)}<div class="usage-table-wrap" id="usageComparison">${table}</div>`);
}

// A switch repaints only its own charts and table, so an opened disclosure and the focused control stay put. A new day since
// the figures were drawn, or a range that holds no day-by-day figure, repaints the view.
/** @param {(summary: UsageSummary, days: NonNullable<UsageAggregate['days']>) => void} draw */
function usageRepaintHeld(draw) {
  const { summary, summaryKey } = state.usage;
  // A selection the held summary does not answer, after a new day or a dropped Cost trend day, is asked for again.
  const held = usageSummaryRequest(usageNow()).key === summary?.key && summaryKey === summary.key ? summary : null;
  if (!held?.figures.days || !held.figures.total.turns) {
    renderUsageView();
    return;
  }
  draw(held, held.figures.days);
}

/** @returns {void} */
function usageRepaintTrends() {
  usageRepaintHeld(({ figures }, days) => {
    usageRenderTrendCharts(figures, days);
    usageRenderPeriodTable(figures, '');
  });
}

// The daily switch redraws the daily canvas and table, with the held read the figures were drawn with.
/** @returns {void} */
function usageRepaintDaily() {
  usageRepaintHeld((summary) => usageRenderDaily(summary, null, usageHeldRead()));
}

// "The previous day" for a one-day range, else the previous n days: how the change lines name the period before the range.
/** @param {number} dayCount @returns {{name: string, is: 'is'|'are'}} */
const usagePreviousPeriod = (dayCount) => (dayCount === 1 ? { name: 'the previous day', is: 'is' } : { name: `the previous ${dayCount.toLocaleString()} days`, is: 'are' });

// A change line under a top figure.
/** @param {string|SafeHtml} text */
const usageChangeDiv = (text) => html`<div class="usage-change">${text}</div>`;

// One tile's change line: the figure's phrase and the previous figure `from` (markup), or why there is no change in words.
/** @param {UsageFigureChange} change @param {{name: string, is: 'is'|'are'}} period @param {SafeHtml} from */
function usageChangeLine(change, period, from) {
  if (change.kind === 'unpriced-now') return usageChangeDiv('No change: this range is unpriced');
  if (change.kind === 'unpriced-before') return usageChangeDiv(`No change: ${period.name} ${period.is} unpriced`);
  if (change.kind === 'none-before') return usageChangeDiv(`None in ${period.name}`);
  const amount = html`<span class="usage-change-amount">${change.phrase}</span>`;
  return usageChangeDiv(change.direction === 'same' ? html`${amount} as ${period.name}` : html`${amount} on ${period.name}, from ${from}`);
}

// The previous figure of a change line: behind the lower-bound marker when it is one, rounded as a top figure is with no
// exact-value button, and kept on one line.
/** @param {number} value @param {string} exact @param {'cost'|'count'} style @param {boolean} lowerBound */
function usageChangeFrom(value, exact, style, lowerBound) {
  return html`<span class="usage-change-from">${lowerBound ? USAGE_LOWER_BOUND_MARK : ''}${usageCompactText(value, exact, style, lowerBound)}</span>`;
}

// The three top figures' change lines and the basis line, for the picked range against the period of the same length before
// it under the same Tool, Repository and Branch, whatever Compare says. That period comes with the summary, as its comparison
// when Compare picks it and as its baseline otherwise; one the usage file reaches only partly, or not at all, shows no percent.
/** @param {UsageSummary} summary @param {UsageAggregate|string|null} comparison @returns {{cost: SafeHtml, tokens: SafeHtml, turns: SafeHtml, basis: SafeHtml}} */
function usageChangeMarkup(summary, comparison) {
  const usage = summary.figures;
  const { range } = state.usage;
  const previousPeriod = usagePreviousPeriod(usage.dayCount);
  const { name: period, is } = previousPeriod;
  // The top figures render only with Turns, so the range has its start and the store its first instant.
  const first = /** @type {number} */ (/** @type {UsageExtent} */ (state.usage.extent).firstMs);
  const basis = usageChangeBasis(range.preset, /** @type {Date} */ (usage.start), usage.dayCount, first);
  // A reason all three tiles share is said once, in the basis line: the tiles carry no change line.
  /** @param {string} note */
  const shared = (note) => ({ cost: html``, tokens: html``, turns: html``, basis: html`<p class="usage-view-sub" id="usageChangeBasis">${note}</p>` });
  if (basis.kind === 'all') {
    return shared('All time has no period before it, so the top figures show no change. Pick 7d, 14d, 30d or From a date to see one.');
  }
  const dates = `${fmtFullDate(basis.previous.from)} to ${fmtFullDate(basis.previous.to)}`;
  if (basis.kind === 'unrecorded') {
    return shared(`The usage file holds no Turn before ${fmtFullDate(basis.firstDay)}, so ${period} ${is} not on record and the top figures show no change. A change shows once the usage file holds the whole period before the picked range.`);
  }
  if (basis.kind === 'partial') {
    return shared(`The usage file holds no Turn before ${fmtFullDate(basis.firstDay)}, partway into ${period}, ${dates}, so the days of that period before it may be unrecorded rather than unused and the top figures show no change. Pick a shorter range to compare.`);
  }
  const sameDates = comparison && typeof comparison !== 'string'
    && comparison.start?.getTime() === basis.previous.from.getTime()
    && comparison.end?.getTime() === basis.previous.to.getTime();
  // A range that is not All time always asks for its baseline.
  const before = sameDates ? comparison : /** @type {NonNullable<UsageSummary['baseline']>} */ (summary.baseline);
  if (!before.total.turns) {
    return shared(`No usage recorded in ${period}, ${dates}, under the same filters, so the top figures show no change. To compare with another period, pick Custom period under Compare.`);
  }
  const { total } = usage;
  const costChange = usageFigureChange(usageAllUnpriced(total) ? null : total.cost, usageAllUnpriced(before.total) ? null : before.total.cost);
  const costFrom = usageChangeFrom(before.total.cost, usageFormatCost(before.total.cost), 'cost', usageLowerBoundReasons(before.total).length !== 0);
  const tokensFrom = usageChangeFrom(before.tokensProcessed, before.tokensProcessed.toLocaleString(), 'count', usageTokensLowerBound(before.total));
  const turnsFrom = usageChangeFrom(before.total.turns, before.total.turns.toLocaleString(), 'count', false);
  const { reasons } = before.total.unpriced;
  const unpricedThere = costChange.kind === 'unpriced-before'
    ? ` Unpriced there: ${USAGE_UNPRICED_REASONS.filter((reason) => reasons[reason]).map((reason) => USAGE_UNPRICED_COPY[reason].what(reasons[reason])).join('; ')}. To price ${before.total.unpriced.count === 1 ? 'it' : 'them'}, ${usageUnpricedActions([reasons])}.`
    : '';
  return {
    cost: usageChangeLine(costChange, previousPeriod, costFrom),
    tokens: usageChangeLine(usageFigureChange(usage.tokensProcessed, before.tokensProcessed), previousPeriod, tokensFrom),
    turns: usageChangeLine(usageFigureChange(total.turns, before.total.turns), previousPeriod, turnsFrom),
    basis: html`<p class="usage-view-sub" id="usageChangeBasis">Changes compare with ${period}, ${dates}, under the same filters. In ${period}: ${usageQualityLine(before.total)}${unpricedThere} Today counts so far, so the picked range can still rise.</p>`,
  };
}

// The four top cards with their change lines, and the basis line under them. They render only with
// Turns, so the aggregate daily average is numeric. `kpi` is what the held pull request read adds, from usageKpiRead.
/** @param {UsageSummary} summary @param {UsageAggregate|string|null} comparison @param {ReturnType<typeof usageKpiRead>} kpi */
function usageTopFigures(summary, comparison, kpi) {
  const usage = summary.figures;
  const { total } = usage;
  const change = usageChangeMarkup(summary, comparison);
  const { processed, classes } = usageTokenClasses(total);
  const cacheRead = classes[2];
  return html`
    <div class="usage-tiles">
      ${usageKpiCard(0, { label: 'Equivalent cost', chip: html`<span class="usage-chip">API-equiv.</span>`, value: usageCostAmount(total.cost, total, false, 'Equivalent cost'), context: USAGE_COST_LABEL,
        under: html`<div class="usage-average-cost">Average cost per day: ${usageCostAmount(/** @type {number} */ (usage.averageCostPerDay), total, false, 'Average cost per day')}. Over ${usage.dayCount.toLocaleString()} calendar ${usage.dayCount === 1 ? 'day' : 'days'}; a day without usage counts as zero.</div>`,
        trend: usageTrend(usage, 'equivalent cost', (tally) => usageAllUnpriced(tally) ? null : tally.cost, usageFormatCost, usageAllUnpriced(total) ? 'No daily trend: every Turn in this range is unpriced. Pricing & data says how to price them.' : undefined),
        change: change.cost, pop: usageCostPop(summary) })}
      ${usageKpiCard(1, { label: 'Turns & sessions', value: usageCompactFigure(total.turns, total.turns.toLocaleString(), 'count', 'Turns'), context: html`${plural(total.sessions, 'session')}<span id="usageTurnsPerPr">${kpi.turnsPerPr}</span>`,
        trend: usageTrend(usage, 'Turns', (tally) => tally.turns, (n) => n.toLocaleString()), change: change.turns, pop: usageTurnsPop(summary, kpi) })}
      ${usageKpiCard(2, { label: 'Recorded tokens', value: usageTokenAmount(usageCompactFigure(usage.tokensProcessed, usage.tokensProcessed.toLocaleString(), 'count', 'Recorded tokens', usageTokensLowerBound(total)), total),
        context: 'Input, cache read, cache write and output tokens',
        under: html`${processed ? html`<div class="usage-token-bar">${classes.map(({ key, count }) => html`<span data-token-class="${key}" style="flex-grow: ${count}"></span>`)}</div>` : ''}<div class="usage-cache-share" id="usageCacheReadShare">${processed ? `${cacheRead.share} cache reads` : USAGE_NO_TOKENS_SHARE}</div>`,
        trend: usageTrend(usage, 'tokens processed', (tally) => usageTokensProcessed(tally.tokens), (n) => n.toLocaleString()), change: change.tokens, pop: usageTokensPop(classes) })}
      <div class="usage-kpi" id="usageKpiCard3">${kpi.prParts}</div>
    </div>
    ${change.basis}`;
}

// The four cards of a selection with no Turns, each saying so with the next action.
/** @param {string} message */
function usageEmptyFigures(message) {
  return html`<div class="usage-tiles usage-view-empty">${['Equivalent cost', 'Turns & sessions', 'Recorded tokens', 'Cost per merged PR'].map((label) => usageTile(label, 'No usage', message))}</div>`;
}

// Paints the held summary: the picked range, and its comparison when Compare holds a valid one. An empty Turn selection shows
// its next action in the Turn tiles, charts and tables. A range past USAGE_MAX_DAYS withholds day-by-day breakdowns.
// The Branch list, top figures and comparison paint at once and the sections below after, as usagePaintSections says.
/** @returns {Promise<boolean>} */
function usagePaintSummary() {
  const { runtime, repo, branch } = state.usage;
  const summary = /** @type {UsageSummary} */ (state.usage.summary);
  const usage = summary.figures;
  const figures = /** @type {HTMLElement} */ (document.getElementById('usageViewFigures'));
  const selection = usageSelection();
  if (selection !== usagePaintedSelection) usagePlace = null;
  usagePaintedSelection = selection;
  if (usagePlace) usageNotePlace();
  const waterfall = usageWaterfallSnapshot();
  const comparison = usagePrepareComparison(summary);
  // Each section registers its own list as it paints, so until then an earlier list's Show more asks nothing.
  usageMoreLists.clear();
  usageFillBranches(summary.branches);
  const total = usage.total;
  // The narrowest active filter is named: branch, then repository, then tool.
  const filter = branch !== USAGE_FILTER_ALL ? 'branch' : repo !== USAGE_FILTER_ALL ? 'repository' : runtime !== USAGE_FILTER_ALL ? 'tool' : null;
  // Each next action as { lead, rest } for the charts, and as one sentence pair for every other consumer.
  const emptyParts = total.turns ? null : filter === null
    ? { lead: 'No usage recorded in this range.', rest: 'Widen the range or pick All time.' }
    : { lead: `No usage recorded for this ${filter} in this range.`, rest: 'Clear the filter or widen the range.' };
  const dayParts = emptyParts || (usage.days ? null
    : { lead: `This range spans ${usage.dayCount.toLocaleString()} days, more than the ${USAGE_MAX_DAYS.toLocaleString()} days the day-by-day breakdowns show.`, rest: 'Pick a shorter range.' });
  const message = emptyParts ? `${emptyParts.lead} ${emptyParts.rest}` : '';
  const dayMessage = dayParts ? `${dayParts.lead} ${dayParts.rest}` : '';
  // A picked range without Turns still shows its comparison, so a stop in usage reads against the period before.
  setHtml(figures, message ? usageEmptyFigures(message) : usageTopFigures(summary, comparison, usageKpiRead(summary, usageHeldRead())));
  setHtml(/** @type {HTMLElement} */ (document.getElementById('usageDataQuality')), message ? html`` : usageQualitySummary(total));
  /** @type {HTMLElement} */ (document.getElementById('usageDataActions')).hidden = false;
  // Allowance readings alone leave no Turn to export as CSV; the JSONL export still carries them.
  /** @type {HTMLElement} */ (document.getElementById('usageExportTurns')).hidden = !(/** @type {UsageExtent} */ (state.usage.extent).turns);
  usageRenderComparison(usage, comparison);
  usageRestoreWaterfall(waterfall);
  return usagePaintSections([
    () => usageRenderTakeaway(summary, message, usageHeldRead()),
    () => usageRenderTokenFlow(summary, message, usageHeldRead()),
    () => usageRenderAllowance(summary.allowance),
    () => usageRenderCharts(usage, emptyParts, dayParts),
    () => usageRenderTokenNotes(usage, message),
    () => usageRenderPeriodTable(usage, dayMessage),
    // A period switch updates the rows alone, leaving an open explanation in place.
    () => setHtml(/** @type {HTMLElement} */ (document.getElementById('usageCostReasons')),
      usageReasonsDisclosure(usage.days ? [usage.total] : [], true, usageLowerBoundReasons(usage.total).map((reason) => USAGE_LOWER_BOUND_COPY[reason].line(usage.total)))),
    () => usageRenderRepository(summary, message),
    () => usageRenderSessions(summary, message),
    () => usageRenderHeatmap(usage.byWeekdayHour, message),
    () => usageRenderDaily(summary, emptyParts, usageHeldRead()),
  ]);
}

// Paints each section in its own task, in order, so the figures above them show and input is answered between sections;
// `#usageView` is busy until the last has painted. Resolves true then, or false once a newer paint or a clear dropped
// the sections still waiting. A place held for the reader is noted again before each section and handed back after the last;
// a paint dropped before then leaves it to the one that replaced it.
/** @param {(() => void)[]} sections @returns {Promise<boolean>} */
function usagePaintSections(sections) {
  const seq = ++usagePaintSeq;
  const view = /** @type {HTMLElement} */ (document.getElementById('usageView'));
  const seePlace = () => { if (usagePlace) usagePlace.seenY = window.scrollY; };
  view.setAttribute('aria-busy', 'true');
  seePlace();
  return new Promise((resolve) => {
    /** @param {number} index */
    const paint = (index) => setTimeout(() => {
      if (seq !== usagePaintSeq) return resolve(false);
      if (usagePlace) usageNotePlace();
      sections[index]();
      seePlace();
      if (index + 1 < sections.length) return paint(index + 1);
      view.removeAttribute('aria-busy');
      usageRestorePlace();
      resolve(true);
    }, 0);
    paint(0);
  });
}
