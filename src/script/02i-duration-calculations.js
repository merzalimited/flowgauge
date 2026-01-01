// Pure duration calculations and their normalized-row consumers.
/**
 * @typedef {Pick<NormalizedIssue, 'created'|'resolved'|'updated'|'statusCategoryChanged'|'timeInStatus'|'flow'>} DurationIssue
 * @typedef {{statusCategoriesById: Readonly<Record<string, unknown>>}} DurationWorkflowConfig
 * @typedef {{days: number|null, recorded: boolean, includesLive: boolean}} CommitmentAge
 * @typedef {{workflowConfig?: DurationWorkflowConfig}} DurationResolverOptions
 * @typedef {(row: DurationIssue, options?: DurationResolverOptions) => number|null} DurationResolver
 * @typedef {(row: DurationIssue, now?: Date) => CommitmentAge} CommitmentAgeResolver
 * @typedef {'unreadable'|'negative'|'contradictory'|'contradictoryTotal'} TimeInStatusDefect
 */

// The ONE place the flow-metric precedence lives: a real transition timeline
// (row.flow, computed from transitions) beats the [CHART] Time-in-Status algebra.
// flowFn(row.flow) reads the value the engine already derived from the timeline;
// tisFn(row) is the [CHART] degrade. Every flow-derived getter routes through here so
// the ordering — and the "row.flow present ⇒ trust the timeline" contract — is stated
// ONCE and a new metric can't accidentally check [CHART] first. This owns the ORDERING,
// not the per-metric shape: getCommitmentAge's flowFn returns a {days,recorded,includesLive}
// record and extends the open interval to live-now, while getCycleTime/getActiveTime
// return a plain day count. The fallback fires only when row.flow is absent (snapshot/
// [CHART] imports), so a transition/live row always reads the timeline. Note a present-
// but-null flow value (e.g. cycleDays null for WIP) still wins — flow presence, not
// truthiness of its field, decides precedence.
/** @template T @param {DurationIssue} row @param {(flow: TransitionFlow) => T} flowFn @param {(row: DurationIssue) => T} tisFn @returns {T} */
function fromFlowElseTis(row, flowFn, tisFn) {
  return row.flow ? flowFn(row.flow) : tisFn(row);
}

// Sum recorded [CHART] Time-in-Status milliseconds by the shared category lookup, keeping
// snapshot Cycle Time and Work Item Age aligned. Returns 0 for a row with no TiS data;
// callers that must distinguish "no data"
// from "0 ms in this category" gate on row.timeInStatus emptiness themselves first.
/** @param {DurationIssue} row @param {string} category @param {DurationWorkflowConfig} workflowConfig @returns {number} */
function sumTimeInStatusByCategoryWithConfig(row, category, workflowConfig) {
  if (!row.timeInStatus) return 0;
  let ms = 0;
  Object.entries(row.timeInStatus).forEach(([id, t]) => {
    if (workflowConfig.statusCategoriesById[id] === category) ms += t;
  });
  return ms;
}

// The longest time Flowgauge accepts for one stored [CHART] status time: a house limit for the
// teams the product is built for, never a claim that a longer time is impossible. The wording
// (timeInStatusDefectWhy) and the unreadable-time-in-status notice state the same figure.
const TIME_IN_STATUS_CEILING_YEARS = 10;
const TIME_IN_STATUS_CEILING_MS = TIME_IN_STATUS_CEILING_YEARS * 365.25 * MS_PER_DAY; // 315,576,000,000 ms
// Only a stored value is judged: a row with a transition timeline (row.flow) holds times built
// from its own dates, which are real however long.
/** @param {DurationIssue} row @param {number} ms @returns {boolean} */
function isStoredTimeInStatusTooLong(row, ms) {
  return fromFlowElseTis(row, () => false, () => ms > TIME_IN_STATUS_CEILING_MS);
}

