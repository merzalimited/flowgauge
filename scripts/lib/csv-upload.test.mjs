import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadPage } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

// File reading, date parsing, localized exports and the Jira "Status Transition" import, read from the shipped
// functions and `state` after an upload through the page's own CSV path. Results cross the vm boundary, so an
// object or array is cloned into this realm before it is compared. A refused upload throws.

const uploadFixture = (name) => loadUploadedPage(readFileSync(`fixtures/${name}`, 'utf8'), name);

// DATE OVERFLOW & 2-DIGIT-YEAR PARSING.
//
// Date-parsing honesty boundaries: components in 02f-date-calculations.js, Dates in 04-csv-parsing.js:
//   1. Overflow rollover — the numeric-slash / ISO-space / EU-dashed / month-name parsers
//      built `new Date(y, mon, day, …)`, which SILENTLY normalises an overflowing day
//      ("02/31/2025" → 3 Mar) into a plausible WRONG date instead of dropping it. The fix
//      round-trips the y/m/d back out (_mkLocalDate) AND returns that result directly,
//      including null, so the last-ditch native `new Date(s)` fallback can't re-roll
//      the same string back to 3 Mar (V8 happily normalises "02/31/2025").
//   2. 2-digit-year numeric slash — NUMERIC_SLASH_DATE_RE required a 4-digit year, so
//      "13/6/25" matched no structured parser (no M/d⇄d/M vote, no day-first support) and
//      fell to the unreliable native parse. The year group is now \d{2,4} + _twoDigitYear.
//   3. Date-only month-name — the dd/MMM and MMM/dd parsers REQUIRED a time component, so a
//      date-only "28/Oct/21" fell to native. The time is now optional.
//   4. 3-digit-year token — the year group is \d{2,4}, but _twoDigitYear(+m[3]) only
//      re-mapped values < 100; a 3-digit token like "28/Oct/202" (a truncated/corrupt cell)
//      passed straight through as literal year 202 and round-tripped cleanly through
//      _mkLocalDate, so parseJiraDate returned a real year-0202 Date instead of dropping it —
//      a silent ~666,000-day lead time. _normYear now decides on the RAW matched string's
//      length (2 → +2000, 4 → as-is, anything else → null → DATE_OVERFLOW).
//
// Mutation guards (each must turn a green assertion red if reverted):
//   * Let failed local construction continue to native fallback → overflow cases re-roll
//     to 3 Mar, so the overflow → null assertions (scripts/lib/date-calculations.test.mjs) fail.
//   * Revert NUMERIC_SLASH_DATE_RE year to \d{4} → "13/6/25" goes null/native, failing the
//     2-digit-year assertions.
//   * Re-require the time component in the month-name parsers → "28/Oct/21" goes null/native.
//   * Revert _normYear to _twoDigitYear (numeric-only, no length check) → the 3-digit-year row
//     survives with a ~666,000-day lead time instead of being dropped.

// These cases run west of UTC.
function inLosAngeles(run) {
  const zone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles'; // UTC-7/8
  try {
    run();
  } finally {
    process.env.TZ = zone;
  }
}

// existing behaviour
describe('Date overflow → honest null (no silent rollover)', () => {
  test('a 3-digit-year Created cell ("28/Oct/202") drops the row, not a ~666,000-day lead time', () => {
    inLosAngeles(() => {
      const csv = [
        'Summary,Issue key,Issue id,Issue Type,Status,Project key,Project name,Priority,Resolution,Assignee,Reporter,Created,Updated,Resolved,Labels,Status Category,Status Category Changed,Custom field (Story Points)',
        'Item Good,TEST-1,1,Story,Done,TEST,Test Project,Medium,Done,Person 1,Person 1,01/Jan/25 9:00 AM,05/Jan/25 9:00 AM,05/Jan/25 9:00 AM,,Done,05/Jan/25 9:00 AM,',
        // Created is a truncated/corrupt cell: a 3-digit year token, not Jira's 2- or 4-digit shape.
        'Item Bad,TEST-2,2,Story,Done,TEST,Test Project,Medium,Done,Person 1,Person 1,28/Oct/202,05/Nov/25 9:00 AM,05/Nov/25 9:00 AM,,Done,05/Nov/25 9:00 AM,',
      ].join('\n');
      const { state, getLeadTimeSeries } = loadUploadedPage(csv, 'three-digit-year.csv');

      const bad = state.filtered.find((row) => row.key === 'TEST-2');
      const keys = structuredClone(getLeadTimeSeries(state.filtered).series.map((s) => s.row.key));

      // The corrupt token must not parse to a Date at all.
      assert.strictEqual(bad ? bad.created : 'MISSING_ROW', null);
      // Control: the pipeline genuinely parsed the good row (not a vacuous zero-row upload).
      assert.ok(keys.includes('TEST-1'));
      // The defect: reverting the fix lets "28/Oct/202" survive as literal year 202, so
      // TEST-2 would show up here with a ~666,000-day lead time instead of being dropped.
      assert.ok(!keys.includes('TEST-2'));
    });
  });
});

// ── [15] Date-only ISO parses at LOCAL midnight, not UTC ──────────────────────
// "2025-10-28" with no time fell through to new Date(s), which per ECMA-262 treats a
// date-only ISO string as UTC midnight — rolling the calendar day back one west of UTC.
// existing behaviour
describe('[15] date-only ISO anchors at local midnight', () => {
  test('parseJiraDate("2025-10-28") keeps day 28 (not 27 via UTC midnight)', () => {
    inLosAngeles(() => {
      const { parseJiraDate } = loadUploadedPage(null);
      const d = parseJiraDate('2025-10-28');
      // An offset-bearing ISO must STILL be treated as its instant (regression guard).
      const inst = parseJiraDate('2025-10-28T00:00:00.000Z');
      // Buggy UTC-midnight parse → Oct 27, 17:00 PDT.
      assert.deepStrictEqual(
        { y: d.getFullYear(), mo: d.getMonth(), day: d.getDate(), h: d.getHours(), instOk: !isNaN(inst.getTime()) },
        { y: 2025, mo: 9, day: 28, h: 0, instOk: true },
      );
    });
  });
});

