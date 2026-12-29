// Parent clocks and forecasts describe linked loaded children, never completeness in the source.
/**
 * @typedef {'done'|'inProgress'|'notStarted'|'cancelled'|'unknown'} ParentChildState
 * @typedef {{state: ParentChildState, start: number|null, finish: number|null,
 *   historyUsable: boolean, latest: number|null}} ParentChildEvidence
 * @typedef {50|70|85|95} EpicConfidence
 * @typedef {'all'|'open'|'active'|'done'} EpicFilter
 * @typedef {{key: string, summary: string, state: ParentChildState, age: number|null}} EpicChild
 * @typedef {Pick<MCWhenResult, 'p50'|'p70'|'p85'|'p95'|'runawayFraction'> & {
 *   bins: {day: number, last: number, count: number}[]}} EpicSimulation
 * @typedef {{key: string, result: EpicSimulation|null}} EpicForecastMemo
 * @typedef {{reason: string, lane: string, facts: string[], pool: MCPoolCounts|null, result: EpicSimulation|null}} EpicForecast
 * @typedef {{key: string, summary: string, counts: Record<ParentChildState, number>|null,
 *   parentState: string, open: boolean, active: boolean, delivered: boolean, remaining: number, children: EpicChild[],
 *   time: string, comparison: string, changes: string, forecast: EpicForecast,
 *   duration: number|null, compareAge: boolean}} ParentItemRecord
 */

/** @param {NormalizedIssue} row @param {number} nowMs @returns {ParentChildEvidence} */
function parentChildEvidence(row, nowMs) {
  const category = effectiveStatusCategory(row);
  const transitions = row.transitions ?? [];
  const observed = transitions.filter(move => Number.isFinite(move.at) && move.at <= nowMs);
  const latest = observed.length ? Math.max(...observed.map(move => move.at)) : null;
  const untouchedTodo = Array.isArray(row.transitions) && transitions.length === 0
    && category === 'todo' && row.flow?.committed === false;
  const historyUsable = !row.invalidTransitionRows
    && ((transitions.length > 0 && observed.length === transitions.length) || untouchedTodo);
  const commitment = row.flow?.commitmentTs;
  // A flow interval can start at Created. Only an actual move can support this clock.
  const start = commitment != null && Number.isFinite(commitment) && commitment <= nowMs
    && observed.some(move => move.at === commitment) ? commitment : null;
  /** @type {ParentChildState} */
  const childState = isCancelled(row) ? 'cancelled'
    : category === 'done' && isCompleted(row) ? 'done'
    : category === 'active' || category === 'wait' || (category === 'todo' && start !== null) ? 'inProgress'
    : category === 'todo' ? 'notStarted' : 'unknown';
  const completion = childState === 'done' ? getCompletionDate(row)?.getTime() : null;
  const finish = completion != null && Number.isFinite(completion) && start !== null
    && completion >= start && completion <= nowMs ? completion : null;
  return { state: childState, start, finish, historyUsable, latest };
}

/** @param {number} days @returns {string} */
function parentDaysText(days) {
  return `${Number(days.toFixed(1))} calendar days`;
}

const EPICS_TIP = "Loaded children are direct linked delivery-level items; this dataset cannot establish whether all source children are included. Parent clocks include calendar days and waits. Forecasts use each parent's own children's past pace, assuming unchanged scope and conditions. They predict loaded-child completion, not parent closure or a portfolio commitment.";
const PARENT_NO_LINKS_MESSAGE = 'No parent links in this dataset. Include Parent key or Epic Link, or link issues as sub-issues and reload.';
const PARENT_NO_ELIGIBLE_LINKS_MESSAGE = 'No eligible parent links after excluding parent items, child splits, self-links and links to loaded non-parent items. Include direct delivery-level children and their parent items, then reload.';

/**
 * Read loaded identities before grouping so duplicates make their groups unavailable.
 * @template {{key: string, parentKey?: string|null}} T
 * @param {readonly T[]} items
 * @param {(item: T) => boolean} isParent
 * @param {(item: T) => boolean} isChildSplit
 * @returns {{key: string, parents: T[], children: T[], ambiguous: boolean}[]}
 */
