import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadPage } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

// Status order, the status-category override and the ordered workflow definition's editing rules, read from
// the shipped functions and `state`, after an upload through the page's own CSV path where a case needs a
// board. Results cross the vm boundary, so an object or array is cloned into this realm before it is compared.

const uploadFixture = (name) => loadUploadedPage(readFileSync(`fixtures/${name}`, 'utf8'), name);

// Guards that a Workflow-Status-Categories OVERRIDE propagates to the category-string
// consumers (isWIP, the CFD departure pool, the completion gate, the banner) — not
// just the flow engine. Before this, those read the raw Jira "Status Category" CSV
// column, so re-categorising a board-misconfigured status (e.g. "ready 4 testing"
// filed under Done) Done→Wait fixed Cycle/Active/Flow-Efficiency but left it counted
// as completed: still excluded from WIP and still a CFD departure. The seam is
// effectiveStatusCategory(row): for transition imports it reads the inferred-or-
// overridden category (keyed by status NAME), which EQUALS the raw-column mapping
// until the user overrides — so no behaviour change pre-override; snapshot imports
// fall back to the raw column (no current-status→id linkage).

// In-test day constant — never derive offsets from wall-clock.
const DAY = 86400000;

// existing behaviour
describe('Status-category override propagation (fix A)', () => {
  test('isWIP honours a transition override; snapshot still maps the raw column', () => {
    const { state, effectiveStatusCategory, isWIP } = loadUploadedPage(null);
    state.completionRule = 'resolutionDone'; // isCompleted keys on resolution, not category
    const row = { status: 'ready 4 testing', statusCategory: 'Done', resolution: '', resolved: null };

    // Transition import: the board files it under Done...
    state.inputFormat = 'transitions';
    state.statusCategoriesById = { 'ready 4 testing': 'done' };
    const asDone = { eff: effectiveStatusCategory(row), wip: isWIP(row) };
    // ...the user overrides it to Wait → it must now count as in-flight WIP.
    state.statusCategoriesById = { 'ready 4 testing': 'wait' };
    const asWait = { eff: effectiveStatusCategory(row), wip: isWIP(row) };

    // Snapshot import: no current-status→id linkage, so the raw column rules
    // even when a NON-EMPTY override map (keyed by status NAME) would flip it.
    // The map below conflicts head-on with the raw column — Done→active,
    // In Progress→todo — so if the inputFormat guard leaked into snapshot mode
    // (apply overrides here too) BOTH rows would flip. Pinning that the raw
    // column still rules is what guards the `inputFormat === 'transitions'` gate.
    state.inputFormat = 'snapshot';
    state.statusCategoriesById = { 'Done': 'active', 'In Progress': 'todo' };
    const inProgRow = { status: 'In Progress', statusCategory: 'In Progress', resolution: '', resolved: null };
    const doneRow   = { status: 'Done',        statusCategory: 'Done',        resolution: '', resolved: null };
    const snapInProg = { eff: effectiveStatusCategory(inProgRow), wip: isWIP(inProgRow) };
    const snapDone   = { eff: effectiveStatusCategory(doneRow),   wip: isWIP(doneRow) };

    assert.strictEqual(asDone.eff, 'done');
    assert.strictEqual(asDone.wip, false);   // board-done → not WIP
    assert.strictEqual(asWait.eff, 'wait');
    assert.strictEqual(asWait.wip, true);    // override Done→Wait now reaches isWIP
    // Snapshot behaviour unchanged: the conflicting override map is IGNORED, the
    // raw "Status Category" column maps directly (In Progress → active = WIP,
    // Done → done = not WIP). If the override leaked in, eff/wip would flip.
    assert.strictEqual(snapInProg.eff, 'active');  // raw column, NOT the 'todo' override
    assert.strictEqual(snapInProg.wip, true);
    assert.strictEqual(snapDone.eff, 'done');      // raw column, NOT the 'active' override
    assert.strictEqual(snapDone.wip, false);
  });

  test('CFD departure pool honours a transition override (overridden status stays in WIP)', () => {
    const { state, cfdDailyBuckets } = loadUploadedPage(null);
    state.dateRange = { from: null, to: null };
    state.inputFormat = 'transitions';
    // SCC-only item the board files under Done, blank Resolved.
    const mk = () => [{ created: new Date(2025, 0, 1), resolved: null, statusCategoryChanged: new Date(2025, 0, 5), status: 'ready 4 testing', statusCategory: 'Done' }];

    state.statusCategoriesById = { 'ready 4 testing': 'done' };
    const doneB = cfdDailyBuckets(mk());
    state.statusCategoriesById = { 'ready 4 testing': 'active' };
    const activeB = cfdDailyBuckets(mk());

    assert.strictEqual(doneB[doneB.length - 1].done, 1);    // board-done → counted as a CFD completion
    assert.strictEqual(activeB[activeB.length - 1].done, 0);  // override Done→Active → no longer departs (stays WIP)
  });

  // The ORDER of guards inside isWIP. The body is, in order:
  //   if (isCompleted(row)) return false;        // <-- completion wins FIRST
  //   if (isAbandoned(row) || isDiscarded(row)) return false;
  //   const cat = effectiveStatusCategory(row);  // active|wait → WIP
  // A row can be BOTH completed AND carry an effective active/wait category — e.g. a
  // board files "ready 4 testing" under a transition override of active, yet the item
  // is genuinely resolved (resolution=Done). "Completed" must win: a finished item is
  // NOT in-flight WIP regardless of what its current-status category resolves to. The
  // other tests in this file leave Resolved/resolution blank, so the active branch is
  // only ever reached on NON-completed rows — the completed-AND-active intersection
  // (the only thing the guard ORDER protects) is unguarded. If the isCompleted check
  // moved BELOW the category resolution, the active category would win and a completed
  // item would be miscounted as WIP. We force completionRule='resolutionDone' so
  // isCompleted keys on resolution (independent of the category seam the mutation
  // targets) — the assertion observes WIP membership, not the guard internals.
  test('isWIP: a COMPLETED item with an overridden active/wait category is NOT WIP (completion guard wins)', () => {
    const { state, effectiveStatusCategory, isCompleted, isWIP } = loadUploadedPage(null);
    state.completionRule = 'resolutionDone';   // isCompleted keys on resolution, not category
    state.inputFormat = 'transitions';
    // Resolved item whose CURRENT status the board files via an active/wait override.
    // status avoids the abandon/discard/cancel patterns so isAbandoned/isDiscarded
    // stay false and the completion guard is the ONLY thing keeping it out of WIP.
    const row = { status: 'ready 4 testing', statusCategory: 'Done', resolution: 'Done', resolved: new Date(2025, 0, 10) };

    state.statusCategoriesById = { 'ready 4 testing': 'active' };
    const activeOverride = { eff: effectiveStatusCategory(row), completed: isCompleted(row), wip: isWIP(row) };
    state.statusCategoriesById = { 'ready 4 testing': 'wait' };
    const waitOverride = { eff: effectiveStatusCategory(row), completed: isCompleted(row), wip: isWIP(row) };

    // Both: the category override genuinely resolves to in-flight (active/wait) AND the
    // item is completed — yet isWIP must be false because completion is checked first.
    assert.strictEqual(activeOverride.eff, 'active');
    assert.strictEqual(activeOverride.completed, true);
    assert.strictEqual(activeOverride.wip, false);   // completion wins over the active category
    assert.strictEqual(waitOverride.eff, 'wait');
    assert.strictEqual(waitOverride.completed, true);
    assert.strictEqual(waitOverride.wip, false);     // completion wins over the wait category
  });

  // The CFD departure pool accepts BOTH done AND abandoned effective categories
  // as a departure from the in-flight band:
  //   const ec = effectiveStatusCategory(r);
  //   if (r.statusCategoryChanged && (ec === 'done' || ec === 'abandoned')) return +r.statusCategoryChanged;
  // The existing CFD test only exercises the 'done' arm (and its 'active' negative). An
  // SCC-only completion whose effective category is 'abandoned' (e.g. a status overridden
  // to abandoned) leaves the in-flight pool too — abandonment is a flow leak OUT of WIP,
  // not a stuck item. We assert the LAST bucket's cumulative withdrawn === 1 (the row
  // departed, as a CANCELLATION not a completion) for an abandoned
  // override, and === 0 for a neutral active control (proving the departure is driven by
  // the abandoned category, not by the row merely existing). The assertion reads the
  // bucketed departure count — independent of the effectiveStatusCategory branch the
  // mutation edits.
  test('CFD departure pool: an overridden ABANDONED category still departs the in-flight band', () => {
    const { state, cfdDailyBuckets } = loadUploadedPage(null);
    state.dateRange = { from: null, to: null };
    state.inputFormat = 'transitions';
    // SCC-only item: blank Resolved, but a Status Category Changed timestamp 4 days
    // after Created marks when it left the in-flight pool. statusCategoryChanged is
    // strictly after created so the departure lands in a later bucket than the arrival.
    const created = new Date(2025, 0, 1);
    const mk = () => [{ created, resolved: null, statusCategoryChanged: new Date(+created + 4 * DAY), status: 'ready 4 testing', statusCategory: 'In Progress' }];

    state.statusCategoriesById = { 'ready 4 testing': 'abandoned' };
    const abandonedB = cfdDailyBuckets(mk());
    state.statusCategoriesById = { 'ready 4 testing': 'active' };
    const activeB = cfdDailyBuckets(mk());

    assert.strictEqual(abandonedB[abandonedB.length - 1].withdrawn, 1);  // override → abandoned → counted as a CFD withdrawal
    assert.strictEqual(activeB[activeB.length - 1].withdrawn, 0);     // active control → still in-flight, no departure
  });

  // Value-pin: the CONVERSE of the transition path — a SNAPSHOT import
  // must IGNORE a present status-category override and map the raw "Status Category"
  // column instead. effectiveStatusCategory only consults state.statusCategoriesById
  // behind the `if (state.inputFormat === 'transitions')` guard; in snapshot mode it
  // falls straight through to mapJiraStatusCategory(row.statusCategory). This pins that
  // guard in ISOLATION (the other snapshot assertion in this file is bundled into the
  // big isWIP case and also exercises isWIP; here we observe effectiveStatusCategory
  // directly so the value-pin can't be masked by an isWIP-path change).
  //
  // The expected value "done" is derived from the RAW COLUMN only — Jira's "Done"
  // Status-Category maps to the internal 'done' (see mapJiraStatusCategory) — and is
  // computed independently of the override map, which is deliberately set to the
  // CONFLICTING 'active'. If the inputFormat guard were removed (snapshot consults the
  // map), the override would win and effectiveStatusCategory would return 'active'.
  test('snapshot import IGNORES a present override: raw "Status Category" column wins (inputFormat guard)', () => {
    const { state, effectiveStatusCategory } = loadUploadedPage(null);
    state.inputFormat = 'snapshot';
    // Override map keyed by status NAME that conflicts head-on with the raw column:
    // it would flip "Done" → 'active' IF snapshot mode consulted it. It must not.
    state.statusCategoriesById = { 'Done': 'active' };
    const row = { status: 'Done', statusCategory: 'Done' };

    // Raw column rules in snapshot mode: Jira "Done" → 'done', NOT the 'active' override.
    assert.strictEqual(effectiveStatusCategory(row), 'done');
  });
});

