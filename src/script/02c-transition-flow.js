// ── TRANSITION-TIMELINE FLOW ENGINE ─────────────────────────────
// Computes flow metrics from a real status-transition timeline (Jira changelog
// / "Jira Cloud for Sheets" Status-Transition export) instead of the
// [CHART] Time in Status field (per-status totals). The installed-app export field is optional; project type does not determine availability; transition timelines work without it.
//
// Grounded in the Flow Metrics wiki (Kanban Method: OKG / KSD / SBK / Flow
// Efficiency / Aging WIP / Three Types of Delays). See
// `docs/SPEC-jira-data-capture.md`, `docs/ARCHITECTURE.md`, and
// `docs/METRICS.md#metric-definitions`. Do not "simplify" these rules
// without re-reading that section — each one is a deliberate, cited choice:
//   • Cycle Time = commitment point → done, clock runs CONTINUOUSLY. Commitment
//     is the first moment the item leaves the uncommitted To-Do/backlog pool
//     (first non-'todo' status). Only PRE-commitment backlog time is excluded.
//   • Time PARKED BACK in To-Do *after* commitment (deliberate deprioritisation)
//     STILL COUNTS toward Cycle — it's a delay inside lead time, not subtracted.
//     Excluding it is the named "makes you look good" / under-reporting move,
//     offered only as a future explicit opt-in policy (NOT the default here).
//   • Committed WAIT (Blocked, In Review, queues) COUNTS toward Cycle; only the
//     active/wait split is surfaced (Flow Efficiency = active ÷ cycle). Never
//     subtracted.
//   • BONUS INSIGHT: de-commitment is still SURFACED — parkedAfterCommit days +
//     a count of returns-to-To-Do — so a deliberate reprioritisation is visible
//     and separable, without being hidden or enabling clock-gaming.
//
// Contrast with getCycleTime(): the legacy [CHART] path computes
// (end-created)-todoTime, which subtracts ALL To-Do time in status incl. post-commitment
// parking — i.e. the EXCLUDE behaviour. When a transition timeline is available,
// prefer THIS engine. Precedence: transition timeline > [CHART] > degrade.
//
// Pure: no `state` access — the caller passes catOf(statusName) so the engine is
// unit-testable in isolation. See scripts/lib/transition-flow.test.mjs.

/**
 * @typedef {Date|string|number|null|undefined} FlowTimestamp
 * @typedef {string|null} FlowStatus
 * @typedef {'todo'|'active'|'wait'|'done'|'abandoned'} FlowCategory
 * @typedef {{at: FlowTimestamp, from?: string|null, to?: string|null}} FlowTransition
 * @typedef {(status: FlowStatus) => FlowCategory|null|undefined} FlowCategoryOf
 * @typedef {{status: FlowStatus, start: number, end: number}} FlowInterval
 * @typedef {{created?: FlowTimestamp, end?: FlowTimestamp, now?: FlowTimestamp, currentStatus?: string|null, catOf?: FlowCategoryOf}} FlowOptions
 * @typedef {Object} TransitionFlow
 * @property {boolean} resolved
 * @property {boolean} committed
 * @property {boolean} enteredActive
 * @property {number|null} completedMs
 * @property {number|null} commitmentTs
 * @property {number|null} asOf
 * @property {number|null} cycleMs
 * @property {number|null} cycleDays
 * @property {number|null} ageMs
 * @property {number|null} ageDays
 * @property {number|null} flowEfficiency
 * @property {number} activeMs
 * @property {number} activeDays
 * @property {number} queueBeforeCommitMs
 * @property {number} queueBeforeCommitDays
 * @property {number} parkedAfterCommitMs
 * @property {number} parkedAfterCommitDays
 * @property {number} decommitCount
 * @property {FlowInterval[]} intervals
 * @property {Record<string, number>} timeInStatus
 * @property {Record<FlowCategory, number>} byCategory
 */
const MS_PER_DAY = 86400000;

/** @param {FlowTimestamp} t @returns {number|null} */
function _toMs(t) {
  if (t == null) return null;
  if (typeof t === 'number') return t;
  // JavaScript accepts Date inputs; the library constructor overload omits them.
  const ms = +new Date(/** @type {string} */ (t));
  return isNaN(ms) ? null : ms;
}