// How far a stored [CHART] status time may run past the item's own dates and still be read: a
// house allowance for minute-rounded export dates, a clock change between them and an end date
// exported with no time of day, never a claim about Jira. The wording (timeInStatusDefectWhy)
// states the same figure.
const TIME_IN_STATUS_DATE_ALLOWANCE_DAYS = 1;
const TIME_IN_STATUS_DATE_ALLOWANCE_MS = TIME_IN_STATUS_DATE_ALLOWANCE_DAYS * MS_PER_DAY; // 86,400,000 ms
// How far the [CHART] subtraction may come out below zero and still be read as zero. Jira writes
// Created and Resolved to the minute and stores status times to the millisecond, so an item that sat
// in To Do for its whole life can show a To Do time up to a minute longer than its dates allow:
// export rounding, not a contradiction. A house allowance sized to that rounding, never a claim
// about Jira. The wording (inconsistentRecordNote) states the same figure.
const TIME_IN_STATUS_ROUNDING_ALLOWANCE_MINUTES = 1;
const TIME_IN_STATUS_ROUNDING_ALLOWANCE_MS = TIME_IN_STATUS_ROUNDING_ALLOWANCE_MINUTES * 60 * 1000; // 60,000 ms
// The one [CHART] subtraction behind Cycle Time and Work Item Age: the elapsed time less the stored
// To Do time, in ms. Up to the rounding allowance below zero is zero; further below, the record is
// inconsistent and has no figure (null), never a zero and never the elapsed time.
/** @param {number} elapsedMs @param {number} toDoMs @returns {number|null} */
function elapsedLessToDoMs(elapsedMs, toDoMs) {
  const ms = elapsedMs - toDoMs;
  if (ms < -TIME_IN_STATUS_ROUNDING_ALLOWANCE_MS) return null;
  return Math.max(0, ms);
}
// The field records completed visits only, so Created to the latest date the row carries is an
// upper bound on any stored time: a consistency check, never proof that an accepted time is
// right. A row without both Created and Updated is not assessed; dates are compared as written
// and never against today; a row with a transition timeline is never assessed.
/** @param {DurationIssue} row @param {number} ms @returns {boolean} */
function isStoredTimeInStatusLongerThanItem(row, ms) {
  return fromFlowElseTis(row, () => false, r => {
    if (!r.created || !r.updated) return false;
    const last = Math.max(...[r.updated, r.resolved, r.statusCategoryChanged].filter(Boolean).map(Number));
    return ms > (last - Number(r.created)) + TIME_IN_STATUS_DATE_ALLOWANCE_MS;
  });
}
// A stored value judged on its own: why it is not a real duration, or null. One name per value,
// in this order.
/** @param {DurationIssue} row @param {number} ms @returns {TimeInStatusDefect|null} */
function timeInStatusOwnValueDefect(row, ms) {
  if (!Number.isFinite(ms) || isStoredTimeInStatusTooLong(row, ms)) return 'unreadable';
  if (ms < 0) return 'negative';
  return isStoredTimeInStatusLongerThanItem(row, ms) ? 'contradictory' : null;
}
// True when the row holds at least one stored time, every one passes on its own, and together
// they are more than the allowance longer than the item has existed. The total covers every
// status, whatever its category, because a total cannot say which time is wrong.
/** @param {DurationIssue} row @returns {boolean} */
function isStoredTimeInStatusTotalLongerThanItem(row) {
  const values = Object.values(row.timeInStatus || {});
  return values.length > 0 && !values.some(ms => timeInStatusOwnValueDefect(row, ms))
    && isStoredTimeInStatusLongerThanItem(row, values.reduce((sum, ms) => sum + ms, 0));
}
// Why a stored value, in its row, is not used: its own defect, or 'contradictoryTotal' when it
// passes on its own and the row's times together do not. The one test the backlog inference,
// the item detail status list and the bell detector call; a caller that walks a row's values
// passes the row's verdict so it is computed once.
/** @param {DurationIssue} row @param {number} ms @param {boolean} [totalLongerThanItem] @returns {TimeInStatusDefect|null} */
function timeInStatusValueDefect(row, ms, totalLongerThanItem = isStoredTimeInStatusTotalLongerThanItem(row)) {
  return timeInStatusOwnValueDefect(row, ms) || (totalLongerThanItem ? 'contradictoryTotal' : null);
}