// Commitment-from-order categoriser: Jira's coarse Status Category can't tell that a status
// it files under To-Do is actually MID-workflow (a "Ready for QA"/"Ready for Release" handoff
// queue after work has started). When we know the true left→right order — live board column
// index, or the changelog visit rank (inferStatusOrderFromTransitions) — a 'todo' status
// positioned AFTER the first committed (active|wait) status is really post-commitment, so we
// promote it to 'wait' (a queue, not active work). It seeds the inferred
// default, so a persisted user edit still wins. Snapshot-without-timeline has no order signal
// → natural no-op. (The live-board half is covered in tests/live-connect.spec.ts.)

// existing behaviour
describe('Commitment-from-order categoriser', () => {
  // INTEGRATION (CSV transitions). The fixture board flows To Do → In Progress → Ready → Done,
  // where "Ready" is a release queue Jira files under To-Do. Two items are in-flight: RDY-4
  // sits in "Ready", RDY-5 in "In Progress".
  test('CSV transition import: a To-Do queue visited after In Progress is promoted to wait (and counts as WIP)', () => {
    const { state, isWIP } = uploadFixture('jira_transitions_commitment_order.csv');
    const ready = state.rows.find((r) => r.key === 'RDY-4');
    const inProg = state.rows.find((r) => r.key === 'RDY-5');
    const done1 = state.rows.find((r) => r.key === 'RDY-1');   // To Do→In Progress(2d)→Ready(2d)→Done

    assert.strictEqual(state.inputFormat, 'transitions');
    // The DECISIVE oracle: "Ready" (Jira-filed To-Do, visited after In Progress) is promoted to
    // wait; the genuine pre-commitment "To Do" stays todo. Mutation that reddens it: disable the
    // promoteCommittedTodos call in normalizeRows → "Ready" stays 'todo'.
    assert.deepStrictEqual({ ...state.statusCategoriesById }, { 'To Do': 'todo', 'In Progress': 'active', 'Ready': 'wait', 'Done': 'done' });
    assert.strictEqual(state.workflowDefinition.stages.find((s) => s.statuses.includes('Ready'))?.category, 'wait');
    assert.strictEqual(isWIP(ready), true);   // RDY-4 is parked in "Ready" → now correctly in-flight
    assert.strictEqual(isWIP(inProg), true);
    // Numeric stability — the "promote to WAIT, not active" decision. RDY-1's cycle is
    // commitment→done (4d) regardless; its ACTIVE time is In Progress only (2d), NOT the Ready
    // dwell, so Flow Efficiency is 0.5. Promoting "Ready" to 'active' instead would push active
    // to 4d / FE to 1.0 — this guards both the decision and the "metrics stay stable" claim.
    closeTo(done1?.flow?.cycleDays, 4, 1);
    closeTo(done1?.flow?.activeDays, 2, 1);
    closeTo(done1?.flow?.flowEfficiency, 0.5, 2);
  });
});