// parseJiraDate had a single numeric-slash parser hard-coded to month-first (M/d).
// Correct for the live connector (always US), but it also runs on manually-uploaded
// snapshots, so a day-first (EU) Jira export was silently misparsed — days ≤12 read a
// month off ("05/06" → 6 May instead of 5 Jun), days >12 dropped the whole row
// ("13/01" → month 13 → unparseable). A lone slash date is genuinely ambiguous, but a
// whole column usually isn't: detectSlashDateOrder votes across the dataset (any first
// field >12 ⇒ day-first; any second field >12 ⇒ month-first), defaulting to US when
// there's no signal, and parseJiraDate reads the result from state.slashDateOrder.
//
// Mutation-proof: hard-code state.slashDateOrder back to 'mdy' in the parser → the
// day-first parse + e2e assertions fail; make detectSlashDateOrder always 'mdy' → the
// detection + e2e assertions fail.

// existing behaviour
describe('Numeric slash dates — per-dataset M/d vs d/M auto-detect', () => {
  // Uploads the CSV and reads the detected order with the two rows' Created dates.
  const readOrder = (csv, fileName) => {
    const { state } = loadUploadedPage(csv, fileName);
    const byKey = {};
    state.rows.forEach((row) => { byKey[row.key] = row; });
    const d1 = byKey['PROJ-1'].created, d2 = byKey['PROJ-2'].created;
    return {
      order: state.slashDateOrder, detection: state.slashDateDetection, n: state.rows.length,
      d1: { mo: d1.getMonth(), day: d1.getDate() },
      d2: { mo: d2.getMonth(), day: d2.getDate() },
    };
  };

  test('parseJiraDate honours state.slashDateOrder for numeric-slash dates', () => {
    const { state, parseJiraDate } = loadUploadedPage(null);
    const parse = (s, order) => {
      state.slashDateOrder = order;
      const d = parseJiraDate(s);
      return d ? { mo: d.getMonth(), day: d.getDate(), y: d.getFullYear() } : null;
    };
    assert.deepStrictEqual(parse('05/06/2025 14:30', 'mdy'), { mo: 4, day: 6, y: 2025 });   // May 6 (month-first)
    assert.deepStrictEqual(parse('05/06/2025 14:30', 'dmy'), { mo: 5, day: 5, y: 2025 });   // Jun 5 (day-first)
    assert.deepStrictEqual(parse('13/01/2025 14:30', 'dmy'), { mo: 0, day: 13, y: 2025 });  // Jan 13 (day-first)
    assert.strictEqual(parse('13/01/2025 14:30', 'mdy'), null);                             // day>12 under month-first → unparseable (the old drop)
  });

  test('end-to-end: a DATE-ONLY day-first CSV auto-detects dmy and keeps day>12 rows', () => {
    const csv = [
      'Issue key,Issue Type,Status,Status Category,Created,Resolved',
      'PROJ-1,Story,Done,Done,13/01/2025,20/01/2025',     // date-only, no time
      'PROJ-2,Story,In Progress,In Progress,05/06/2025,',
    ].join('\n');
    const r = readOrder(csv, 'eu-dateonly.csv');
    assert.strictEqual(r.detection, 'dmy');
    assert.strictEqual(r.order, 'dmy');
    assert.strictEqual(r.n, 2);                                 // the day>12 date-only row survived (was dropped before)
    assert.deepStrictEqual(r.d1, { mo: 0, day: 13 });           // 13 Jan
    assert.deepStrictEqual(r.d2, { mo: 5, day: 5 });            // 5 Jun, not 6 May
  });

  test('end-to-end: a day-first CSV auto-detects dmy and stops dropping day>12 rows', () => {
    const csv = [
      'Issue key,Issue Type,Status,Status Category,Created,Resolved',
      'PROJ-1,Story,Done,Done,13/01/2025 09:00,20/01/2025 09:00',
      'PROJ-2,Story,In Progress,In Progress,05/06/2025 14:30,',
    ].join('\n');
    const r = readOrder(csv, 'eu.csv');
    assert.strictEqual(r.detection, 'dmy');
    assert.strictEqual(r.order, 'dmy');
    assert.strictEqual(r.n, 2);                                 // the day>12 row survived (was dropped before)
    assert.deepStrictEqual(r.d1, { mo: 0, day: 13 });           // 13 Jan
    assert.deepStrictEqual(r.d2, { mo: 5, day: 5 });            // 5 Jun, not 6 May
  });
});