function parentChildGroups(items, isParent, isChildSplit) {
  /** @type {Map<string, T[]>} */
  const identities = new Map();
  for (const item of items) {
    const matches = identities.get(item.key) ?? [];
    matches.push(item);
    identities.set(item.key, matches);
  }
  /** @type {Map<string, T[]>} */
  const groups = new Map();
  for (const item of items) {
    if (!item.parentKey || item.parentKey === item.key || isParent(item) || isChildSplit(item)) continue;
    const parents = identities.get(item.parentKey) ?? [];
    if (parents.length === 1 && !isParent(parents[0])) continue;
    const children = groups.get(item.parentKey) ?? [];
    children.push(item);
    groups.set(item.parentKey, children);
  }
  return [...groups.keys()].sort().map(key => {
    const parents = identities.get(key) ?? [];
    const children = /** @type {T[]} */ (groups.get(key));
    return { key, parents, children, ambiguous: parents.length > 1 || children.some(item => (identities.get(item.key)?.length ?? 0) > 1) };
  });
}

const EPIC_CONFIDENCES = /** @type {const} */ ([50, 70, 85, 95]);
const EPIC_FILTERS = /** @type {const} */ ([['all', 'All'], ['open', 'Open'], ['active', 'In progress'], ['done', 'Done']]);
const EPIC_SCOPE_MAX_INCREASE = 12;
const EPIC_MIN_SCOPE = 2;

/** @param {number} scope @param {MCPoolCounts} pool @returns {EpicSimulation|null} */
function simulateEpicFinish(scope, pool) {
  const result = calculateMonteCarloWhen(scope, pool, MC_SIM_COUNT, MC_HORIZON_DAYS, { lo: 1, hi: 1 }, Math.random);
  if (!result) return null;
  const { p50, p70, p85, p95, runawayFraction, samples } = result;
  const days = samples.map(Math.ceil);
  const firstDay = Math.min(...days);
  const lastDay = Math.max(...days);
  const { bins: counts, binSize, numVisibleBins } = computeAdaptiveHistogram(days, 16);
  const bins = counts.flatMap((count, index) => {
    const day = Math.max(firstDay, index * binSize);
    const last = index === numVisibleBins ? lastDay : Math.min(lastDay, (index + 1) * binSize - 1);
    return day <= last ? [{ day, last, count }] : [];
  });
  return { p50, p70, p85, p95, runawayFraction, bins };
}

/** @param {number} nowMs @param {number} days */
function epicFinishDate(nowMs, days) {
  const date = startOfDay(nowMs);
  date.setDate(date.getDate() + days - 1);
  return date;
}

/** @param {EpicSimulation|null} result @param {EpicConfidence} confidence */
function epicFinishDays(result, confidence) {
  return result?.[`p${confidence}`] ?? null;
}

/**
 * @param {readonly NormalizedIssue[]} children
 * @param {readonly ParentChildEvidence[]} evidence
 * @param {boolean} eligibleParent
 * @param {number} remaining
 * @param {boolean} ambiguous
 * @param {number} nowMs
 * @returns {EpicForecast}
 */