// The fix for the "In Review before In Progress" nonsense: Jira's coarse category labels both
// "In Progress" (active) but not which comes first. inferStatusOrderFromTransitions reads the
// CHANGELOG and ranks each status by its average first-visit position across items, so In
// Progress (visited earlier) ranks before In Review — the order the bucket can't give. This
// pins the inference itself (decisive, independent of any rendered panel) and that the seeded
// stage order honours it.
//
// Mutation that reddens it: neutralise the inference (return {}, or reverse the position
// accumulation) → In Progress no longer ranks before In Review and the seeded stage order
// falls back to detection order, failing the In-Progress-before-In-Review assertions.

// existing behaviour
describe('Workflow order is inferred from the transition history', () => {
  test('In Progress ranks before In Review (changelog order, not the coarse bucket)', () => {
    const { state, inferStatusOrderFromTransitions } = uploadFixture('jira_transitions.csv');
    const rank = inferStatusOrderFromTransitions(state.rows);
    const stageIdx = (name) => state.workflowDefinition.stages.findIndex((s) => s.statuses.includes(name));
    const stageOrder = structuredClone(state.workflowDefinition.stages.map((s) => s.statuses[0]));
    const ipStage = stageIdx('In Progress');
    const irStage = stageIdx('In Review');

    // The inference itself: To Do < In Progress < In Review < Done (lower rank = earlier).
    assert.ok(rank['To Do'] < rank['In Progress']);
    assert.ok(rank['In Progress'] < rank['In Review']);
    assert.ok(rank['In Review'] < rank['Done']);

    // And the seeded stage order honours it: In Progress's stage precedes In Review's,
    // giving the full, correct workflow order.
    assert.ok(ipStage >= 0);
    assert.ok(ipStage < irStage);
    assert.deepStrictEqual(stageOrder, ['To Do', 'In Progress', 'In Review', 'Done']);
  });

  // A deliberately MESSY board: three clean forward items, one with REWORK (In Review →
  // In Progress bounce), and one CONFLICTING item that visits In Review before In Progress.
  // First-visit averaging must absorb the rework and let the majority forward flow win.
  test('robust to rework and a minority conflicting flow (majority order wins)', () => {
    const { state, inferStatusOrderFromTransitions } = uploadFixture('jira_transitions_rework.csv');
    const rank = inferStatusOrderFromTransitions(state.rows);
    const stageOrder = structuredClone(state.workflowDefinition.stages.map((s) => s.statuses[0]));

    // Despite W4 bouncing In Review → In Progress (rework) and W5 visiting In Review FIRST
    // (a minority conflicting flow), first-visit averaging keeps the dominant order intact.
    assert.ok(rank['To Do'] < rank['In Progress']);
    assert.ok(rank['In Progress'] < rank['In Review']);
    assert.ok(rank['In Review'] < rank['Done']);
    assert.deepStrictEqual(stageOrder, ['To Do', 'In Progress', 'In Review', 'Done']);
  });
});