// Completion anchored on the FIRST entry into a Done-category status, from the
// timeline (ActionableAgile / JiraMetrics first_time_in_or_right_of_column('Done')).
// This OVERRIDES Jira's Resolved field (which can lag the real Done-entry) and the
// last-category-move SCC (which mis-dates a board with several Done statuses or a
// post-done edit). Three layers, each mutation-proof:
//   1. the pure helper in scripts/lib/completion-reopen.test.mjs,
//   2. computeFlowFromTransitions exposing completedMs (= the `end` it was capped at),
//   3. the real upload path: getCompletionDate / leadTime / the completed cohort all
//      bucket on first-Done-entry, overriding a later Resolved and post-done transitions.
// Snapshot / [CHART] imports (no row.flow) are unaffected — see the getCompletionDate
// cases in scripts/lib/anonymised-boards.test.mjs.
// existing behaviour
describe('first-entry-into-Done completion anchor', () => {
  test('end-to-end: completion overrides a later Resolved AND ignores post-done transitions', () => {
    // Two done issues, both entering Done on Jan10:
    //  OVERRIDE-1 — Resolved is Jan20 (later); first-Done must win.
    //  REOPEN-1   — no Resolved; reopened then re-done Jan15; first entry (Jan10) must win.
    // Dates include day>12 (15, 20) so date-format detection locks month-first.
    const H = 'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,Status Transition.authorEmail,Status Transition.date,Status Transition.from,Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';
    const rows = [
      `OVERRIDE-1,Done,Done,"o2,o1",Alex,,1/2/2025 9:00:00,To Do,o1,In Progress,,Done,1/20/2025 9:00:00,1/1/2025 9:00:00`,
      `OVERRIDE-1,Done,Done,"o2,o1",Alex,,1/10/2025 9:00:00,In Progress,o2,Done,,Done,1/20/2025 9:00:00,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/2/2025 9:00:00,To Do,r1,In Progress,,Done,,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/10/2025 9:00:00,In Progress,r2,Done,,Done,,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/12/2025 9:00:00,Done,r3,In Progress,,Done,,1/1/2025 9:00:00`,
      `REOPEN-1,Done,Done,"r4,r3,r2,r1",Alex,,1/15/2025 9:00:00,In Progress,r4,Done,,Done,,1/1/2025 9:00:00`,
    ];
    const csv = [H, ...rows].join('\n');
    const { state, parseJiraDate, getCompleted, getCompletionDate } = loadUploadedPage(csv, 'firstdone.csv');

    const ov = state.rows.find((x) => x.key === 'OVERRIDE-1');
    const re = state.rows.find((x) => x.key === 'REOPEN-1');
    const jan10 = +parseJiraDate('1/10/2025 9:00:00');
    const jan15 = +parseJiraDate('1/15/2025 9:00:00');
    const jan20 = +parseJiraDate('1/20/2025 9:00:00');

    assert.strictEqual(state.inputFormat, 'transitions');
    // OVERRIDE-1: first Done (Jan10) wins over the later Resolved (Jan20).
    assert.strictEqual(+getCompletionDate(ov), jan10);
    assert.notStrictEqual(+getCompletionDate(ov), jan20);
    assert.strictEqual(ov.flow.completedMs, jan10);
    closeTo(ov.leadTime, 9, 5);  // Jan1 → Jan10
    // REOPEN-1: FIRST Done entry (Jan10), not the last transition (Jan15).
    assert.strictEqual(+getCompletionDate(re), jan10);
    assert.notStrictEqual(+getCompletionDate(re), jan15);
    closeTo(re.leadTime, 9, 5);
    // The completed cohort (which throughput / Monte Carlo bucket on) sees Jan10 for both.
    const byKey = Object.fromEntries(getCompleted(state.rows).map((x) => [x.key, +getCompletionDate(x)]));
    assert.strictEqual(byKey['OVERRIDE-1'], jan10);
    assert.strictEqual(byKey['REOPEN-1'], jan10);
  });
});

// CSV LOCALIZATION: localized cancelled-status names, the date-parse advisory on month
// names the parser cannot read, and the degenerate "all-active" transitions board.
const advisoryIds = (page) => structuredClone(page.getActiveAdvisories().map((a) => a.id));

// ── localized cancelled-status names ─────────────────────────────────────
// Localized names are caught by isCancelledStatusName, so a German "Abgebrochen" is
// abandoned/!completed instead of leaking into Done.
// existing behaviour
describe('localized cancelled tokens', () => {
  test('wiring: localized cancelled rows are abandoned and NOT completed (leak closed)', () => {
    const { state, isAbandoned, isCompleted, isCancelled, getCompleted } = uploadFixture('jira_localized_cancelled.csv');
    const by = {};
    for (const r of state.rows) by[r.key] = { ab: isAbandoned(r), done: isCompleted(r), canc: isCancelled(r) };
    const abandonedCount = state.rows.filter((r) => isAbandoned(r)).length;
    const completedKeys = structuredClone(getCompleted(state.rows).map((r) => r.key).sort());
    // The six localized-cancelled statuses (LOC-1..LOC-6) are abandoned, not delivered.
    for (const k of ['LOC-1', 'LOC-2', 'LOC-3', 'LOC-4', 'LOC-5', 'LOC-6']) {
      assert.strictEqual(by[k].ab, true, `${k} abandoned`);
      assert.strictEqual(by[k].done, false, `${k} not completed`);
    }
    assert.strictEqual(abandonedCount, 6);
    // The genuine Done row counts as delivered; cancelled ones never do.
    assert.strictEqual(by['LOC-7'].done, true);
    assert.deepStrictEqual(completedKeys, ['LOC-7']);
  });
});

// ── advisory — date-parse honesty gate ─────────────────────────────────────
// existing behaviour
describe('date-parse advisory (detectUnparseableDates)', () => {
  test('suppressed: a fully-localized-header export shows header-recognition, not date-parse', () => {
    const reg = advisoryIds(uploadFixture('jira_localized_headers.csv'));
    assert.ok(reg.includes('header-recognition'));
    assert.ok(!reg.includes('date-parse'));
  });
});