function parentFinishForecast(children, evidence, eligibleParent, remaining, ambiguous, nowMs) {
  const parentKey = /** @type {string} */ (children[0].parentKey);
  /** @param {string} reason @param {string} [lane] @param {string[]} [facts] @returns {EpicForecast} */
  const unavailable = (reason, lane = 'Forecast unavailable', facts = []) => {
    state.parentForecastMemo.delete(parentKey);
    return { reason, lane, facts, pool: null, result: null };
  };
  if (ambiguous) return unavailable('Finish forecast unavailable: duplicate item identities make scope ambiguous. Load unique item identities and reload.');
  if (!eligibleParent) return unavailable('No remaining-work forecast: an open parent cannot be established. Review whether it is missing, Done or cancelled, and check its status mapping, completion settings and source completeness; load the parent if missing.');
  if (evidence.some(child => child.state === 'cancelled' || child.state === 'unknown')) {
    return unavailable('Finish forecast unavailable: a loaded child is cancelled or has an unknown or contradictory delivery state. Review child statuses and completion settings.');
  }
  if (children.some((row, i) => row.invalidTransitionRows
    || ((row.transitions?.length ?? 0) > 0 && !evidence[i].historyUsable))) {
    return unavailable('Finish forecast unavailable: invalid or future status-history timestamps. Review child dates and load valid status history.');
  }
  const completed = children.filter((row, i) => evidence[i].state === 'done');
  if (completed.some(row => {
    const finish = getCompletionDate(row)?.getTime();
    const created = row.created?.getTime();
    return finish == null || !Number.isFinite(finish) || finish > nowMs
      || (created != null && Number.isFinite(created) && finish < created);
  })) {
    return unavailable('Finish forecast unavailable: an invalid or future child delivery date, or delivery before Created. Review child dates and reload valid completion evidence.');
  }
  if (remaining === 0) return unavailable('No loaded children remaining. Check parent status and whether children are missing from the source export.', 'No loaded children remaining');
  if (remaining === 1) return unavailable('One loaded child remaining: inspect its item-level age rather than a remaining-work forecast.', 'Last loaded child');
  const cutoffMs = datasetCoverageEnd(nowMs)?.getTime();
  if (cutoffMs == null) return unavailable('Finish forecast unavailable: dataset coverage is unknown. Load more child delivery history with valid dates.');
  const buckets = throughputBucketsForRows(completed, 'day', { extendToCoverage: true, cutoffMs });
  if (lastBucketIsPartial(buckets, 'day', cutoffMs)) buckets.pop();
  /** @type {MCPoolCounts} */
  const counts = buckets.map(bucket => bucket.count);
  if (buckets.dropped) counts.dropped = buckets.dropped;
  const retainedDays = new Set(buckets.map(bucket => bucket.date.getTime()));
  const retainedRows = completed.filter(row => retainedDays.has(startOfDay(/** @type {Date} */ (getCompletionDate(row))).getTime()));
  const bounds = getMCSampleSizeBounds();
  const sample = mcSampleSizeStateFor(counts, retainedRows, bounds);
  const facts = [`${remaining} loaded children remaining · ${retainedRows.length} retained completed children · ${counts.length} complete days of own-child delivery history.`];
  if (counts.dropped) facts.push(`${counts.dropped} older days omitted. The forecast samples the most recent complete days.`);
  if (sample.state === 'none' || sample.state === 'disable') {
    const lane = retainedRows.length < bounds.rowsDisable
      ? `Waiting for ${bounds.rowsDisable} deliveries`
      : `Waiting for ${bounds.disable} complete days`;
    return unavailable('Finish forecast unavailable: insufficient child delivery history. Include more completed child deliveries and complete days of history, then reload.', lane, facts);
  }
  if (sample.state === 'warn') facts.push('Thin history: these confidence dates rest on a small sample of child deliveries or complete days.');
  const key = mcMemoKey(counts.length + ':' + counts.join(','), {
    kind: 'when', scope: { lo: remaining, hi: remaining }, splitRate: { lo: 1, hi: 1 },
  });
  let memo = state.parentForecastMemo.get(parentKey);
  if (!memo || memo.key !== key) {
    memo = { key, result: simulateEpicFinish(remaining, counts) };
    state.parentForecastMemo.set(parentKey, memo);
  }
  return { reason: memo.result ? ''
    : `Finish forecast unavailable: the ${MC_HORIZON_DAYS}-day horizon cannot support a forecast. Review the remaining scope and load more child delivery history.`,
  lane: 'Beyond forecast horizon', facts, pool: counts, result: memo.result };
}