// These tests assert the WIRING, not the pure heuristic. The existing suite covers
// categorizeStatusForFallback (the function) and the rendered override grid (the DOM),
// but nothing checks that the parse path in normalizeRows actually SEEDS
// state.statusCategoriesById — the map every downstream metric (Active Time, Flow
// Efficiency, Cycle Time, aging cohort) reads. A regression that leaves that map
// empty would pass the heuristic test and could pass the grid test (the grid is
// rebuilt from detectedStatusIds, not from statusCategoriesById), yet silently break
// every metric. We read the state map directly and assert the representative entries.

// existing behaviour
describe('status category wiring (state.statusCategoriesById)', () => {
  test('TiS parse path seeds statusCategoriesById from the RESERVED ids only; 10000/10001 stay unknown', () => {
    // Companion check on the numeric-id seam: a CSV whose [CHART] Time in Status
    // field carries Jira system-default status ids (1,3,5,6,10000,10001) must
    // categorise the RESERVED ids (1/3/4/5/6) with zero user input via
    // JIRA_SYSTEM_DEFAULT_STATUSES. Here the keys are the numeric id STRINGS, not names.
    // 10000/10001 are NOT reserved (only the common default
    // custom ids), so they are NOT seeded — they surface unnamed and fall to the
    // conservative 'active' default that prompts the user to map them, instead of a
    // confidently-WRONG "To Do"/"Done" on an instance that assigned them elsewhere.
    const { state } = uploadFixture('jira_tis_system_default_ids.csv');
    const map = state.statusCategoriesById;
    const names = state.statusIdNames;

    assert.notStrictEqual(map, null);
    assert.ok(Object.keys(map).length > 0);

    // Reserved Jira system-default mapping (the regression guard): 1=Open=todo,
    // 3=In Progress=active, 5=Resolved=done, 6=Closed=done — still seeded.
    assert.strictEqual(map['1'], 'todo');
    assert.strictEqual(map['3'], 'active');
    assert.strictEqual(map['5'], 'done');
    assert.strictEqual(map['6'], 'done');

    // Mutation-proof: 10000/10001 are unseeded. They are NOT named "To Do"/"Done"
    // (so the panel shows the numeric ID and nudges mapping) and NOT categorised
    // 'todo'/'done'. Re-adding either seed flips both back → this test goes red.
    assert.notStrictEqual(names['10000'], 'To Do');
    assert.notStrictEqual(names['10001'], 'Done');
    assert.notStrictEqual(map['10000'], 'todo');
    assert.notStrictEqual(map['10001'], 'done');
    assert.strictEqual(map['10000'], 'active');   // conservative unseeded default
    assert.strictEqual(map['10001'], 'active');
  });

  test('JIRA_SYSTEM_DEFAULT_STATUSES seeds the RESERVED ids only; 10000/10001 absent', () => {
    // JIRA_SYSTEM_DEFAULT_STATUSES gives a vanilla workflow zero-config categorisation.
    // The check is constant-shape (does the lookup table exist and contain the spec IDs);
    // we don't need a fixture with these IDs in TiS to verify the wiring.
    const { page } = loadPage('', ['JIRA_SYSTEM_DEFAULT_STATUSES'], loadUploadedPage(null));
    const defaults = structuredClone(page.JIRA_SYSTEM_DEFAULT_STATUSES);

    assert.notStrictEqual(defaults, null);
    assert.deepStrictEqual(defaults['1'], { name: 'Open', category: 'todo' });
    assert.deepStrictEqual(defaults['3'], { name: 'In Progress', category: 'active' });
    assert.deepStrictEqual(defaults['5'], { name: 'Resolved', category: 'done' });
    assert.deepStrictEqual(defaults['6'], { name: 'Closed', category: 'done' });
    // 10000/10001 are NOT reserved (only common custom-status
    // defaults), so they are not seeded — they show as their numeric ID and prompt mapping
    // rather than a confidently-wrong guess. Re-adding either seed flips this red.
    assert.strictEqual(defaults['10000'], undefined);
    assert.strictEqual(defaults['10001'], undefined);
  });
});