// ── degenerate "all-active" board escalation ─────────────────────────────
// A transitions import with no Done category inferred, yet items finishing, escalates
// the existing board-disclosure banner.
// existing behaviour
describe('degenerate all-active escalation', () => {
  test('pure detectDegenerateActiveBoard: fires only when no Done + items finishing + a real board', () => {
    const { state, detectDegenerateActiveBoard } = loadUploadedPage(null);
    const detect = () => structuredClone(detectDegenerateActiveBoard());
    const setup = (rows, detected, fmt = 'transitions') => {
      state.inputFormat = fmt;
      state.statusCategoriesById = {};
      state.rows = rows;
      state.detectedStatusIds = detected;
      return detect();
    };
    const det = [{ id: 'In Bearbeitung', name: 'In Bearbeitung', count: 1 }, { id: 'Erledigt', name: 'Erledigt', count: 2 }];
    const finishing = [
      { key: 'A', status: 'In Bearbeitung', statusCategory: '', resolved: null, resolution: '' },
      { key: 'B', status: 'Erledigt', statusCategory: '', resolved: new Date('2025-10-10'), resolution: 'Fertig' },
      { key: 'C', status: 'Erledigt', statusCategory: '', resolved: new Date('2025-10-11'), resolution: 'Fertig' },
    ];
    const fires = setup(finishing, det);
    // a Done category exists (override resolves Erledigt→done) → not degenerate
    const hasDone = (() => { setup(finishing, det); state.statusCategoriesById = { Erledigt: 'done', 'In Bearbeitung': 'active' }; return detect(); })();
    // nothing finishing → don't claim a missing Done
    const noneFinishing = setup(finishing.map((r) => ({ ...r, resolved: null, resolution: '' })), det);
    // only one occupied status → not a real board
    const oneStatus = setup(finishing, [{ id: 'Erledigt', name: 'Erledigt', count: 2 }]);
    // a numeric-id/TiS snapshot (keyedByName false) stays out of scope (overrides don't reach effectiveStatusCategory there)
    const snapshot = setup(finishing, det, 'snapshot');
    // a NAME-keyed snapshot (keyedByName true) DOES reach effectiveStatusCategory
    // via the statusCategoriesKeyedByName branch (05-filtering.js), so the
    // "Open Review setup" advice genuinely applies there — must fire, not stay excluded.
    const nameKeyedSnapshot = (() => {
      state.statusCategoriesKeyedByName = true;
      try { return setup(finishing, det, 'snapshot'); }
      finally { state.statusCategoriesKeyedByName = false; }
    })();

    assert.notStrictEqual(fires, null);
    assert.strictEqual(fires.occupied, 2);
    assert.strictEqual(hasDone, null);
    assert.strictEqual(noneFinishing, null);
    assert.strictEqual(oneStatus, null);
    assert.strictEqual(snapshot, null);
    assert.notStrictEqual(nameKeyedSnapshot, null);
    assert.strictEqual(nameKeyedSnapshot.occupied, 2);
  });

  test('false-positive guard: a normal English transitions board does NOT escalate', () => {
    const board = uploadFixture('jira_transitions.csv');
    const { getActiveAdvisories } = board;
    // A top-level `const` of the page is not a property of the context. `loadPage` given the uploaded context
    // reads the name from that same page.
    const { computeDegenerateActiveAdvisory } = loadPage('', ['computeDegenerateActiveAdvisory'], board).page;
    assert.strictEqual(!!computeDegenerateActiveAdvisory(), false);
    // board-disclosure (if shown) carries the neutral label, never the degenerate one.
    const disc = getActiveAdvisories().find((a) => a.id === 'board-disclosure');
    if (disc) assert.ok(!disc.label.includes('No Done category recognised'));
  });
});

// The Jira Cloud for Sheets "Status Transition" import
// (docs/SPEC-jira-data-capture.md; docs/METRICS.md#metric-definitions), through the real upload path:
// CSV → detectInputFormat → buildTransitionRows → per-issue computeFlowFromTransitions
// → getCycleTime/getActiveTime precedence → Cycle/Wait/Active/Flow-Efficiency.
//
// The fixture is an export without [CHART] Time in Status. Expected values are deterministic
// (all timestamps at 09:00:00, so day spans are exact integers):
//   TEAM-1  To Do→In Progress(Jan2)→Done(Jan11)            cycle 9, touch 9, FE 1.0
//   TEAM-2  +parked back to To Do Jan4–Jan6 mid-flight      cycle 9, touch 7, FE 7/9, decommit 1
//   TEAM-3  backlog, zero transitions                       not completed, no cycle
//   TEAM-4  To Do→In Progress(Jan6), still WIP              committed, no cycle, age>0
//   TEAM-5  To Do→In Progress(Jan3)→Done(Jan6)             cycle 3, touch 3
//   TEAM-8  To Do→In Progress(Jan2)→In Review(Jan4)→Done(Jan9)   cycle 7; touch 7 by DEFAULT
//                   ('In Review' name-falls-back to active). 'In Review' is never a CURRENT status, so it
//                   exercises the seenStatus(from/to) intermediate-status detection.

// One upload for the tests that only read it. A test that changes anything on `state` uploads its own.
let sharedTransitions;
const transitions = () => sharedTransitions ??= uploadFixture('jira_transitions.csv');

