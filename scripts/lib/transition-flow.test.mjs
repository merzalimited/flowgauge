import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const source = readFileSync(resolve('src/script/02c-transition-flow.js'), 'utf8');
const { computeFlowFromTransitions } = vm.runInNewContext(`${source}\n;({ computeFlowFromTransitions })`);

// Preserve the numeric-only contract and tolerance of Playwright's toBeCloseTo.
function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits);
}

test('clean linear flow: To Do -> In Progress -> Done', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'In Review': 'wait', 'Blocked': 'wait', 'Done': 'done' }[s] || 'active');
  const transitions = [
    { at: D(1, 10), from: 'To Do', to: 'In Progress' },
    { at: D(1, 20), from: 'In Progress', to: 'Done' },
  ];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: D(1, 20), now: D(1, 20), catOf, currentStatus: 'Done' });
  assert.equal(r.committed, true);
  closeTo(r.cycleDays, 10, 5);
  closeTo(r.activeDays, 10, 5);
  closeTo(r.flowEfficiency, 1, 5);
  closeTo(r.queueBeforeCommitDays, 9, 5);
  closeTo(r.parkedAfterCommitDays, 0, 5);
  assert.equal(r.decommitCount, 0);
});

test('de-commitment: parking back in To-Do mid-flight COUNTS toward cycle and is surfaced', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'In Review': 'wait', 'Blocked': 'wait', 'Done': 'done' }[s] || 'active');
  const transitions = [
    { at: D(1, 10), from: 'To Do', to: 'In Progress' },
    { at: D(1, 12), from: 'In Progress', to: 'To Do' },   // deprioritised, parked back
    { at: D(1, 15), from: 'To Do', to: 'In Progress' },   // resumed
    { at: D(1, 20), from: 'In Progress', to: 'Done' },
  ];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: D(1, 20), now: D(1, 20), catOf, currentStatus: 'Done' });
  // CANON: clock runs commitment(Jan10) -> done(Jan20) = 10 days, INCLUDING the
  // 3-day backlog park. (The legacy algebraic path would have under-reported 7.)
  closeTo(r.cycleDays, 10, 5);
  closeTo(r.activeDays, 7, 5);                  // 2 + 5 active days
  closeTo(r.flowEfficiency, 0.7, 5);
  // BONUS: the deliberate reprioritisation is visible + separable.
  closeTo(r.parkedAfterCommitDays, 3, 5);
  assert.equal(r.decommitCount, 1);
  closeTo(r.queueBeforeCommitDays, 9, 5);      // pre-commitment backlog only
});

test('To Do -> Done skip: committed but ~zero cycle, no active time, Flow Eff undefined', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const transitions = [{ at: D(1, 2), from: 'To Do', to: 'Done' }];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: D(1, 2), now: D(1, 2), catOf, currentStatus: 'Done' });
  assert.equal(r.committed, true);
  closeTo(r.cycleDays, 0, 5);
  closeTo(r.activeDays, 0, 5);
  assert.equal(r.flowEfficiency, null);                    // no cycle to divide into
  closeTo(r.queueBeforeCommitDays, 1, 5);
});

test('WIP (unresolved) in In Progress: open interval counts, age from commitment, no cycle yet', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const transitions = [{ at: D(1, 10), from: 'To Do', to: 'In Progress' }];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: null, now: D(1, 20), catOf, currentStatus: 'In Progress' });
  assert.equal(r.resolved, false);
  assert.equal(r.cycleDays, null);
  closeTo(r.ageDays, 10, 5);
  closeTo(r.activeDays, 10, 5);                 // open interval to "now" is included
});

test('never committed (still in backlog): no cycle, all time is pre-commitment queue', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const r = computeFlowFromTransitions([], { created: D(1, 1), end: null, now: D(1, 10), catOf, currentStatus: 'To Do' });
  assert.equal(r.committed, false);
  assert.equal(r.cycleDays, null);
  closeTo(r.activeDays, 0, 5);
  closeTo(r.queueBeforeCommitDays, 9, 5);
  assert.equal(r.decommitCount, 0);
});

test('transition recorded AFTER resolution is clamped — Flow Efficiency cannot exceed 1.0', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  // Resolved Jan 15, but the In Progress -> Done transition is logged Jan 20
  // (clock skew / post-resolution edit). The In Progress interval must clamp
  // to the resolution boundary, not run on to Jan 20 and inflate Touch.
  const transitions = [
    { at: D(1, 10), from: 'To Do', to: 'In Progress' },
    { at: D(1, 20), from: 'In Progress', to: 'Done' },
  ];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: D(1, 15), now: D(1, 15), catOf, currentStatus: 'In Progress' });
  closeTo(r.cycleDays, 5, 5);              // Jan10 -> Jan15, not Jan20
  closeTo(r.activeDays, 5, 5);              // active dwell clamped to resolution
  assert.ok(r.flowEfficiency <= 1);
  closeTo(r.flowEfficiency, 1, 5);
});

test('zero transitions with unknown current status: nothing miscategorised as active/committed', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const r = computeFlowFromTransitions([], { created: D(1, 1), end: null, now: D(1, 10), catOf, currentStatus: null });
  assert.equal(r.committed, false);                    // unknown status must not count as committed
  closeTo(r.activeDays, 0, 5);              // nor as active dwell
  assert.equal(r.cycleDays, null);
});