// A status literally named 'toString' (or any other Object.prototype member
// name) would poison two single-source seams in deriveDefaultWorkflowDefinition's
// comparator + the statusIdNames seed (04-csv-parsing.js) — both did an unguarded `x in obj`
// / `obj[x]` read against a plain object, which resolves an INHERITED Object.prototype member
// for exactly those names. The fix mirrors the existing `has` guard at line 819
// (Object.prototype.hasOwnProperty.call). This is a GOLDEN-MASTER test: it loads the SAME
// board twice (with / without one extra 'toString' status) and asserts the ordinary statuses'
// seeded order is byte-identical between the two runs — plus that the 'toString' status's own
// display name is the literal string, not the native-code function it inherits.
//
// The fixture is engineered so the tie-break actually matters: 'Code Review' and
// 'In Development' are DETECTED in reverse-of-changelog order (Code Review first-seen, then
// In Development), so the seeded stage order can only land correctly (In Development before
// Code Review) if the changelog-rank tie-break in deriveDefaultWorkflowDefinition actually
// runs — exactly the comparator the 'toString' status's inherited-member read corrupts.
//
// Mutation that reddens assertion 1: reverting `Object.prototype.hasOwnProperty.call(rank, a)`
// / `(..., b)` back to `(a in rank)` / `(b in rank)` at the comparator makes 'toString' read
// `Object.prototype.toString` (a function) as its "rank"; `ra - rb` against that function is
// NaN, which the sort engine treats as a tie — and because a real tie-break swap (In
// Development ⇄ Code Review) is genuinely required here, the corrupted comparator lands the
// TWO REAL statuses in the wrong relative order (verified against the real pipeline's own
// inputs before writing this fixture — see the PR notes). Reverting either statusIdNames
// guard (site 2/3) makes assertion 2 read the inherited native-code function instead of the
// literal name.

// Transition-format (no [CHART] Time in Status — name-keyed detection, per
// docs/FIXTURES.md §1). Four issues:
//   PS-1  current = Code Review     (detected 1st: seeds 'Code Review' first)
//   PS-2  current = toString        (ONLY in the "with toString" variant — detected 2nd)
//   PS-3  current = In Development  (detected 3rd)
//   PS-4  current = Done, with the ONLY changelog history in the board:
//         In Development → Code Review → Done, giving In Development rank 0,
//         Code Review rank 1 (inferStatusOrderFromTransitions) — a REAL, distinct rank
//         pair that DISAGREES with detection order (Code Review was detected first, but
//         must sort second). The seeded order can only get this right via the rank
//         tie-break, which is exactly what the 'toString' status's poisoned read corrupts.
function buildCsv(includeToString) {
  const header = 'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,' +
    'Status Transition.authorEmail,Status Transition.date,Status Transition.from,' +
    'Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';
  const rows = [
    'PS-1,Code Review,,,,,,,,,,In Progress,,1/1/2025 9:00:00',
    ...(includeToString ? ['PS-2,toString,,,,,,,,,,In Progress,,1/1/2025 9:00:00'] : []),
    'PS-3,In Development,,,,,,,,,,In Progress,,1/1/2025 9:00:00',
    'PS-4,Done,Done,4002,Alex Stone,,1/3/2025 9:00:00,Code Review,4002,Done,1/3/2025 9:00:00,Done,1/3/2025 9:00:00,1/1/2025 9:00:00',
    'PS-4,Done,Done,4001,Priya Rao,,1/2/2025 9:00:00,In Development,4001,Code Review,1/3/2025 9:00:00,Done,1/3/2025 9:00:00,1/1/2025 9:00:00',
  ];
  return [header, ...rows].join('\n');
}

const uploadCsv = (includeToString) =>
  loadUploadedPage(buildCsv(includeToString), includeToString ? 'with_tostring.csv' : 'control.csv');

const stageFirstStatuses = (state) => structuredClone(state.workflowDefinition.stages.map((s) => s.statuses[0]));

// existing behaviour
describe('A status literally named "toString" cannot poison the workflow-def seed', () => {
  test('golden master: ordinary statuses keep their seeded order with a toString status present', () => {
    const controlOrder = stageFirstStatuses(uploadCsv(false).state);

    // Independent oracle (hand-derived from the fixture, not recomputed the way the code
    // computes it): In Development visited before Code Review in the ONLY changelog history
    // on the board → the changelog-rank tie-break must place it first despite being detected
    // AFTER Code Review; Done is a different category and always sorts last.
    assert.deepStrictEqual(controlOrder, ['In Development', 'Code Review', 'Done']);

    const withToStringOrder = stageFirstStatuses(uploadCsv(true).state);

    // The 'toString' stage itself is allowed to appear anywhere (it carries no real rank —
    // Infinity, correctly last within its tied category); what must NOT move is the relative
    // order of the ORDINARY statuses around it.
    const ordinaryOnly = withToStringOrder.filter(name => name !== 'toString');
    assert.deepStrictEqual(ordinaryOnly, controlOrder);
  });

  test('the toString status seeds its literal name, not the inherited native-code function', () => {
    const context = uploadCsv(true);
    const { state } = context;
    const idNames = state.statusIdNames['toString'];
    const stageName = state.workflowDefinition.stages.find((s) => s.statuses[0] === 'toString')?.name;

    assert.strictEqual(idNames, 'toString');
    assert.strictEqual(stageName, 'toString');
    assert.ok(!String(idNames).includes('native code'));
    // The function a poisoned read would inherit is the page realm's, not this one's.
    assert.notStrictEqual(idNames, loadPage('', ['Object'], context).page.Object.prototype.toString);
  });
});

