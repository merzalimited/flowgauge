// Parent clocks and forecasts describe linked loaded children, never completeness in the source.
/**
 * @typedef {'done'|'inProgress'|'notStarted'|'cancelled'|'unknown'} ParentChildState
 * @typedef {{state: ParentChildState, start: number|null, finish: number|null,
 *   historyUsable: boolean, latest: number|null}} ParentChildEvidence
 * @typedef {{key: string, summary: string, counts: Record<ParentChildState, number>|null,
 *   parentState: string, time: string, comparison: string, changes: string, forecast: string[],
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

const PARENT_ITEMS_TIP = "Loaded children are direct linked delivery-level items; this dataset cannot establish whether all source children are included. Parent clocks include calendar days and waits. Forecasts use each parent's own children's past pace, assuming unchanged scope and conditions. They predict loaded-child completion, not parent closure or a portfolio commitment.";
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

/**
 * @param {readonly NormalizedIssue[]} children
 * @param {readonly ParentChildEvidence[]} evidence
 * @param {boolean} eligibleParent
 * @param {boolean} ambiguous
 * @param {number} nowMs
 * @returns {string[]}
 */
function parentFinishForecast(children, evidence, eligibleParent, ambiguous, nowMs) {
  const parentKey = /** @type {string} */ (children[0].parentKey);
  /** @param {string} reason @returns {string[]} */
  const unavailable = reason => {
    state.parentForecastMemo.delete(parentKey);
    return [reason];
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
  const remaining = evidence.filter(child => child.state === 'inProgress' || child.state === 'notStarted').length;
  if (remaining === 0) return unavailable('No loaded children remaining. Check parent status and whether children are missing from the source export.');
  if (remaining === 1) return unavailable('One loaded child remaining: inspect its item-level age rather than a remaining-work forecast.');
  const cutoffMs = datasetCoverageEnd(nowMs)?.getTime();
  if (cutoffMs == null) return unavailable('Finish forecast unavailable: dataset coverage is unknown. Load more child delivery history with valid dates.');
  const buckets = throughputBucketsForRows(completed, 'day', { extendToCoverage: true, cutoffMs });
  if (lastBucketIsPartial(buckets, 'day', cutoffMs)) buckets.pop();
  /** @type {MCPoolCounts} */
  const counts = buckets.map(bucket => bucket.count);
  if (buckets.dropped) counts.dropped = buckets.dropped;
  const retainedDays = new Set(buckets.map(bucket => bucket.date.getTime()));
  const retainedRows = completed.filter(row => retainedDays.has(startOfDay(/** @type {Date} */ (getCompletionDate(row))).getTime()));
  const sample = mcSampleSizeStateFor(counts, retainedRows, getMCSampleSizeBounds());
  const facts = `${remaining} loaded children remaining; ${retainedRows.length} retained completed children; ${counts.length} complete days of own-child delivery history.`;
  const omitted = counts.dropped ? [`${counts.dropped} older days omitted; only the most recent complete days are sampled.`] : [];
  if (sample.state === 'none' || sample.state === 'disable') {
    return [...unavailable('Finish forecast unavailable: insufficient child delivery history. Include more completed child deliveries and complete days of history, then reload.'), facts, ...omitted];
  }
  const key = mcMemoKey(counts.length + ':' + counts.join(','), {
    kind: 'when', scope: { lo: remaining, hi: remaining }, splitRate: { lo: 1, hi: 1 },
  });
  let memo = state.parentForecastMemo.get(parentKey);
  if (!memo || memo.key !== key) {
    const result = calculateMonteCarloWhen(remaining, counts, MC_SIM_COUNT, MC_HORIZON_DAYS, { lo: 1, hi: 1 }, Math.random);
    memo = { key, result: result ? { p50: result.p50, p70: result.p70, p85: result.p85, p95: result.p95 } : null };
    state.parentForecastMemo.set(parentKey, memo);
  }
  const lines = [facts, ...omitted];
  if (sample.state === 'warn') lines.push('Thin history: these confidence dates rest on a small sample of child deliveries or complete days.');
  const result = memo.result;
  if (result === null) {
    lines.push(`Finish forecast unavailable: the ${MC_HORIZON_DAYS}-day horizon cannot support a forecast. Review the remaining scope and load more child delivery history.`);
    return lines;
  }
  for (const chance of /** @type {const} */ ([50, 70, 85, 95])) {
    const days = result[`p${chance}`];
    if (days === null) {
      lines.push(`${chance}% chance exceeds the ${MC_HORIZON_DAYS}-day forecast horizon. Review the remaining scope and child delivery history.`);
    } else {
      const date = startOfDay(nowMs);
      date.setDate(date.getDate() + days - 1);
      lines.push(`${chance}% chance: on or before ${fmtFullDate(date)}`);
    }
  }
  return lines;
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
    /** @type {ParentItemRecord} */
    const record = { key, summary: parent?.summary ?? '', counts,
      parentState: cancelled ? 'Cancelled parent' : delivered ? 'Done' : open ? 'Open'
        : parent === null ? 'Parent status unavailable. Include the parent in the export and reload.'
          : 'Parent status unavailable. Review its current status, workflow mapping and completion settings.',
      time: '', comparison: '', changes,
      forecast: parentFinishForecast(children, evidence, open, ambiguous, nowMs),
      duration: null, compareAge: false };
    records.push(record);
    if (ambiguous) {
      record.counts = null;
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

function renderParentItems() {
  const body = document.getElementById('parentItemsBody');
  if (!body) return;
  const fragment = document.createDocumentFragment();
  const scope = document.createElement('p');
  scope.className = 'card-subtitle';
  scope.textContent = 'Uses every loaded item, whatever the filters and date window.';
  const records = parentItemsModel(state.rows, Date.now());
  if (!records.length) {
    const empty = document.createElement('p');
    empty.className = 'card-empty';
    empty.textContent = state.githubRepository
      ? 'Parent links are unavailable in this repository read.'
      : state.rows.some(row => row.parentKey)
      ? PARENT_NO_ELIGIBLE_LINKS_MESSAGE
      : PARENT_NO_LINKS_MESSAGE;
    fragment.append(empty, scope);
  } else {
    fragment.append(scope);
    const region = document.createElement('div');
    region.className = 'usage-table-wrap';
    region.setAttribute('role', 'region');
    region.setAttribute('aria-label', 'Parent items table');
    region.tabIndex = 0;
    const table = document.createElement('table');
    table.className = 'usage-table parent-items-table';
    const caption = table.createCaption();
    caption.textContent = 'Parent progress, clocks and finish forecasts from loaded children';
    const header = table.createTHead().insertRow();
    for (const label of ['Parent', 'Loaded child progress', 'Parent state', 'Time', 'Comparison / recorded changes', 'Finish forecast']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      header.append(cell);
    }
    const tbody = table.createTBody();
    for (const record of records) {
      const row = tbody.insertRow();
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = record.summary ? `${record.key} ${record.summary}` : record.key;
      row.append(name);
      const counts = record.counts;
      const progress = row.insertCell();
      progress.className = 'usage-num';
      progress.textContent = counts
        ? `${counts.done} done; ${counts.inProgress} in progress; ${counts.notStarted} not started${counts.cancelled ? `; ${counts.cancelled} cancelled` : ''}${counts.unknown ? `; ${counts.unknown} unknown (not delivered)` : ''}`
        : 'Progress unavailable: duplicate item identities.';
      row.insertCell().textContent = record.parentState;
      row.insertCell().textContent = record.time;
      const context = row.insertCell();
      for (const text of [record.comparison, record.changes].filter(Boolean)) {
        const line = document.createElement('div');
        line.textContent = text;
        context.append(line);
      }
      const forecast = row.insertCell();
      for (const text of record.forecast) {
        const line = document.createElement('div');
        line.textContent = text;
        forecast.append(line);
      }
    }
    region.append(table);
    fragment.append(region);
  }
  body.replaceChildren(fragment);
}
