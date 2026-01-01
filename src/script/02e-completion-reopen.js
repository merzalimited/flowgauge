// ── COMPLETION AND REOPEN CALCULATIONS ──────────────────────────────────
/**
 * @typedef {(status: string) => FlowCategory|null|undefined} CompletionCategoryOf
 * @typedef {{at: number, from: string|null|undefined, to: string|null|undefined}} CompletionTimedTransition
 */

// The moment the item FIRST entered a Done-category status, from the timeline — the
// ActionableAgile / JiraMetrics completion anchor (first_time_in_or_right_of_column
// ('Done')). This is the canonical completion DATE: statusCategoryChanged is the
// LAST category move (mis-dates a board with several Done statuses or a post-done edit),
// and Jira's Resolved field can lag the real Done-entry. Returns ms, or null when the
// item never reached a Done category in its recorded history (caller then falls back to
// Resolved/SCC). catOf(statusName) -> 'todo'|'active'|'wait'|'done'|'abandoned'.
// Cap-FREE, unlike statusIntervalsFromTransitions: the START of the first Done interval
// is the transition INTO Done, independent of where the timeline is clamped — so this can
// be computed BEFORE the flow build and fed in as its `end`, keeping Cycle Time and the
// completion date in lockstep. A born-in-Done item (the first transition's `from` is
// already Done) anchors on created; a zero-transition item returns null (no evidence of
// when it entered Done — don't fabricate, mirroring the rescue's transitions guard).
/**
 * @param {readonly FlowTransition[]|null|undefined} transitions
 * @param {FlowTimestamp} created
 * @param {CompletionCategoryOf} catOf
 * @returns {number|null}
 */
function firstDoneEntryMs(transitions, created, catOf) {
  /** @param {string|null|undefined} s @returns {FlowStatus} */
  const norm = s => (s == null || String(s).trim() === '') ? null : s;
  const c = _toMs(created);
  // The filter removes null timestamps.
  const sorted = (/** @type {CompletionTimedTransition[]} */ ((transitions || [])
    .map(t => ({ at: _toMs(t.at), to: t.to, from: t.from }))
    .filter(t => t.at != null)))
    .sort((a, b) => a.at - b.at);
  // Born in Done: the item's first recorded status is already Done. Gate on a non-empty
  // timeline — a zero-transition item gives no evidence of WHEN it entered Done, so we
  // don't fabricate `created` as a done-date (mirrors the rescue's transitions guard:
  // no timestamp to borrow → stay honestly incomputable).
  const firstStatus = sorted.length ? norm(sorted[0].from) : null;
  if (firstStatus != null && catOf(firstStatus) === 'done') return c;
  for (const t of sorted) {
    const to = norm(t.to);
    if (to != null && catOf(to) === 'done') return t.at;
  }
  return null;
}

// Count Done -> non-Done REOPENS from the raw, UNCAPPED transition timeline. A reopen
// = work that reached a Done-category status, then left it for a non-Done, non-abandoned
// status and spent real (>0) time there (the item was judged finished, then re-opened —
// escaped defect / premature sign-off). This is DISTINCT from row.flow.decommitCount
// (pre-delivery parking back to To-Do): the flow timeline is CAPPED at firstDoneEntryMs for
// a done row, so every post-Done transition is clamped to zero duration and is invisible to
// decommitCount — without this a reopen-heavy board reads identically to a clean one. So we
// read r.transitions DIRECTLY (the same uncapped array firstDoneEntryMs reads), via the SAME
// catOf category resolver (override-aware + localized-name-safe — never raw-name-match, so a
// workflow-definition recategorisation and the localized status handling both flow
// through). Episode model: once the item has reached Done, count one reopen per trip OUT of
// Done that lasts >0 time before it returns to Done (or runs to the end of the timeline).
// Excludes:
//   • Done -> abandoned (a 'Won't Do' move out of Done is a cancellation, not a reopen).
//   • Done -> an untracked/uncategorised status (blank or unknown `to`, so catOf is null):
//     we can't confirm the item left Done for live work, so we don't fabricate a reopen —
//     mirroring the flow engine's "untracked span can't be categorised, exclude it"
//     (computeFlowFromTransitions). A blank `to` is reachable: buildTransitionRows keeps a
//     row when `at && (from || to)`, so a Done->'' row survives.
//   • a same-instant Done -> non-Done -> Done round-trip (a bulk-edit/migration flip at one
//     timestamp has zero dwell, mirroring decommitCount's dur>0 / the AA same-instant
//     convention) — load-bearing on the bulk-migration boards where 60%+ of items share
//     one stamp.
// catOf(statusName) -> 'todo'|'active'|'wait'|'done'|'abandoned'. Returns an integer >= 0; a
// zero-transition row returns 0 (no evidence of a reopen — don't fabricate, mirroring
// firstDoneEntryMs's empty-timeline null).
/**
 * @param {readonly FlowTransition[]|null|undefined} transitions
 * @param {CompletionCategoryOf} catOf
 * @returns {number}
 */
function countReopensFromDone(transitions, catOf) {
  /** @param {string|null|undefined} s @returns {FlowStatus} */
  const norm = s => (s == null || String(s).trim() === '') ? null : s;
  /** @param {string|null|undefined} s @returns {FlowCategory|null|undefined} */
  const catOfNorm = s => { const n = norm(s); return n != null ? catOf(n) : null; };
  // The filter removes null timestamps.
  const sorted = (/** @type {CompletionTimedTransition[]} */ ((transitions || [])
    .map(t => ({ at: _toMs(t.at), to: t.to, from: t.from }))
    .filter(t => t.at != null)))
    .sort((a, b) => a.at - b.at);
  // Born in Done: the first recorded status is already Done (mirrors firstDoneEntryMs's seed)
  // — so the first move OUT of Done is itself a reopen.
  let seenDone = sorted.length ? catOfNorm(sorted[0].from) === 'done' : false;
  /** @type {number|null} */
  let leftDoneAt = null;   // timestamp of the open reopen episode (left Done, not yet back)
  let count = 0;
  for (const t of sorted) {
    const fromCat = catOfNorm(t.from);
    const toCat = catOfNorm(t.to);
    // Open an episode: we have been Done and this edge leaves Done for live, categorised
    // (non-abandoned, non-Done, non-untracked) work. `toCat != null` excludes a move to a
    // blank/unknown status (we can't confirm it's a real reopen). `leftDoneAt == null`
    // collapses a multi-hop trip (Done->A->B) into one.
    if (seenDone && fromCat === 'done' && toCat != null && toCat !== 'done' && toCat !== 'abandoned' && leftDoneAt == null) {
      leftDoneAt = t.at;
    }
    // Close an episode on return to Done: count it only if it had real dwell (a same-instant
    // round-trip is a bulk flip, not a reopen).
    if (toCat === 'done') {
      if (leftDoneAt != null && t.at - leftDoneAt > 0) count++;
      leftDoneAt = null;
      seenDone = true;
    }
  }
  // A trip out of Done that never returns (item still open outside Done) is a real reopen.
  if (leftDoneAt != null) count++;
  return count;
}