/** @param {readonly NormalizedIssue[]} rows @param {number} nowMs @returns {ParentItemRecord[]} */
function parentItemsModel(rows, nowMs) {
  const groups = parentChildGroups(rows, isContainerRow, row => workItemTypeLevel(workItemTypeSource(row), row.type) === 'child-split');
  /** @type {ParentItemRecord[]} */
  const records = [];
  const parentKeys = new Set(groups.map(group => group.key));
  for (const key of state.parentForecastMemo.keys()) {
    if (!parentKeys.has(key)) state.parentForecastMemo.delete(key);
  }
  for (const { key, children, parents, ambiguous } of groups) {
    const parent = parents.length === 1 ? parents[0] : null;
    const evidence = children.map(row => parentChildEvidence(row, nowMs));
    const counts = { done: 0, inProgress: 0, notStarted: 0, cancelled: 0, unknown: 0 };
    for (const child of evidence) counts[child.state]++;
    const observed = evidence.filter(child => child.latest !== null);
    const covered = evidence.filter(child => child.historyUsable).length;
    const latest = observed.length ? Math.max(...observed.map(child => /** @type {number} */ (child.latest))) : null;
    const changes = latest === null
      ? covered === children.length
        ? `Latest observed child status change: none recorded; usable history for ${covered} of ${children.length} loaded children. No loaded child has a recorded status change.`
        : `Latest observed child status change: unknown; no usable history (${covered} of ${children.length} loaded children). Include status history and reload.`
      : `Latest observed child status change: ${new Date(latest).toISOString().slice(0, 10)}; usable history for ${covered} of ${children.length} loaded children. Recorded movement does not establish when work happened.`;
    const category = parent ? effectiveStatusCategory(parent) : null;
    const cancelled = parent !== null && isCancelled(parent);
    const delivered = parent !== null && !cancelled && category === 'done' && Boolean(isCompleted(parent));
    const open = parent !== null && !cancelled
      && (category === 'active' || category === 'wait' || category === 'todo');
    const remaining = counts.inProgress + counts.notStarted;
    const childRecords = children.map((row, index) => {
      const child = evidence[index];
      const age = child.state === 'inProgress' && child.historyUsable && child.start !== null
        ? (nowMs - child.start) / MS_PER_DAY : null;
      return { key: row.key, summary: row.summary, state: child.state, age };
    });
    /** @type {ParentItemRecord} */
    const record = { key, summary: parent?.summary ?? '', counts, open, active: open && (category !== 'todo' || counts.inProgress > 0),
      delivered, remaining, children: ambiguous ? [] : childRecords,
      parentState: cancelled ? 'Cancelled parent' : delivered ? 'Done' : open ? 'Open'
        : parent === null ? 'Parent status unavailable. Include the parent in the export and reload.'
          : 'Parent status unavailable. Review its current status, workflow mapping and completion settings.',
      time: '', comparison: '', changes,
      forecast: parentFinishForecast(children, evidence, open, remaining, ambiguous, nowMs),
      duration: null, compareAge: false };
    records.push(record);
    if (ambiguous) {
      record.counts = null;
      record.open = false;
      record.active = false;
      record.delivered = false;
      record.remaining = 0;
      record.parentState = 'Parent status and progress unavailable: duplicate item keys. Load unique item identities and reload.';
      record.time = 'Timing unavailable: duplicate item identities make child history ambiguous.';
      continue;
    }
    if (cancelled || counts.cancelled || counts.unknown) {
      record.time = cancelled || counts.cancelled
        ? 'Timing unavailable: cancelled work is counted, never timed. Check parent and child outcomes.'
        : 'Timing unavailable: a loaded child has an unknown or contradictory delivery state. Check status history and completion settings.';
      continue;
    }
    if (!open && !delivered) {
      record.time = parent === null
        ? 'Timing unavailable: parent status is unknown. Include the parent in the export and reload.'
        : 'Timing unavailable: the loaded parent does not satisfy the delivery rule. Review its current status, workflow mapping and completion settings.';
      continue;
    }
    const allDone = counts.done === children.length;
    if (delivered && !allDone) {
      record.parentState = 'Parent says Done with unfinished loaded children. Check parent and child statuses.';
      record.time = 'Timing unavailable: parent and loaded child outcomes contradict each other.';
      continue;
    }
    if (open && allDone) {
      record.parentState = 'Parent still open; all loaded children finished. Check parent status and whether children are missing.';
    }
    if (evidence.some(child => !child.historyUsable
      || (child.state !== 'notStarted' && child.start === null)
      || (child.state === 'done' && child.finish === null))) {
      record.time = 'Timing unavailable: incomplete status history or invalid start/delivery timestamps. Include valid status history for every loaded child and reload.';
      continue;
    }
    const starts = evidence.flatMap(child => child.start === null ? [] : [child.start]);
    if (!starts.length) {
      record.time = 'Not started: no loaded child has a recorded start.';
      continue;
    }
    const firstStart = Math.min(...starts);
    if (delivered) {
      const finishes = evidence.map(child => /** @type {number} */ (child.finish));
      record.duration = (Math.max(...finishes) - firstStart) / MS_PER_DAY;
      record.time = `Parent lead time: ${parentDaysText(record.duration)}. First recorded child delivery is used on repeated deliveries.`;
    } else {
      const days = (nowMs - firstStart) / MS_PER_DAY;
      record.time = `${allDone ? 'Days since first loaded child started' : 'Parent age'}: ${parentDaysText(days)}.`;
      record.compareAge = !allDone;
    }
  }
  const finished = records.flatMap(record => record.duration === null ? [] : [record.duration]);
  for (const record of records) {
    if (!record.compareAge) continue;
    record.comparison = finished.length
      ? `Observed range: ${Number(Math.min(...finished).toFixed(1))}–${parentDaysText(Math.max(...finished))}; ${finished.length} finished loaded ${finished.length === 1 ? 'parent' : 'parents'}. Descriptive comparison only.`
      : 'Comparison unavailable: no finished loaded parents with usable history.';
  }
  return records;
}