// The ordered workflow definition (state.workflowDefinition) is the source
// of truth and DERIVES the flat state.statusCategoriesById every consumer reads from it
// (deriveStatusCategoriesFromStages). The load-bearing invariant: that projection must be
// VALUE-IDENTICAL to a direct `{...inferred, ...overrides}` assignment, so no metric
// moves. This case pins the structure on the name-keyed transition id-space; the
// numeric-TiS-id snapshot case is in tests/workflow-definition-projection.spec.ts.
//
// Note: a self-consistency check (projection deep-equals the stored map) CANNOT catch a
// seeding bug, because the stored map is derived from the same (buggy) stages — both move
// together. So the decisive guard is the INDEPENDENT oracle below: the hand-pinned expected
// category for each of the transition fixture's four known statuses. Mutation that reddens
// it: in deriveDefaultWorkflowDefinition, bucket a status into a wrong-category stage → its
// projected category flips → the toEqual fails.

// existing behaviour
describe('Ordered workflow definition projects to the legacy category map', () => {
  test('transition import: statusCategoriesById is the exact derived map (name-keyed)', () => {
    const { state, deriveStatusCategoriesFromStages } = uploadFixture('jira_transitions.csv');
    const map = { ...state.statusCategoriesById };
    const def = state.workflowDefinition;
    // Round-trip: re-projecting the definition reproduces the stored map (structural).
    const reprojected = structuredClone(deriveStatusCategoriesFromStages(def));

    assert.strictEqual(state.inputFormat, 'transitions');

    // INDEPENDENT ORACLE — the fixture's four statuses and their inferred categories
    // ("To Do" name→todo, "Done"→done, anything else→active). This is the decisive guard:
    // mis-bucketing any status in seeding flips its value here.
    assert.deepStrictEqual(map, {
      'To Do': 'todo',
      'In Progress': 'active',
      'In Review': 'active',
      'Done': 'done',
    });

    // The stored map IS the projection of the definition (no divergence between the two).
    assert.deepStrictEqual(reprojected, map);

    // Seeded shape: ONE stage per status, ordered by category then the changelog-inferred
    // order within a category — To Do (todo) → In Progress → In Review (both active; the
    // history puts In Progress first, which the coarse bucket alone can't) → Done (done).
    // (The stage-order fact itself — In Progress before In Review — is pinned independently
    // by the changelog-order case above; not re-pinned here.)
    assert.deepStrictEqual(structuredClone(def.stages.map((s) => s.category)), ['todo', 'active', 'active', 'done']);
    assert.strictEqual(def.commitmentStageIndex, 1); // first non-todo stage (In Progress)
    assert.strictEqual(def.doneStageIndex, 3);       // first done stage (Done)
  });
});

// A hand-built 4-stage definition.
const sample = () => ({
  stages: [
    { id: 'stage_A', name: 'A', category: 'todo', statuses: ['A'] },
    { id: 'stage_B', name: 'B', category: 'active', statuses: ['B'] },
    { id: 'stage_C', name: 'C', category: 'active', statuses: ['C'] },
    { id: 'stage_D', name: 'D', category: 'done', statuses: ['D'] },
  ],
  commitmentStageIndex: 1,
  doneStageIndex: 3,
});

const firstStatuses = (def) => structuredClone(def.stages.map((s) => s.statuses[0]));

// existing behaviour
describe('stage-editor model ops (pure)', () => {
  test('defReorderStage moves a stage and recomputes boundaries', () => {
    const { defReorderStage } = loadUploadedPage(null);
    const def = sample();
    const r = defReorderStage(def, 'stage_C', -1);   // C left, past B

    assert.deepStrictEqual(firstStatuses(r), ['A', 'C', 'B', 'D']);   // VALUE oracle (reverting the splice reddens)
    assert.deepStrictEqual(firstStatuses(def), ['A', 'B', 'C', 'D']); // input not mutated (pure)
    assert.strictEqual(r.commitmentStageIndex, 1);                     // first non-todo still index 1
    assert.strictEqual(r.doneStageIndex, 3);                           // D still last
  });

  test('defReorderStage moves a stage right (direction +1, past the next visible)', () => {
    const { defReorderStage } = loadUploadedPage(null);
    const r = defReorderStage(sample(), 'stage_B', 1);   // B right, past C
    assert.deepStrictEqual(firstStatuses(r), ['A', 'C', 'B', 'D']);   // catches the direction>0 insert offset
  });

  test('defReorderStage is clamped at the ends (no wrap)', () => {
    const { defReorderStage } = loadUploadedPage(null);
    const r = defReorderStage(sample(), 'stage_A', -1); // already first
    assert.deepStrictEqual(firstStatuses(r), ['A', 'B', 'C', 'D']);
  });

  test('defSetStageCategory re-categorises a stage and moves the done boundary', () => {
    const { defSetStageCategory, deriveStatusCategoriesFromStages } = loadUploadedPage(null);
    const r = defSetStageCategory(sample(), 'stage_C', 'done');
    assert.deepStrictEqual(structuredClone(deriveStatusCategoriesFromStages(r)), { A: 'todo', B: 'active', C: 'done', D: 'done' });
    assert.strictEqual(r.doneStageIndex, 2);   // first done is now C at index 2 (boundary recomputed)
  });

  test('defSetStageCategory rejects a non-canonical category (no-op clone)', () => {
    const { defSetStageCategory, deriveStatusCategoriesFromStages } = loadUploadedPage(null);
    const r = defSetStageCategory(sample(), 'stage_C', 'bogus');
    assert.deepStrictEqual(structuredClone(deriveStatusCategoriesFromStages(r)), { A: 'todo', B: 'active', C: 'active', D: 'done' });
  });

  test('defMoveStatusToStage merges into a stage (adopts its category) and drops the empty source', () => {
    const { defMoveStatusToStage, deriveStatusCategoriesFromStages } = loadUploadedPage(null);
    const r = defMoveStatusToStage(sample(), 'C', 'stage_D');  // C (active) → Done stage
    const stages = structuredClone(r.stages.map((s) => ({ id: s.id, cat: s.category, st: s.statuses })));
    const cats = deriveStatusCategoriesFromStages(r);

    // stage_C is gone; D now holds [D, C]; C adopted 'done'.
    assert.deepStrictEqual(stages.map((s) => s.id), ['stage_A', 'stage_B', 'stage_D']);
    assert.deepStrictEqual(stages.find((s) => s.id === 'stage_D').st, ['D', 'C']);
    assert.strictEqual(cats.C, 'done');
  });

  test('defMoveStatusToStage __NEW__ splits a merged status out, keeping its category', () => {
    const { defMoveStatusToStage } = loadUploadedPage(null);
    const merged = defMoveStatusToStage(sample(), 'C', 'stage_B'); // B = [B, C], both active
    const split = defMoveStatusToStage(merged, 'C', '__NEW__');     // pull C back out
    const bStage = split.stages.find((s) => s.statuses.join() === 'B');
    const cStage = split.stages.find((s) => s.statuses.join() === 'C');

    assert.deepStrictEqual(structuredClone(split.stages.map((s) => s.statuses.join('+'))), ['A', 'B', 'C', 'D']);  // back to a per-status layout
    assert.strictEqual(cStage ? cStage.category : null, 'active');                  // split keeps the source category
    // the new stage sits immediately after B's stage
    assert.strictEqual(split.stages.indexOf(cStage) === split.stages.indexOf(bStage) + 1, true);
  });

  test('defRenameStage renames; an empty name is ignored', () => {
    const { defRenameStage } = loadUploadedPage(null);
    const named = defRenameStage(sample(), 'stage_A', '  Backlog ');
    const blank = defRenameStage(named, 'stage_A', '   ');
    assert.strictEqual(named.stages[0].name, 'Backlog');   // trimmed
    assert.strictEqual(blank.stages[0].name, 'Backlog');   // empty ignored, prior name kept
  });
});