// existing behaviour
describe('Transition-export import (end-to-end) — shared read-only load', () => {
  test('detects the format and builds one row per issue', () => {
    const { state } = transitions();
    assert.strictEqual(state.inputFormat, 'transitions');
    assert.strictEqual(state.rows.length, 8);
    // TEAM-2's four change-rows must collapse into one issue carrying 4 transitions.
    assert.strictEqual(state.rows.find((r) => r.key === 'TEAM-2').transitions.length, 4);
    // TEAM-3 is a single zero-transition backlog row.
    assert.strictEqual(state.rows.find((r) => r.key === 'TEAM-3').transitions.length, 0);
  });

  test('Cycle / Touch compute from the timeline for completed items', () => {
    const { state, getCycleTime, getActiveTime } = transitions();
    const by = (k) => state.rows.find((r) => r.key === k);
    closeTo(getCycleTime(by('TEAM-1')), 9, 5);
    closeTo(getActiveTime(by('TEAM-1')), 9, 5);
    closeTo(getCycleTime(by('TEAM-2')), 9, 5);   // CANON: continuous clock incl. the 2-day park
    closeTo(getActiveTime(by('TEAM-2')), 7, 5);  // active dwell only (2 + 5 days)
    closeTo(getCycleTime(by('TEAM-5')), 3, 5);
    closeTo(getActiveTime(by('TEAM-5')), 3, 5);
    // Backlog + WIP have no Cycle Time (not resolved / not committed-and-done).
    assert.strictEqual(getCycleTime(by('TEAM-3')), null);  // backlog, never committed
    assert.strictEqual(getCycleTime(by('TEAM-4')), null);  // WIP, not resolved
  });

  test('WIP item: committed, no cycle yet, age accrues from commitment', () => {
    const { flow } = transitions().state.rows.find((x) => x.key === 'TEAM-4');
    assert.strictEqual(flow.resolved, false);
    assert.strictEqual(flow.committed, true);
    assert.strictEqual(flow.cycleDays, null);
    assert.ok(flow.ageDays > 0);
  });

  test('row.timeInStatus is populated from the timeline (seam unification for all TiS consumers)', () => {
    // The transition path must not leave row.timeInStatus = {} with the per-status
    // dwell only on row.flow.timeInStatus — every consumer that reads
    // row.timeInStatus directly (the item-detail "Time in status" breakdown, the
    // Cycle card's exclude-unworked toggle, the no-To-Do guard) would silently see nothing.
    // normalizeRows mirrors the engine's dwell onto row.timeInStatus. Pin that the
    // two stores agree and the keys are the status NAMES (TEAM-8's workflow), so the
    // name-keyed state.statusCategoriesById / statusIdNames resolve them.
    const { state } = transitions();
    const r = state.rows.find((x) => x.key === 'TEAM-8');
    const days = (ms) => ms / 86400000;
    const tisKeys = structuredClone(Object.keys(r.timeInStatus).sort());
    // backlog row (zero transitions) still gets its single current-status interval
    const backlogKeys = structuredClone(Object.keys(state.rows.find((x) => x.key === 'TEAM-3').timeInStatus));
    // TEAM-8: To Do(Jan1→Jan2)=1d, In Progress(Jan2→Jan4)=2d, In Review(Jan4→Jan9)=5d; Done dwell ~0.
    // Concrete per-status values (not a self-comparison) prove the populated map carries the REAL
    // timeline dwell — a revert leaves {} and every dwell assertion below reads 0 and fails.
    for (const status of ['In Progress', 'In Review', 'To Do']) assert.ok(tisKeys.includes(status), status);
    closeTo(days(r.timeInStatus['To Do'] || 0), 1, 5);
    closeTo(days(r.timeInStatus['In Progress'] || 0), 2, 5);
    closeTo(days(r.timeInStatus['In Review'] || 0), 5, 5);
    assert.strictEqual(r.timeInStatus === r.flow.timeInStatus, true);  // row.timeInStatus IS the engine's dwell map — single source of truth
    assert.ok(backlogKeys.includes('To Do'));  // zero-transition row still carries its current-status span
  });

  test('Cycle card "exclude unworked" toggle does NOT blank the series on a transition import', () => {
    // hasPostCommitmentTimeInStatus reads row.timeInStatus; were it {} for
    // every transition row, toggling "exclude unworked" would filter the ENTIRE Cycle
    // series to empty and the card would show a blank chart + a false "N unworked items
    // excluded (no time recorded in any active-category status)" footnote — a lie,
    // since the timeline clearly records active dwell. Mutation proof: revert the
    // `r.timeInStatus = r.flow.timeInStatus` population → excluded.series is empty and
    // these assertions fail.
    const { state, getCycleTimeSeries, hasPostCommitmentTimeInStatus } = transitions();
    const base = getCycleTimeSeries();                       // toggle OFF
    const excluded = getCycleTimeSeries({ excludeUnworked: true }); // toggle ON
    const team1 = state.rows.find((r) => r.key === 'TEAM-1');
    assert.ok(base.computableCount > 0);
    assert.strictEqual(hasPostCommitmentTimeInStatus(team1), true);  // a committed+resolved item is NOT "unworked"
    // Every committed transition item has post-commitment dwell, so the toggle drops
    // none of them — the series is unchanged, not emptied.
    assert.strictEqual(excluded.series.length, base.computableCount);
    assert.strictEqual(excluded.unworkedExcluded, 0);
  });

  test('intermediate (from/to-only) status is surfaced for categorisation', () => {
    // 'In Review' is only ever a transition from/to (TEAM-8), never any issue's
    // current Status — it must still be detected (seenStatus(from/to) augmentation)
    // so the user can categorise it. Removing that augmentation makes this fail.
    const { state } = transitions();
    assert.strictEqual(state.detectedStatusIds.some((s) => s.id === 'In Review'), true);
    assert.strictEqual(state.rows.some((r) => r.status === 'In Review'), false);
    assert.strictEqual(state.statusCategoriesById['In Review'], 'active');   // name fallback does not know it is a wait state
  });
});