const EPIC_CHILD_LABELS = {
  done: 'Done', inProgress: 'In progress', notStarted: 'Not started', cancelled: 'Cancelled', unknown: 'Unknown (not delivered)',
};

/** @param {Record<ParentChildState, number>} counts */
function epicUnknownText(counts) {
  return `${counts.unknown} ${EPIC_CHILD_LABELS.unknown.toLowerCase()}`;
}

/** @param {ParentItemRecord} epic @param {boolean} [details] */
function epicProgress(epic, details = false) {
  const { counts, children } = epic;
  if (!counts) return html`<p>Progress unavailable: duplicate item identities.</p>`;
  const labels = Object.entries(EPIC_CHILD_LABELS).map(([status, label]) => ({
    status, label, count: counts[/** @type {ParentChildState} */ (status)],
  }));
  const total = children.length;
  const percent = Math.round(100 * counts.done / total);
  const description = labels.filter(({ status, count }) => count || status === 'done' || status === 'inProgress' || status === 'notStarted')
    .map(({ label, count }) => `${count} ${label.toLowerCase()}`).join(', ');
  return html`<div class="epic-progress">
    <div class="epic-progress-figures"><span><strong>${counts.done}</strong> / ${total} done</span><strong>${percent}%</strong></div>
    <div class="epic-progress-track" role="progressbar" aria-label="Loaded child progress" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${counts.done}" aria-valuetext="${description}">
      ${labels.filter(({ count }) => count > 0).map(({ status, count }) =>
        html`<span class="epic-work-tone" data-child-state="${status}" style="flex-grow:${count}"></span>`)}
    </div>
    ${details ? html`<p class="epic-progress-key">${description}</p>` : ''}
  </div>`;
}

/** @param {readonly (readonly [EpicFilter, string, number])[]} options @param {EpicFilter} selected */
function epicFilterButtons(options, selected) {
  return options.map(([id, label, count]) => html`<button type="button" class="filter-pill"
    data-epic-filter="${id}" aria-pressed="${id === selected}">${label} <span>${count}</span></button>`);
}

/** @param {ParentItemRecord} epic @param {EpicFilter} filter */
function epicMatchesFilter(epic, filter) {
  return filter === 'all' || (filter === 'done' ? epic.delivered : epic[filter]);
}