/** @type {TimeInStatusDefect[]} */
const TIME_IN_STATUS_DEFECTS = ['unreadable', 'negative', 'contradictory', 'contradictoryTotal'];
// Why a row's recorded time in `category` is not a real duration, or null when it is one.
// 'unreadable': the category total is not finite, or any single value in the category is longer
// than the ceiling (isStoredTimeInStatusTooLong). The total is checked first: one Infinity plus
// one -Infinity gives NaN, and two negative values near -1e308 overflow.
// 'negative': any single value in the category is below zero, even when the others hide it in
// the total.
// 'contradictory': any single value in the category is more than the allowance longer than the
// item has existed by its own dates (isStoredTimeInStatusLongerThanItem).
// 'contradictoryTotal': every stored time of the row passes on its own and together they are more
// than the allowance longer than the item has existed (isStoredTimeInStatusTotalLongerThanItem).
// Per category: a defect in a wait status removes no figure that never reads it, except that
// 'contradictoryTotal' answers for every category alike, one holding none of the row's times
// included, because the total cannot say which time is wrong. Kinds never mix in one row: a row
// caught by the total holds no value with a defect of its own.
/** @param {DurationIssue} row @param {string} category @param {DurationWorkflowConfig} workflowConfig @returns {TimeInStatusDefect|null} */
function timeInStatusDefectWithConfig(row, category, workflowConfig) {
  if (!Number.isFinite(sumTimeInStatusByCategoryWithConfig(row, category, workflowConfig))) return 'unreadable';
  if (isStoredTimeInStatusTotalLongerThanItem(row)) return 'contradictoryTotal';
  const defects = Object.entries(row.timeInStatus || {})
    .filter(([id]) => workflowConfig.statusCategoriesById[id] === category)
    .map(([, ms]) => timeInStatusOwnValueDefect(row, ms));
  return TIME_IN_STATUS_DEFECTS.find(defect => defects.includes(defect)) || null;
}

// Is any status categorised To Do? Without one the [CHART] To-Do subtraction removes
// nothing, so Cycle Time would equal Lead Time and commitment age would equal calendar
// age. getCycleTimeSeries and getCommitmentAge both ask here, so the aging chart's bands
// and its dots degrade together.
/** @param {DurationWorkflowConfig} workflowConfig @returns {boolean} */
function hasTodoCategorisedStatusWithConfig(workflowConfig) {
  return Object.values(workflowConfig.statusCategoriesById).includes('todo');
}

// Cycle Time is the continuous commitment-to-delivery clock. Snapshot CSV approximates it
// by subtracting all recorded To Do time from Created-to-end; because totals have no
// timestamps, later To Do parking is subtracted too and can understate the clock.
// Missing-field and To Do-category requirements apply to this snapshot branch; transition
// history takes precedence and measures the clock directly. A defective snapshot To Do
// duration gives no Cycle Time: null, never Lead Time,
// counted per reason by getCycleTimeSeries.
/** @param {DurationIssue} row @param {DurationWorkflowConfig} workflowConfig @returns {number|null} */
function getCycleTimeWithConfig(row, workflowConfig) {
  // Precedence (fromFlowElseTis): a real transition timeline beats the [CHART] algebra.
  // flow.cycleDays is null for WIP / never-committed items — same contract as the degrade.
  return fromFlowElseTis(row, flow => flow.cycleDays, r => {
    if (!r.timeInStatus || Object.keys(r.timeInStatus).length === 0) return null;
    const end = getCompletionDate(r);
    if (!r.created || !end) return null;
    // A To Do time in status that is not a real duration (unreadable, negative or conflicting
    // with the item's dates), or times that together outrun the item's dates, gives no Cycle
    // Time: null, never Lead Time. getCycleTimeSeries counts each reason.
    if (timeInStatusDefectWithConfig(r, 'todo', workflowConfig)) return null;
    // Up to the rounding allowance below zero is zero; further below, the To Do time contradicts the
    // item's own dates and there is no Cycle Time: null, never a floored zero and never Lead Time.
    // getCycleTimeSeries counts it as skewExcludedCount and the card discloses it.
    const cycleMs = elapsedLessToDoMs(+end - (+r.created), sumTimeInStatusByCategoryWithConfig(r, 'todo', workflowConfig));
    return cycleMs == null ? null : cycleMs / MS_PER_DAY;
  });
}