// Reconstruct the ordered status intervals an item occupied, from its
// transition timeline. The item sits in transitions[0].from since `created`;
// each transition closes the current interval and opens the next; the final
// (open) interval runs to `endOrNow`. With no transitions the item has sat in
// `currentStatus` since creation. Math.max guards against clock skew / out-of-
// order timestamps producing negative spans.
/**
 * @param {readonly FlowTransition[]|null|undefined} transitions
 * @param {FlowTimestamp} created
 * @param {FlowTimestamp} endOrNow
 * @param {string|null} [currentStatus]
 * @returns {FlowInterval[]}
 */
function statusIntervalsFromTransitions(transitions, created, endOrNow, currentStatus) {
  const c = _toMs(created);
  const cap = _toMs(endOrNow);
  if (c == null || cap == null) return [];
  // Treat a blank/whitespace status as null — an untracked span, identical to an
  // absent status. The from/to of a kept transition CAN be '': the export contract in
  // `docs/SPEC-jira-data-capture.md` §3 never produces that (the earliest row has
  // from='To Do'), but the live
  // changelog API (which feeds this same engine) can hand us a first transition
  // with no fromString. A raw '' would slip past the downstream `iv.status == null`
  // guards in computeFlowFromTransitions ('' == null is false), get categorised
  // 'active', and wrongly inflate Active + start the commitment clock at creation.
  // Normalising at the SOURCE means every emitted interval already carries null for
  // a blank, so all three consuming loops stay correct with no per-loop edit — and
  // it covers a blank `to` (mid/closing interval), not just the seeded `from`.
  /** @param {string|null|undefined} s @returns {FlowStatus} */
  const normStatus = s => (s == null || String(s).trim() === '') ? null : s;
  // The filter below removes every null timestamp before sorting or interval arithmetic.
  const sorted = /** @type {(FlowTransition & {at: number})[]} */ ((transitions || [])
    .map(t => ({ at: _toMs(t.at), from: t.from, to: t.to }))
    .filter(t => t.at != null))
    .sort((a, b) => a.at - b.at);
  if (sorted.length === 0) {
    return [{ status: normStatus(currentStatus), start: c, end: Math.max(cap, c) }];
  }
  const intervals = [];
  let cursorStart = c;
  let cursorStatus = normStatus(sorted[0].from);
  for (const tr of sorted) {
    // Clamp to `cap` (= resolution for completed items) so a transition recorded
    // AT or AFTER resolution (clock skew / post-resolution status edit) can't
    // stretch an interval past `end` and push Active — and Flow Efficiency — over 100%.
    const segEnd = Math.min(cap, Math.max(tr.at, cursorStart));
    intervals.push({ status: cursorStatus, start: cursorStart, end: segEnd });
    cursorStart = segEnd;
    cursorStatus = normStatus(tr.to);
  }
  intervals.push({ status: cursorStatus, start: cursorStart, end: Math.max(cap, cursorStart) });
  return intervals;
}

// The transition-timeline flow engine. catOf(statusName) must return one of
// 'todo' | 'active' | 'wait' | 'done' | 'abandoned'.
/**
 * @param {readonly FlowTransition[]|null|undefined} transitions
 * @param {FlowOptions|null} [opts]
 * @returns {TransitionFlow}
 */