/** @param {ParentItemRecord} epic @param {number} nowMs @param {number} horizon */
function epicTimeline(epic, nowMs, horizon) {
  const confidence = state.epicConfidence;
  const result = epic.forecast.result;
  const days = epicFinishDays(result, confidence);
  const first = result?.p50 ?? null;
  const end = result?.p95 ?? result?.p85 ?? result?.p70 ?? first;
  const date = days === null ? null : fmtFullDate(epicFinishDate(nowMs, days));
  /** @param {number} day */
  const x = day => 100 * (day - 1) / (horizon - 1);
  const lane = epic.delivered
    ? html`<span class="epic-lane-note">${icon('check')} ${epic.duration === null ? 'Lead time unavailable' : `Lead time · ${parentDaysText(epic.duration)}`}</span>`
    : first !== null && end !== null ? html`<div class="epic-timeline" role="img" data-censored="${result?.p95 === null}"
        aria-label="${result?.p95 === null ? 'Forecast range within horizon' : '50% to 95% finish range'}, ${fmtFullDate(epicFinishDate(nowMs, first))} to ${fmtFullDate(epicFinishDate(nowMs, end))}${date ? `, ${confidence}% by ${date}` : ''}">
        <span class="epic-timeline-band" style="left:${x(first)}%;width:${x(end) - x(first)}%"></span>
        ${days !== null ? html`<span class="forecast-marker" data-epic-confidence="${confidence}" style="left:${x(days)}%"></span>` : ''}
      </div>`
    : html`<span class="epic-lane-note">${icon('clock')} ${epic.forecast.lane}</span>`;
  return html`<td>${lane}</td><td><span class="filter-pill epic-finish-date" data-epic-confidence="${date ? confidence : ''}">${date
    ?? (epic.delivered ? 'Done' : result || epic.forecast.pool ? 'Beyond horizon' : 'Unavailable')}</span></td>`;
}