// Compute Active Time for a row — sum of time spent in active-category statuses.
// This is the "hands-on" time; distinct from Cycle Time, which includes any
// mid-workflow waits or blocked periods. Powers Flow Efficiency = Active / Cycle.
// Returns null when TiS data is missing, or when an active time in status is not a real
// duration (timeInStatusDefect): no sum of it is an Active Time.
/** @param {DurationIssue} row @param {DurationWorkflowConfig} workflowConfig @returns {number|null} */
function getActiveTimeWithConfig(row, workflowConfig) {
  // Precedence (fromFlowElseTis): transition-derived active time over the [CHART] sum.
  return fromFlowElseTis(row, flow => flow.activeDays, r => {
    if (!r.timeInStatus || Object.keys(r.timeInStatus).length === 0) return null;
    if (timeInStatusDefectWithConfig(r, 'active', workflowConfig)) return null;
    return sumTimeInStatusByCategoryWithConfig(r, 'active', workflowConfig) / MS_PER_DAY;
  });
}

// Commitment age for an in-flight (WIP) item — the WIP analogue of Cycle Time:
// elapsed time from COMMITMENT (when work started) to now, on a continuous clock that
// counts ALL post-commitment time in status (active, wait, and any parking) exactly like Cycle
// Time. This is the canonical Vacanti Aging-WIP measure, and — crucially — it is
// dimensionally apples-to-apples with the Cycle Time percentile bands the aging chart
// draws against. (An active-only time in status would make WIP look systematically younger
// than it is: an Active-Time quantity compared against a Cycle-Time distribution.)
/** @param {DurationIssue} row @param {Date} now @param {DurationWorkflowConfig} workflowConfig @returns {CommitmentAge} */
function getCommitmentAgeWithConfig(row, now, workflowConfig) {
  const nowMs = +now;
  return fromFlowElseTis(row, flow => {
    // Transition timeline: the engine computes commitment→asOf as flow.ageDays (null
    // when never-committed — still in To-Do — or resolved). Extend it to the LIVE now
    // for a still-open item: the engine caps the open interval at flow.asOf
    // (normalize-time now) and refresh() doesn't re-normalize, so without this the
    // age would freeze on a page left open while the calendar fallback ticks. The
    // commitment clock runs for EVERY committed WIP item regardless of current status
    // (no active-only gate) — once work starts, age accrues until done.
    if (flow.ageDays == null) return { days: null, recorded: false, includesLive: false };
    const liveExtra = flow.asOf != null ? Math.max(0, nowMs - flow.asOf) / MS_PER_DAY : 0;
    return { days: flow.ageDays + liveExtra, recorded: true, includesLive: flow.asOf != null };
  }, r => {
    // [CHART] path: no commitment timestamp exists, so derive the age exactly as
    // getCycleTime derives Cycle for completed items, with end = now:
    // (now − Created) − To-Do time in status. (now − Created) already includes the live tick in
    // the current status; To-Do time in status is the pre-commitment queue we subtract. A WIP row
    // is currently in an active/wait status (isWIP), so it has committed. Needs TiS data
    // and a status categorised To Do, and every To-Do time in status a real duration
    // (timeInStatusDefect), else callers fall back to calendar age. The To-Do
    // subtraction routes through the SAME sumTimeInStatusByCategoryWithConfig as getCycleTime so
    // completed Cycle and WIP age can't drift.
    if (!r.timeInStatus || Object.keys(r.timeInStatus).length === 0 || !r.created) {
      return { days: null, recorded: false, includesLive: false };
    }
    // No To Do status: the subtraction below would remove nothing and return the calendar age.
    if (!hasTodoCategorisedStatusWithConfig(workflowConfig)) return { days: null, recorded: false, includesLive: false };
    if (timeInStatusDefectWithConfig(r, 'todo', workflowConfig)) return { days: null, recorded: false, includesLive: false };
    // The same subtraction as getCycleTime, so a delivered item's Cycle Time and an item in progress's
    // age cannot drift: zero within the rounding allowance, no age beyond it. Callers then show
    // calendar age (chart, Coach, talking points) or a dash (item detail).
    const ageMs = elapsedLessToDoMs(nowMs - (+r.created), sumTimeInStatusByCategoryWithConfig(r, 'todo', workflowConfig));
    if (ageMs == null) return { days: null, recorded: false, includesLive: false };
    return { days: ageMs / MS_PER_DAY, recorded: true, includesLive: true };
  });
}