// existing behaviour
describe('Transition-export import (end-to-end) — isolated mutations', () => {
  test('relocation guard: a pending override reaches row.flow through the full normalize sequence', () => {
    const { state, normalizeRows, getActiveTime } = uploadFixture('jira_transitions.csv');

    // Injects the override via the STORAGE path (pendingStatusOverrides →
    // scopeAndLoadWorkflowStorage), not preferredDef — proving the value threads
    // detectAndInferStatusCategories() → scopeAndLoadWorkflowStorage() →
    // seedWorkflowDefinition() → computeTransitionFlow() in that order. A
    // reordered/broken relocation (e.g. computeTransitionFlow reading
    // statusCategoriesById before seedWorkflowDefinition derives it) leaves
    // 'In Review' at its default 'active' category and this fails.
    state.pendingStatusOverrides = { 'In Review': { category: 'wait' } };
    normalizeRows();
    const r = state.rows.find((x) => x.key === 'TEAM-8');
    assert.strictEqual(state.statusCategoriesById['In Review'], 'wait');
    closeTo(getActiveTime(r), 2, 5);
    closeTo(r.flow.flowEfficiency, 2 / 7, 5);
  });
});

// existing behaviour
describe('Transition import', () => {
  test('Lead-Time fallback flag is shared across both build paths (dedupe drift guard)', () => {
    // computeLeadTime() is shared by both build paths. If a future edit
    // drifts the SCC-fallback branch on ONE path, Lead Time silently corrupts on
    // the other format. Pin it on the transition path against the main fixture:
    // TEAM-4 has blank Resolved + a Status Category Changed date (fallback=true),
    // TEAM-1 has a real Resolved (fallback=false).
    const { state } = transitions();
    const by = (k) => state.rows.find((r) => r.key === k);
    const t1 = by('TEAM-1'), t4 = by('TEAM-4');
    assert.strictEqual(t1.leadTimeEndIsFallback, false);
    closeTo(t1.leadTime, 10, 5);   // Resolved Jan11 − Created Jan1
    assert.strictEqual(t4.leadTimeEndIsFallback, true);   // no Resolved → SCC fallback
    closeTo(t4.leadTime, 1, 5);    // SCC Jan6 − Created Jan5
  });
});

// Edge cases of the transition import, on a purpose-built fixture. Each test is
// mutation-proven (reintroduce the bug → it fails). None of them changes `state`, so
// they share one upload.
let sharedEdge;
const edge = () => sharedEdge ??= uploadFixture('jira_transitions_edge.csv');

// existing behaviour
describe('Transition import — edge-fixture shared load', () => {
  test('Done item missing both end dates is rescued into the completed cohort with a real Cycle Time', () => {
    const { state, getCycleTime, getCompleted } = edge();
    const done1 = state.rows.find((r) => r.key === 'DONE-1');
    const completedKeys = getCompleted(state.rows).map((r) => r.key);
    // Both dates were blank in the export; we synthesise the done-time from the
    // LAST transition (Jan11) and write it to the cohort-visible field. Commitment
    // is the In Progress entry (Jan2). Without the fix, getCycleTime is null and
    // DONE-1 is absent from getCompleted (the bug this guards).
    closeTo(getCycleTime(done1), 9, 5);
    assert.strictEqual(done1.flow.resolved, true);
    assert.strictEqual(completedKeys.includes('DONE-1'), true);
    assert.strictEqual(!!done1.statusCategoryChanged, true);   // statusCategoryChanged was written
    closeTo(done1.leadTime, 10, 5);     // leadTime recomputed off the synthesised date
    assert.strictEqual(done1.leadTimeEndIsFallback, true);
  });

  test('Done item with no dates AND no transitions stays honestly out of the cohort (no fabricated date)', () => {
    const { state, getCycleTime, getCompleted } = edge();
    const done2 = state.rows.find((r) => r.key === 'DONE-2');
    // No transition timestamp to borrow → we do NOT fabricate a done-date. The
    // item is incomputable (honest), not silently mis-bucketed.
    assert.strictEqual(getCycleTime(done2), null);
    assert.strictEqual(done2.flow.resolved, false);
    assert.strictEqual(getCompleted(state.rows).map((r) => r.key).includes('DONE-2'), false);
    assert.strictEqual(!!done2.statusCategoryChanged, false);
  });

  test('abandoned (Won’t Do) item: excluded from the completed cohort yet still gets a cycle', () => {
    const { state, isAbandoned, getCompleted } = edge();
    const ab = state.rows.find((r) => r.key === 'ABANDON-1');
    // Documents the isDone-vs-isAbandoned interaction: isDone (resolution set) so
    // the engine gives it a cycle, but isAbandoned excludes it from the delivered cohort.
    assert.strictEqual(isAbandoned(ab), true);
    assert.strictEqual(getCompleted(state.rows).map((r) => r.key).includes('ABANDON-1'), false);
    assert.strictEqual(ab.flow.resolved, true);
    closeTo(ab.flow.cycleDays, 4, 5);      // commitment Jan2 → done Jan6
  });

  test('the WIP-fallback synthesis is scoped to non-abandoned items', () => {
    const { state, isAbandoned, getCompleted } = edge();
    const ab2 = state.rows.find((r) => r.key === 'ABANDON-2');
    // ABANDON-2 is Won't Do with BOTH end-dates blank + transitions present. The
    // synthesis must NOT fire (it's never in the completed cohort, so stamping a
    // done-date would only perturb abandonment-chart bucketing — out of remit).
    // Dropping the `&& !isAbandoned(r)` guard makes sccSynthesised true → fails.
    assert.strictEqual(isAbandoned(ab2), true);
    assert.strictEqual(!!ab2.statusCategoryChanged, false);
    assert.strictEqual(ab2.flow.resolved, false);
    assert.strictEqual(getCompleted(state.rows).map((r) => r.key).includes('ABANDON-2'), false);
  });

  test('a parked-after-commit WIP item still ages by commitment (clock ticks regardless of current status)', () => {
    const { state, getCommitmentAge } = edge();
    const parked = state.rows.find((r) => r.key === 'PARKED-WIP');
    const active = state.rows.find((r) => r.key === 'ACTIVE-WIP');
    const now = new Date();
    const pa = getCommitmentAge(parked, now);
    const aa = getCommitmentAge(active, now);
    // Both commit at the To Do→In Progress transition (1/2/2025 09:00 local).
    const expected = (+now - new Date(2025, 0, 2, 9, 0, 0).getTime()) / 86400000;
    // PARKED-WIP committed (Jan 2) then parked BACK to To-Do (Jan 4). Under
    // commitment-age the clock keeps running: its age is commitment→now (the whole
    // span since Jan 2), NOT the 2-day active dwell — and includesLive stays true even
    // though it's currently in a todo-category status (no active-only gate).
    assert.strictEqual(state.statusCategoriesById[parked.status], 'todo');
    assert.strictEqual(pa.recorded, true);
    assert.strictEqual(pa.includesLive, true);
    assert.strictEqual(aa.includesLive, true);
    // Commitment age = now − commitmentTs (Jan 2), far exceeding the 2-day active dwell.
    closeTo(pa.days, expected, 0);
    assert.ok(pa.days > 100);
  });
});