// existing behaviour
test('stored workflow reads preserve legacy values and reject corrupt partitions', () => {
  const page = loadUploadedPage(null);
  const { state, localStorage } = page;
  const key = 'flowDash.workflowDefinition.test-stored-read';
  const defaultDef = {
    stages: [{ id: 'default-A', name: 'Default', category: 'todo', statuses: ['A'] }],
    commitmentStageIndex: 1, doneStageIndex: 1,
  };
  const cases = [
    { raw: '{', keys: ['A'] },
    { raw: '{"stages":[{"name":"Duplicate","category":"active","statuses":["A","A"]}]}', keys: ['A'] },
    { raw: '{"stages":[{"name":"Missing","category":"active","statuses":[]}]}', keys: ['A'] },
    { raw: '{"stages":[{"name":"Invalid","category":"custom","statuses":["A"]}]}', keys: ['A'] },
    { raw: '{"stages":[{"name":"No id","category":"done","statuses":["A"]}],"commitmentStageIndex":99,"doneStageIndex":99}', keys: ['A'] },
    { raw: '{"stages":[{"id":42,"name":"Legacy keys","category":"active","statuses":[42,{}]}],"commitmentStageIndex":99,"doneStageIndex":99}', keys: ['42', '[object Object]'] },
  ];
  localStorage.removeItem(state.workflowConfirmedStorageKey);
  const result = cases.map(({ raw, keys }) => {
    localStorage.setItem(key, raw);
    const loaded = page.loadPersistedWorkflowDefinition(key, defaultDef, keys);
    return {
      loaded: structuredClone(loaded),
      fallback: loaded === defaultDef,
      categories: structuredClone(page.deriveStatusCategoriesFromStages(loaded)),
      objectIndex: page.buildStageIndexOf(loaded)('[object Object]'),
      bytesUnchanged: localStorage.getItem(key) === raw,
      confirmation: localStorage.getItem(state.workflowConfirmedStorageKey),
    };
  });
  for (const entry of result) {
    assert.strictEqual(entry.bytesUnchanged, true);
    assert.strictEqual(entry.confirmation, null);
  }
  for (const entry of result.slice(0, 4)) {
    assert.strictEqual(entry.fallback, true);
    assert.deepStrictEqual(entry.loaded, {
      stages: [{ id: 'default-A', name: 'Default', category: 'todo', statuses: ['A'] }],
      commitmentStageIndex: 1, doneStageIndex: 1,
    });
  }
  assert.strictEqual(result[4].fallback, false);
  // The stored stage has no id, so the read carries `id: undefined`; the JSON copy leaves that key out.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(result[4].loaded)), {
    stages: [{ name: 'No id', category: 'done', statuses: ['A'] }],
    commitmentStageIndex: 0, doneStageIndex: 0,
  });
  assert.strictEqual(result[5].fallback, false);
  assert.deepStrictEqual(result[5].loaded, {
    stages: [{ id: 42, name: 'Legacy keys', category: 'active', statuses: [42, {}] }],
    commitmentStageIndex: 0, doneStageIndex: 1,
  });
  assert.deepStrictEqual(result[5].categories, { '42': 'active', '[object Object]': 'active' });
  assert.strictEqual(result[5].objectIndex, 0);

  const settingsCases = [
    { statusCategoriesById: { constructor: 'active' } },
    { statusCategoriesById: { constructor: 'active' }, statusIdNames: null },
    { statusIdNames: { constructor: 'Named' } },
    { statusIdNames: { constructor: 'Named' }, statusCategoriesById: null },
  ];
  const overrideBytes = settingsCases.map(settings => {
    page.prepareSnapshotSettings(settings);
    page.persistPendingWorkflowSettings();
    return localStorage.getItem(state.statusOverridesStorageKey);
  });
  assert.deepStrictEqual(overrideBytes, [
    '{"constructor":{"category":"active","name":""}}',
    '{"constructor":{"category":"active","name":""}}',
    '{"constructor":{"category":"","name":"Named"}}',
    '{"constructor":{"category":"","name":"Named"}}',
  ]);

  const name = { label: 'Stored name' };
  const category = { phase: 'Stored category' };
  state.liveBoardConfig = null;
  state.githubProject = null;
  state.githubRepository = null;
  state.rows = [];
  // A deliberately bare detected status with no counts; this case seeds only its id and stored name.
  state.detectedStatusIds = [{ id: 'A', name }];
  state.statusIdNames = { A: name };
  page.seedWorkflowDefinition({ A: 'active' }, { A: category }, true);
  const seeded = structuredClone({
    stages: state.workflowDefinition.stages,
    categories: page.deriveStatusCategoriesFromStages(state.workflowDefinition),
    name: page.resolveStatusDisplayName('A'),
  });
  assert.deepStrictEqual(seeded, {
    stages: [{ id: 'stage_A', name: { label: 'Stored name' }, category: { phase: 'Stored category' }, statuses: ['A'] }],
    categories: { A: { phase: 'Stored category' } },
    name: { label: 'Stored name' },
  });
});

