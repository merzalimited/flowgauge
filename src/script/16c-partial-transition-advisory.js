// ============================================================================
// PARTIAL-TRANSITION-EXPORT ADVISORY
// ============================================================================
// detectInputFormat() routes to the long-format transition path ONLY when all
// three of TRANSITION_REQUIRED_COLS (Status Transition.from/.to/.date) are
// present; anything else is treated as the 1:1 one-row-per-issue snapshot. The
// "Status Transition" sub-fields in the Jira Cloud for Sheets / Excel add-in are
// individually tick-box-selected, so a user can legitimately export a transition
// file MISSING one sub-field (commonly .date). That partial file then falls
// through to the snapshot path, where every change-row becomes its own "issue" —
// silently inflating the issue count and skipping the flow timeline, with no signal that the file was
// mis-read. This advisory closes that silent-wrong-output gap: it does NOT change
// the parse (the happy paths stay byte-identical — all-3-present still routes to
// transitions, zero-transition-columns still routes to snapshot); it surfaces a
// warning naming the missing sub-field(s) and what to re-export.
//
// False-positive safety: the vanilla "Export Excel CSV (all fields)" snapshot
// carries NONE of the Status Transition columns (verified against a real
// all-fields export — no bare "Status Transition" and no .from/.to/.date), so the
// "some-but-not-all transition columns" signal never fires on a real snapshot.
// Detection is over state.columns (the parsed header), so it's format-detection-
// time, before any per-row work; the detector is pure → unit-testable.
const PARTIAL_TRANSITION = {
  PARENT_COL: 'Status Transition',   // the bare parent column the add-in emits alongside the sub-fields
};

// Pure: given the detected header columns, return { missing, present, parentPresent }
// when the file shows a transition signal (the bare parent column OR ≥1 required
// sub-field) but NOT the full required set — i.e. it would misroute to snapshot.
// Returns null for a correctly-shaped transition export (all 3 present) and for a
// pure snapshot (no transition columns at all). No `state`, no DOM.
/** @param {readonly string[]|null|undefined} cols */
function detectPartialTransition(cols) {
  const c = cols || [];
  const present = TRANSITION_REQUIRED_COLS.filter(col => c.includes(col));
  // All three present → detectInputFormat already routes this to the transition
  // path correctly; nothing to warn about.
  if (present.length === TRANSITION_REQUIRED_COLS.length) return null;
  // A transition signal is the bare parent column OR any one of the sub-fields.
  const parentPresent = c.includes(PARTIAL_TRANSITION.PARENT_COL);
  if (!parentPresent && present.length === 0) return null;   // pure snapshot
  const missing = TRANSITION_REQUIRED_COLS.filter(col => !c.includes(col));
  return { missing, present, parentPresent };
}