// existing behaviour
test('buildItemDetailText emits a markdown summary with metric, band, and metadata', () => {
  const { buildItemDetailText } = loadUploadedPage(null);
  const row = {
    key: 'ABC-123',
    summary: 'Fix the widget',
    type: 'Story',
    status: 'Done',
    statusCategory: 'Done',
    priority: 'High',
    assignee: 'Maren Holt',
    created: new Date('2026-01-01'),
    resolved: new Date('2026-01-24'),
    labels: ['backend', 'api'],
    components: [],
    sprints: [],
  };
  const text = buildItemDetailText(row, 'Lead time', 23.4, 'past 85th percentile', { p50: 10, p85: 20, p95: 40 });

  assert.ok(text.includes('## ABC-123 — Fix the widget'));
  assert.ok(text.includes('Lead time: 23.4 days · past 85th percentile'));
  assert.ok(text.includes('Team distribution: 50th 10.0d · 85th 20.0d · 95th 40.0d'));
  assert.ok(text.includes('- Type: Story'));
  assert.ok(text.includes('- Assignee: Maren Holt'));
  assert.ok(text.includes('- Labels: backend, api'));
  // Empty components/sprints arrays should not emit their lines.
  assert.ok(!text.includes('Components:'));
  assert.ok(!text.includes('Sprints:'));
});

// A status-history row with no issue key builds no item, so a blank-key known bug is missing from every count.
// new behaviour
// Mutation proof: keep no record of blank-key rows → the balance reads 4, 4, 4 with no gap named.
test('A status-history CSV with a blank-key bug row withholds the backlog balance and names the missing key', () => {
  const now = Date.parse('2026-06-30T12:00:00Z');
  const header = 'Issue key,Issue Type,Status,Status Category,Assignee,Created,Resolved,Status Transition.date,Status Transition.from,Status Transition.to';
  const bug = (key, day, assignee) => `${key},Bug,To Do,To Do,${assignee},2026-05-0${day},,,,`;
  const bugs = [bug('B-1', 4, 'Person A'), bug('B-2', 5, 'Person A'), bug('B-3', 6, 'Person A'), bug('B-4', 7, 'Person B')];
  const story = [
    'S-1,Story,Done,Done,Person A,2026-05-01,2026-06-04,2026-06-02 09:00,To Do,In Progress',
    'S-1,Story,Done,Done,Person A,2026-05-01,2026-06-04,2026-06-04 09:00,In Progress,Done',
  ];
  const history = (...evidence) => [header, ...bugs, ...story, ...evidence].join('\n');
  const blankBug = bug('', 8, 'Person Z');
  const load = (...evidence) => loadUploadedPage(history(...evidence), 'history.csv', { now });

  const read = (page) => {
    page.state.dateRange = { from: new page.Date(2026, 5, 1), to: new page.Date(2026, 5, 7, 23, 59, 59, 999) };
    page.applyFilters();
    const flow = page.selectedBugFlow();
    const open = page.getOpenBugs();
    return {
      balance: [flow.openingStock, flow.peak, flow.closingStock],
      items: page.state.rows.length,
      open: open.length,
      gap: page.bugKeyGap(flow),
      openNote: page.bugRowNote(flow, open, true),
      closedNote: page.bugRowNote(flow, flow.closed),
    };
  };

  const page = load(blankBug);
  const { rawRows, columns } = page.state;
  const liveCommit = (rows) => page.commitDataset({
    rawRows: rows, columns, liveBoardConfig: null, githubProject: null, githubRepository: null, liveActive: true,
    csvParseErrors: [], currentCsvText: null, currentCsvName: 'Board (live)', fresh: true, view: null,
  }).ok;
  const readings = { everyOptionSelected: read(page) };
  page.state.filters.assignee = new Set(['Person A']);
  readings.narrowed = read(page);
  page.state.filters.assignee = new Set();
  readings.emptied = read(page);
  page.restoreSnapshotFilters({ filters: { assignee: ['Person B', 'Person A'] } });
  readings.restoredSelection = read(page);
  const refused = liveCommit(rawRows.filter((row) => !row['Issue key']));
  readings.afterRefusedLive = { ok: refused, ...read(page) };
  const loaded = liveCommit(rawRows);
  readings.live = { ok: loaded, ...read(page) };
  page.parseCSVFromText(history(blankBug), 'history.csv', false);
  readings.historyAgain = read(page);
  page.parseCSVFromText([
    'Issue key,Issue Type,Status,Status Category,Assignee,Created,Resolved',
    ...[1, 2, 3, 4, 5].map((n) => `B-${n},Bug,To Do,To Do,Person A,2026-05-0${n + 3},`),
    'S-1,Story,Done,Done,Person A,2026-05-01,2026-06-04',
  ].join('\n'), 'keyed.csv', false);
  readings.keyedPlainCsv = read(page);
  readings.twoBlankRows = read(load(blankBug, blankBug));
  readings.doneBlankRow = read(load(',Bug,Shipped,Done,Person Z,2026-05-08,2026-05-20,,,'));
  readings.closedByNameBlankRow = read(load(',Bug,Closed,,Person Z,2026-05-08,2026-05-20,,,'));
  readings.openInOwnStatusBlankRow = read(load(',Bug,Escalated,In Progress,Person Z,2026-05-08,,,,'));
  readings.sameBugKeyed = read(load(bug('B-5', 8, 'Person Z')));
  readings.blankKeyStory = read(load(blankBug.replace(',Bug,', ',Story,')));
  readings.blankType = read(load(blankBug.replace(',Bug,', ',,')));

  // Hand count: B-1 to B-4 and any B-5 are open and filed in May, so each is carried into the June window.
  const gap = (rows) => `Backlog unavailable: ${rows} in the file with no issue key, so the backlog could miss a bug. Load unique item identities and reload.`;
  const known = (count, items) => ({ balance: [count, count, count], items, open: count, gap: '', openNote: '', closedNote: '' });
  const withheld = {
    balance: [null, null, null], items: 5, open: 4, gap: gap('1 bug row'),
    openNote: 'Not counted: 1 open bug row in the file with no issue key', closedNote: '',
  };
  assert.deepStrictEqual(structuredClone(readings), {
    everyOptionSelected: withheld,
    narrowed: { ...withheld, open: 3 },
    emptied: { ...withheld, open: 0 },
    restoredSelection: withheld,
    afterRefusedLive: { ok: false, ...withheld },
    live: { ok: true, ...known(4, 5) },
    historyAgain: withheld,
    keyedPlainCsv: known(5, 6),
    twoBlankRows: { ...withheld, gap: gap('2 bug rows'), openNote: 'Not counted: 2 open bug rows in the file with no issue key' },
    doneBlankRow: { ...withheld, openNote: '' },
    closedByNameBlankRow: { ...withheld, openNote: '' },
    openInOwnStatusBlankRow: withheld,
    sameBugKeyed: known(5, 6),
    blankKeyStory: known(4, 5),
    blankType: known(4, 5),
  });
});