// Stage-column drag-to-reorder: the pure op defMoveStageToIndex — a value oracle, proven BYTE-IDENTICAL to a
// sequence of defReorderStage ±1 steps so the drag and the keyboard buttons can never diverge, with a RETIRED
// stage interleaved to prove hidden stages are preserved in place.

// A 5-stage definition with a RETIRED stage (stage_R) interleaved between B and C in
// the definition but NOT in the visible sequence — the case the buttons handle by
// preserving R in place, which the index-move must match exactly.
const sampleWithRetired = () => ({
  stages: [
    { id: 'stage_A', name: 'A', category: 'todo', statuses: ['A'] },
    { id: 'stage_B', name: 'B', category: 'active', statuses: ['B'] },
    { id: 'stage_R', name: 'R', category: 'active', statuses: ['R'] },  // retired/hidden
    { id: 'stage_C', name: 'C', category: 'active', statuses: ['C'] },
    { id: 'stage_D', name: 'D', category: 'done', statuses: ['D'] },
  ],
  commitmentStageIndex: 1,
  doneStageIndex: 4,
});

const stageIds = (def) => structuredClone(def.stages.map((s) => s.id));

// existing behaviour
describe('defMoveStageToIndex (pure)', () => {
  const VISIBLE = ['stage_A', 'stage_B', 'stage_C', 'stage_D'];   // R excluded (retired)

  test('moves a stage to an absolute visible index, preserving an interleaved retired stage (≡ button steps)', () => {
    const { defMoveStageToIndex, defReorderStage } = loadUploadedPage(null);
    const def = sampleWithRetired();
    // Move A (visible idx 0) to visible idx 2 — i.e. "after C".
    const viaIndex = defMoveStageToIndex(def, 'stage_A', 2, VISIBLE);
    // The equivalent two arrow-button steps, each with the visible order AS IT STANDS at that step.
    let manual = defReorderStage(def, 'stage_A', 1, ['stage_A', 'stage_B', 'stage_C', 'stage_D']);
    manual = defReorderStage(manual, 'stage_A', 1, ['stage_B', 'stage_A', 'stage_C', 'stage_D']);

    // R stays between B and C (preserved in place); A lands after C.
    assert.deepStrictEqual(stageIds(viaIndex), ['stage_B', 'stage_R', 'stage_C', 'stage_A', 'stage_D']);
    assert.deepStrictEqual(stageIds(viaIndex), stageIds(manual));                  // identical to the buttons
    assert.deepStrictEqual(stageIds(def), ['stage_A', 'stage_B', 'stage_R', 'stage_C', 'stage_D']);   // purity
  });

  test('moves backward, clamps past the ends, and no-ops on the same index', () => {
    const { defMoveStageToIndex } = loadUploadedPage(null);
    const def = sampleWithRetired();
    const back = defMoveStageToIndex(def, 'stage_D', 0, VISIBLE);     // D → first visible
    const clampHigh = defMoveStageToIndex(def, 'stage_A', 99, VISIBLE); // beyond end → last visible
    const same = defMoveStageToIndex(def, 'stage_B', 1, VISIBLE);      // already at visible idx 1

    assert.deepStrictEqual(stageIds(back), ['stage_D', 'stage_A', 'stage_B', 'stage_R', 'stage_C']);
    assert.deepStrictEqual(stageIds(clampHigh), ['stage_B', 'stage_R', 'stage_C', 'stage_D', 'stage_A']);
    assert.deepStrictEqual(stageIds(same), ['stage_A', 'stage_B', 'stage_R', 'stage_C', 'stage_D']);  // unchanged
  });
});