// Work Item Age (Vacanti/AA) = cumulative days since COMMITMENT. Single source =
// getCommitmentAge (never re-derived here); null when not computable (uncommitted, or a snapshot with
// no TiS data, no status categorised To Do, or a To-Do time in status that is not a real duration).
/** @param {DurationIssue} row @param {Date} now @param {CommitmentAgeResolver} resolveAge @returns {number|null} */
function workItemAgeDaysWithResolver(row, now, resolveAge) {
  return resolveAge(row, now).days;
}

/**
 * @param {readonly NormalizedIssue[]} completed
 * @param {DurationWorkflowConfig} workflowConfig
 * @param {{hasAnyTis: boolean, hasTodoCategorised: boolean, inputFormat: 'snapshot'|'transitions'}} facts
 * @param {DurationResolver} resolveCycle
 * @returns {{noTodoCategorised: boolean, items: {row: NormalizedIssue, value: number|null}[], computable: {row: NormalizedIssue, value: number}[]}}
 */
function cycleTimeItems(completed, workflowConfig, facts, resolveCycle) {
  const { hasAnyTis, hasTodoCategorised, inputFormat } = facts;
  const noTodoCategorised = inputFormat !== 'transitions' && hasAnyTis && !hasTodoCategorised;
  const items = noTodoCategorised
    ? []
    : completed.map(r => ({ row: r, value: resolveCycle(r, { workflowConfig }) }));
  const computable = items.filter(/** @returns {x is {row: NormalizedIssue, value: number}} */ x => x.value != null);
  return { noTodoCategorised, items, computable };
}

/** @param {readonly NormalizedIssue[]} completed @param {DurationResolver} resolveActive @param {DurationResolverOptions} [options] @returns {Map<NormalizedIssue, number|null>} */
function activeTimeByRow(completed, resolveActive, options) {
  /** @type {Map<NormalizedIssue, number|null>} */
  const activeByRow = new Map();
  completed.forEach(r => activeByRow.set(r, resolveActive(r, options)));
  return activeByRow;
}

/**
 * @param {readonly NormalizedIssue[]} wip
 * @param {Date} now
 * @param {CommitmentAgeResolver} resolveAge
 * @returns {{key: string, age: number, estimated: boolean, includesLive: boolean, status: string, row: NormalizedIssue}[]}
 */
function agingWipItemsWithResolver(wip, now, resolveAge) {
  return wip.map(r => {
    const a = resolveAge(r, now);
    if (a.days != null) {
      return {
        key: r.key,
        age: a.days,
        estimated: false,
        includesLive: a.includesLive,
        status: r.status,
        row: r,
      };
    }
    return {
      key: r.key,
      age: (+now - Number(r.created)) / MS_PER_DAY,
      estimated: true,
      includesLive: false,
      status: r.status,
      row: r,
    };
  }).sort((a, b) => b.age - a.age);
}