// The bug row with no key is a fact about the file, so no Status Category choice may leave it out.
// new behaviour
// Mutation proof: put the column filters back on the rows with no key → the held and blank readings are 4, 4, 4 with no gap.
test('A blank-key bug row in a status-history CSV withholds the backlog under every Status Category filter', () => {
  const now = Date.parse('2026-06-30T12:00:00Z');
  const header = 'Issue key,Issue Type,Status,Status Category,Assignee,Created,Resolved,Status Transition.date,Status Transition.from,Status Transition.to';
  const bug = (key, category, day) => `${key},Bug,Closed,${category},Person A,2026-05-0${day},2026-06-20,,,`;
  const bugs = (category) => [1, 2, 3, 4].map((n) => bug(`B-${n}`, category, n + 3));
  const stories = [
    'S-1,Story,Done,Done,Person A,2026-05-01,2026-06-04,2026-06-04 09:00,To Do,Done',
    'S-2,Story,To Do,To Do,Person A,2026-05-01,,,,',
  ];
  const history = (category, fifthKey) => [header, ...bugs(category), bug(fifthKey, category, 8), ...stories].join('\n');
  // A plain CSV row follows the filters, so its blank-key bug is filed under a category the reading leaves out.
  const plain = [header, ...bugs('Complete'), bug('', 'To Do', 8), ...stories]
    .map((line) => line.split(',').slice(0, 7).join(','))
    .join('\n');

  const read = (csv, category) => {
    const page = loadUploadedPage(csv, 'history.csv', { now });
    page.state.dateRange = { from: new page.Date(2026, 5, 1), to: new page.Date(2026, 5, 7, 23, 59, 59, 999) };
    page.state.filters.statusCategory = new Set([category]);
    page.applyFilters();
    const flow = page.selectedBugFlow();
    return {
      balance: [flow.openingStock, flow.peak, flow.closingStock],
      open: page.getOpenBugs().length,
      gap: page.bugKeyGap(flow),
    };
  };

  // Hand count: every bug was filed in May and resolved on 20 June, so each is carried through the window and none is open now.
  const known = (count) => ({ balance: [count, count, count], open: 0, gap: '' });
  const withheld = {
    balance: [null, null, null], open: 0,
    gap: 'Backlog unavailable: 1 bug row in the file with no issue key, so the backlog could miss a bug. Load unique item identities and reload.',
  };
  assert.deepStrictEqual(structuredClone({
    held: read(history('Complete', ''), 'Complete'),
    notHeld: read(history('Complete', ''), 'To Do'),
    blank: read(history('', ''), '(none)'),
    sameBugKeyed: read(history('Complete', 'B-5'), 'Complete'),
    plainCsv: read(plain, 'Complete'),
  }), {
    held: withheld,
    notHeld: withheld,
    blank: withheld,
    sameBugKeyed: known(5),
    plainCsv: known(4),
  });
});