function renderParentItems() {
  const body = document.getElementById('parentItemsBody');
  if (!body) return;
  const nowMs = Date.now();
  const records = parentItemsModel(state.rows, nowMs);
  const scope = html`<p class="card-subtitle">Uses every loaded item, whatever the filters and date window.</p>`;
  if (!records.length) {
    setHtml(body, html`<p class="card-empty">${state.githubRepository ? 'Parent links are unavailable in this repository read.'
      : state.rows.some(row => row.parentKey) ? PARENT_NO_ELIGIBLE_LINKS_MESSAGE : PARENT_NO_LINKS_MESSAGE}</p>${scope}`);
    syncEpicInspector(records, nowMs);
    return;
  }

  const region = body.querySelector('.usage-table-wrap');
  const scrollLeft = region?.scrollLeft ?? 0;
  const scrollTop = region?.scrollTop ?? 0;
  const active = document.activeElement;
  const activeInList = body.contains(active);
  const confidence = state.epicConfidence;
  const horizon = 1 + 7 * Math.ceil(Math.max(48, ...records.map(({ forecast }) =>
    forecast.result?.p95 ?? forecast.result?.p85 ?? forecast.result?.p70 ?? forecast.result?.p50 ?? 1)) / 7);
  // An unknown child leaves the known count short, so it must not rank an epic as nearly finished.
  const rankedRemaining = (/** @type {ParentItemRecord} */ epic) => epic.counts?.unknown ? Infinity : epic.remaining;
  records.sort((a, b) => Number(a.delivered) - Number(b.delivered)
    || ((epicFinishDays(a.forecast.result, confidence) ?? Infinity) - (epicFinishDays(b.forecast.result, confidence) ?? Infinity))
    || (a.delivered && b.delivered ? (a.duration ?? Infinity) - (b.duration ?? Infinity) : rankedRemaining(a) - rankedRemaining(b)));
  const counts = EPIC_FILTERS.map(([filter, label]) =>
    /** @type {const} */ ([filter, label, records.filter(epic => epicMatchesFilter(epic, filter)).length]));
  const ticks = [0, 1, 2, 3].map(index => {
    const offset = index * Math.round((horizon - 1) / 4);
    return html`<span style="left:${100 * offset / (horizon - 1)}%">${index
      ? epicFinishDate(nowMs, 1 + offset).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : 'Today'}</span>`;
  });
  setHtml(body, html`${scope}
    <div class="epic-toolbar">
      <div class="epic-filters" role="group" aria-label="Filter epics">${epicFilterButtons(counts, state.epicFilter)}</div>
      <div class="epic-confidence-control"><span>Finish confidence</span>
        <div class="period-toggle" role="group" aria-label="Forecast confidence">
          ${EPIC_CONFIDENCES.map(level => html`<button type="button" class="${level === confidence ? 'active' : ''}"
            data-epic-level="${level}" aria-pressed="${level === confidence}">${level}%</button>`)}
        </div>
      </div>
    </div>
    <div class="usage-table-wrap" role="region" aria-label="Epics table" tabindex="0">
      <table class="usage-table parent-items-table">
        <caption class="visually-hidden">Epic progress and finish forecasts from loaded children</caption>
        <thead><tr><th scope="col">Epic</th><th scope="col">Loaded child progress</th>
          <th scope="col">Forecast timeline<div class="epic-timeline-axis">${ticks}</div></th>
          <th scope="col">Finish at ${confidence}%</th></tr></thead>
        <tbody>${records.map((epic, index) => html`
          <tr class="${epicMatchesFilter(epic, state.epicFilter) ? '' : 'epic-filtered'}">
            <th scope="row">
              <button class="epic-opener" type="button" data-inspect-epic="${index}">
                <span class="visually-hidden">Inspect</span>
                <span class="epic-symbol epic-work-tone" data-child-state="${epic.delivered ? 'done' : epic.active ? 'inProgress' : 'notStarted'}">${icon('layers')}</span>
                <span class="epic-identity"><strong>${epic.summary || epic.key}</strong>
                  <span>${epic.key}${epic.counts && !epic.delivered ? html` · ${epic.counts.unknown
                    ? `Remaining unavailable: ${epicUnknownText(epic.counts)}` : `${epic.remaining} left`}` : ''}</span>
                </span>
              </button>
            </th>
            <td>${epicProgress(epic)}</td>${epicTimeline(epic, nowMs, horizon)}
          </tr>`)}</tbody>
      </table>
    </div>
    ${counts.some(([filter, , count]) => filter === state.epicFilter && count === 0)
      ? html`<p class="card-empty epic-filter-empty">No epics match this filter.</p>` : ''}
    <p class="epic-progress-key"><span class="epic-work-key epic-work-tone" data-child-state="done"></span>Done
      <span class="epic-work-key epic-work-tone" data-child-state="inProgress"></span>In progress
      <span class="epic-work-key epic-work-tone" data-child-state="notStarted"></span>Not started</p>`);

  const newRegion = /** @type {HTMLElement} */ (body.querySelector('.usage-table-wrap'));
  newRegion.scrollTo(scrollLeft, scrollTop);
  if (active === region) newRegion.focus({ preventScroll: true });
  for (const [selector, update] of /** @type {const} */ ([
    ['[data-epic-filter]', (/** @type {HTMLButtonElement} */ button) => { state.epicFilter = /** @type {EpicFilter} */ (button.dataset.epicFilter); }],
    ['[data-epic-level]', (/** @type {HTMLButtonElement} */ button) => { state.epicConfidence = /** @type {EpicConfidence} */ (Number(button.dataset.epicLevel)); }],
  ])) {
    const previous = active?.getAttribute(selector.slice(1, -1));
    body.querySelectorAll(selector).forEach(node => {
      const button = /** @type {HTMLButtonElement} */ (node);
      button.addEventListener('click', () => { update(button); renderParentItems(); });
      if (previous && button.getAttribute(selector.slice(1, -1)) === previous && activeInList) {
        button.focus({ preventScroll: true });
      }
    });
  }
  const openers = /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll('[data-inspect-epic]'));
  openers.forEach((button, index) => {
    const epic = records[index];
    button.dataset.epicKey = epic.key;
    button.addEventListener('click', () => openEpicInspector(epic, nowMs));
    button.closest('tr')?.addEventListener('click', event => {
      if (event.target instanceof Node && !button.contains(event.target)) {
        button.focus({ preventScroll: true });
        button.click();
      }
    });
  });
  if (active instanceof HTMLElement && active.dataset.epicKey) {
    [...openers].find(button => button.dataset.epicKey === active.dataset.epicKey)?.focus({ preventScroll: true });
  }
  syncEpicInspector(records, nowMs, openers);
}