test('blank leading `from` is an untracked span — not active, not the commitment point', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const transitions = [
    { at: D(1, 10), from: '', to: 'In Progress' },     // blank source status
    { at: D(1, 20), from: 'In Progress', to: 'Done' },
  ];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: D(1, 20), now: D(1, 20), catOf, currentStatus: 'Done' });
  // Commitment starts at the In Progress entry (Jan10), NOT at creation (Jan1):
  // the blank Jan1->Jan10 opening span is untracked. Without the fix it would be
  // categorised 'active' and start the clock at Jan1 → cycle/touch 19, not 10.
  closeTo(r.cycleDays, 10, 5);
  closeTo(r.activeDays, 10, 5);
  closeTo(r.flowEfficiency, 1, 5);
  closeTo(r.queueBeforeCommitDays, 0, 5);    // blank span is not To-Do queue either
});

test('blank `to` mid-timeline is an untracked span — excluded from Touch', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const transitions = [
    { at: D(1, 5), from: 'To Do', to: 'In Progress' },
    { at: D(1, 10), from: 'In Progress', to: '' },     // blank destination status
    { at: D(1, 20), from: '', to: 'Done' },
  ];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: D(1, 20), now: D(1, 20), catOf, currentStatus: 'Done' });
  // The Jan10->Jan20 blank span must NOT count as active touch. Cycle still runs
  // continuously from commitment (Jan5) to done (Jan20). Without the fix the blank
  // span is 'active' → touch 15, FE 1.0.
  closeTo(r.activeDays, 5, 5);                // only In Progress Jan5->Jan10
  closeTo(r.cycleDays, 15, 5);               // commitment Jan5 -> done Jan20
  closeTo(r.flowEfficiency, 5 / 15, 5);
});

test('zero transitions with a BLANK current status: untracked, not active/committed', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const r = computeFlowFromTransitions([], { created: D(1, 1), end: null, now: D(1, 10), catOf, currentStatus: '   ' });
  assert.equal(r.committed, false);
  closeTo(r.activeDays, 0, 5);
  assert.equal(r.cycleDays, null);
});

test('multiple de-commitments accumulate: two parks → decommitCount 2, parkedAfterCommitDays summed', () => {
  // A day in ms; offsets are expressed as (created + N*DAY), never as a
  // wall-clock literal — the two park widths are computed here so the
  // expectation below is independent of the engine's accumulation code path.
  const DAY = 86400000;
  const created = Date.UTC(2025, 0, 1);          // Jan 1
  const at = (n) => created + n * DAY;   // Jan (1+n)
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const transitions = [
    { at: at(4),  from: 'To Do', to: 'In Progress' },   // Jan 5  — commitment
    { at: at(6),  from: 'In Progress', to: 'To Do' },   // Jan 7  — park #1 begins
    { at: at(8),  from: 'To Do', to: 'In Progress' },   // Jan 9  — resumed (park #1 = 2d)
    { at: at(10), from: 'In Progress', to: 'To Do' },   // Jan 11 — park #2 begins
    { at: at(12), from: 'To Do', to: 'In Progress' },   // Jan 13 — resumed (park #2 = 2d)
    { at: at(19), from: 'In Progress', to: 'Done' },    // Jan 20 — done
  ];
  const r = computeFlowFromTransitions(transitions, { created, end: at(19), now: at(19), catOf, currentStatus: 'Done' });
  // TWO returns to To-Do after commitment, each 2 days wide → 4 days total.
  // (Independently computed: 2d + 2d; a first-park-only engine would report 1 / 2d.)
  assert.equal(r.decommitCount, 2);
  closeTo(r.parkedAfterCommitDays, 4, 5);
  // Sanity anchors so the two-park shape can't be satisfied by a degenerate timeline:
  assert.equal(r.committed, true);
  closeTo(r.queueBeforeCommitDays, 4, 5);   // Jan1→Jan5 pre-commit backlog only
  closeTo(r.cycleDays, 15, 5);              // Jan5→Jan20, parks included
});

test('zero-duration de-commitment (same-timestamp bounce) is not counted', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const transitions = [
    { at: D(1, 5),  from: 'To Do', to: 'In Progress' },   // Jan 5  — commitment
    { at: D(1, 10), from: 'In Progress', to: 'To Do' },   // Jan 10 — park begins...
    { at: D(1, 10), from: 'To Do', to: 'In Progress' },   // Jan 10 — ...and ends the SAME instant (0-duration)
    { at: D(1, 20), from: 'In Progress', to: 'Done' },    // Jan 20 — done
  ];
  const r = computeFlowFromTransitions(transitions, { created: D(1, 1), end: D(1, 20), now: D(1, 20), catOf, currentStatus: 'Done' });
  assert.equal(r.decommitCount, 0);                     // the instantaneous bounce is NOT a deprioritisation
  closeTo(r.parkedAfterCommitDays, 0, 5);
  closeTo(r.cycleDays, 15, 5);              // Jan5 → Jan20, unaffected by the bounce
  closeTo(r.activeDays, 15, 5);             // 5d + 10d In Progress
  closeTo(r.queueBeforeCommitDays, 4, 5);   // Jan1 → Jan5 pre-commit backlog only
});


test('computeFlowFromTransitions exposes completedMs = the completion cap (null for WIP)', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = s => ({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' }[s] || 'active');
  const t = [
    { at: D(1, 2), from: 'To Do', to: 'In Progress' },
    { at: D(1, 10), from: 'In Progress', to: 'Done' },
  ];
  const done = computeFlowFromTransitions(t, { created: D(1, 1), end: D(1, 10), now: D(1, 10), catOf, currentStatus: 'Done' });
  const wip = computeFlowFromTransitions([{ at: D(1, 2), from: 'To Do', to: 'In Progress' }], { created: D(1, 1), end: null, now: D(1, 20), catOf, currentStatus: 'In Progress' });
  assert.equal(done.completedMs, D(1, 10));
  assert.equal(wip.completedMs, null);
});