function computeFlowFromTransitions(transitions, opts) {
  const o = opts || {};
  const DAY = MS_PER_DAY;
  // The function guard proves the callback exists inside the selected closure.
  /** @type {(status: FlowStatus) => FlowCategory} */
  const cat = typeof o.catOf === 'function' ? (s => (/** @type {FlowCategoryOf} */ (o.catOf))(s) || 'active') : (() => 'active');
  const c = _toMs(o.created);
  const endMs = _toMs(o.end);
  const nowMs = _toMs(o.now) != null ? _toMs(o.now) : c;
  const resolved = endMs != null;
  const cap = resolved ? endMs : nowMs;

  const intervals = statusIntervalsFromTransitions(transitions, c, cap, o.currentStatus ?? null);

  /** @type {Record<string, number>} */
  const timeInStatus = {};   // { statusName: ms } — reusable by active-time/aging code
  const byCategory = { todo: 0, active: 0, wait: 0, done: 0, abandoned: 0 };
  // Did the item ever OCCUPY an active/wait category (cross the commitment point)?
  // This — not `committed` (first leave of To-Do, which counts a To-Do→Done jump) —
  // is what separates an abandoned item (worked, then cancelled) from a discarded
  // one (killed straight out of the backlog). Set on ENTRY, so a zero-time-in-status instant
  // transition through In Progress still counts as having crossed. See crossedCommitment().
  let enteredActive = false;
  for (const iv of intervals) {
    if (iv.status == null) continue;   // untracked span (unknown status) — can't categorise; exclude consistently from timeInStatus AND byCategory/active-time
    const dur = Math.max(0, iv.end - iv.start);
    timeInStatus[iv.status] = (timeInStatus[iv.status] || 0) + dur;
    const k = cat(iv.status);
    byCategory[k] = (byCategory[k] || 0) + dur;
    if (k === 'active' || k === 'wait') enteredActive = true;
  }

  // Commitment = start of the first non-'todo' interval (first leave of the
  // uncommitted pool). null if the item never left To-Do (not yet committed).
  let commitmentTs = null;
  for (const iv of intervals) {
    if (iv.status == null) continue;   // unknown status doesn't count as committed work
    if (cat(iv.status) !== 'todo') { commitmentTs = iv.start; break; }
  }
  const committed = commitmentTs != null;

  // Cycle = commitment → done, continuous (counts post-commit parking + all
  // committed wait). null for WIP or never-committed. Age is the WIP analogue.
  // `committed` proves commitmentTs is non-null. An unresolved committed interval
  // also proves nowMs is non-null: interval construction rejects a null cap.
  const cycleMs = committed && resolved ? Math.max(0, endMs - /** @type {number} */ (commitmentTs)) : null;
  const ageMs = committed && !resolved ? Math.max(0, /** @type {number} */ (nowMs) - /** @type {number} */ (commitmentTs)) : null;

  // Active = active-category time only. Flow Efficiency = active / cycle.
  const activeMs = byCategory.active;
  const flowEfficiency = cycleMs && cycleMs > 0 ? activeMs / cycleMs : null;

  // Split To-Do time in status into pre-commitment queue (excluded from cycle) vs
  // post-commitment parking (the de-commitment signal — counted in cycle but
  // surfaced separately). decommitCount = number of returns to To-Do after
  // the clock started, counting only parks of MEASURABLE duration: a
  // zero-duration bounce (two transitions sharing a timestamp, e.g. a bulk edit
  // or migration that flips In Progress→To Do→In Progress at one instant) is not
  // a real deprioritisation and must not inflate the count. This mirrors
  // ActionableAgile, which excludes a same-instant block/unblock from its blocked
  // measure. (parkedAfterCommitMs += 0 would be a no-op anyway, so gating the
  // whole branch on dur > 0 leaves the parked-time sum unchanged.)
  let queueBeforeCommitMs = 0;
  let parkedAfterCommitMs = 0;
  let decommitCount = 0;
  for (const iv of intervals) {
    if (cat(iv.status) !== 'todo') continue;
    const dur = Math.max(0, iv.end - iv.start);
    if (!committed || iv.start < /** @type {number} */ (commitmentTs)) {
      queueBeforeCommitMs += dur;
    } else if (dur > 0) {
      parkedAfterCommitMs += dur;
      decommitCount++;
    }
  }

  return {
    resolved,
    // The completion instant this flow was capped at (= the `end` passed in, which for a
    // done timeline row is firstDoneEntryMs — see normalizeRows). getCompletionDate reads
    // this so the completion DATE and the Cycle-Time end stay one value. null for WIP.
    completedMs: resolved ? endMs : null,
    committed,
    enteredActive,
    commitmentTs,
    // The wall-clock the open intervals were capped at (Date.now() at normalize
    // time). getCommitmentAge re-derives a WIP item's still-accruing age against the
    // LIVE now using this, so the aging chart doesn't freeze for a page left open (it
    // isn't re-normalized on refresh). null when resolved (no open interval to extend).
    asOf: resolved ? null : nowMs,
    intervals,
    timeInStatus,
    byCategory,
    cycleMs, cycleDays: cycleMs == null ? null : cycleMs / DAY,
    ageMs, ageDays: ageMs == null ? null : ageMs / DAY,
    activeMs, activeDays: activeMs / DAY,
    flowEfficiency,
    queueBeforeCommitMs, queueBeforeCommitDays: queueBeforeCommitMs / DAY,
    parkedAfterCommitMs, parkedAfterCommitDays: parkedAfterCommitMs / DAY,
    decommitCount,
  };
}

