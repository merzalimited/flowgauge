import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

const source = pageSource(['02c-transition-flow', '02g-workflow-classification', '02h-normalized-issues', '05b-throughput-pool', '18a-cfd']);
const { cfdBandReconstruct, cfdBandRoleTotals, cfdBandSummary, cfdColumnBands } = loadPage(
  source, ['cfdBandReconstruct', 'cfdBandRoleTotals', 'cfdBandSummary', 'cfdColumnBands'],
).page;

// Results cross the vm boundary, so each is cloned into this realm before it is compared.

// ── CFD bands (wiring: tests/multi-band-cfd.spec.ts) ──────────────────────────
// Day helper — UTC midnights so floor-to-day produces exact bucket indices.
const DAY = 86400000;
const D0 = Date.UTC(2025, 0, 1);

describe('Multi-band CFD — pure reconstruction (cfdBandReconstruct)', () => {
  test('m=2 degrades to the 2-band envelope: L0 = created, L1 = done, nested', () => {
    const Dn = (n) => D0 + n * DAY;
    // Two bands: everything-not-done = 0, done = 1.
    const bandIndexOf = (s) => (s === 'done' ? 1 : 0);
    const rows = [
      // X: created day0, finishes day2 → reaches the done band at day2.
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'todo', start: Dn(0), end: Dn(2) },
        { status: 'done', start: Dn(2), end: Dn(2) },
      ] } },
      // Y: created day1, still in flight (never reaches done).
      { created: new Date(Dn(1)), flow: { intervals: [
        { status: 'todo', start: Dn(1), end: Dn(3) },
      ] } },
    ];
    const buckets = structuredClone(cfdBandReconstruct(rows, { from: null, to: new Date(Dn(3)) }, bandIndexOf, 2));
    const last = buckets[buckets.length - 1];
    const everNested = buckets.every(b => b.levels[0] >= b.levels[1]);
    const r = { last: last.levels, everNested, firstDay: buckets[0].levels };

    assert.deepStrictEqual(r.firstDay, [1, 0]);     // only X created on day0, nobody done
    assert.deepStrictEqual(r.last, [2, 1]);         // both created (L0=2), one done (L1=1) → WIP band = 1
    assert.strictEqual(r.everNested, true);        // L0 ≥ L1 every day (lines never cross)
  });

  test('backward moves revise dated entries without retaining later progress', () => {
    const at = (day) => D0 + (day - 1) * DAY;
    const band = { Backlog: 0, Build: 1, Review: 2, ReviewAlias: 2, Done: 3 };
    const bandIndexOf = (status) => band[status] ?? null;
    const timelines = [
      [['Backlog', 1], ['Build', 3], ['Review', 5], ['Build', 7]],
      [['Backlog', 1], ['Build', 2], ['Backlog', 4]],
      [['Backlog', 1], ['Build', 2], ['Review', 4], ['Build', 6], ['Review', 8], ['Done', 10]],
      [['Review', 1], [null, 3], ['ReviewAlias', 5]],
    ];
    const rows = timelines.map(timeline => ({ created: new Date(at(1)), flow: { intervals:
      timeline.map(([status, day], i) => ({ status, start: at(day), end: at(timeline[i + 1]?.[1] ?? 10) })) } }));
    const before = JSON.stringify(rows);
    const ledgers = rows.map(row => structuredClone(cfdBandReconstruct([row], { from: null, to: new Date(at(10)) }, bandIndexOf, 4)));
    const clipped = structuredClone(cfdBandReconstruct([rows[0]], { from: new Date(at(5)), to: new Date(at(6)) }, bandIndexOf, 4));
    const r = { ledgers: ledgers.map(bs => bs.map(b => b.levels)), clipped: clipped.map(b => b.levels),
      unchanged: before === JSON.stringify(rows),
      invariants: ledgers.every(bs => bs.every((b, day) => b.levels.every((n, k) => n >= 0 &&
        (k === 0 || b.levels[k - 1] >= n) && (day === 0 || n >= bs[day - 1].levels[k])))) };
    assert.deepStrictEqual(r.ledgers[0], [
      [1,0,0,0], [1,0,0,0], [1,0,0,0], [1,0,0,0], [1,0,0,0], [1,0,0,0],
      [1,1,0,0], [1,1,0,0], [1,1,0,0], [1,1,0,0],
    ]);
    assert.deepStrictEqual(r.clipped, [[1,0,0,0], [1,0,0,0]]);
    assert.deepStrictEqual(r.ledgers[1], Array(10).fill([1,0,0,0]));
    assert.deepStrictEqual(r.ledgers[2], [
      [1,0,0,0], [1,0,0,0], [1,0,0,0], [1,0,0,0], [1,0,0,0],
      [1,1,0,0], [1,1,0,0], [1,1,1,0], [1,1,1,0], [1,1,1,1],
    ]);
    assert.deepStrictEqual(r.ledgers[3], Array(10).fill([1,1,1,0]));
    assert.strictEqual(r.unchanged, true);
    assert.strictEqual(r.invariants, true);
  });

  test('a skip (band 0 → band 2) still crosses the intermediate band-1 threshold', () => {
    const Dn = (n) => D0 + n * DAY;
    const band = { todo: 0, progress: 1, review: 2, done: 3 };
    const bandIndexOf = (s) => (s in band ? band[s] : null);
    // Created straight into 'review' (band 2), skipping progress (band 1), then done.
    const rows = [{ created: new Date(Dn(0)), flow: { intervals: [
      { status: 'review', start: Dn(0), end: Dn(4) },
      { status: 'done', start: Dn(4), end: Dn(4) },
    ] } }];
    const buckets = structuredClone(cfdBandReconstruct(rows, { from: null, to: null }, bandIndexOf, 4));
    const r = { d0: buckets[0].levels };

    // levels[1] must be 1 even though the item was never IN 'progress' — reaching band 2
    // implies having passed band 1, so the range-fill records the band-1 crossing too.
    // Without it the lines would cross (levels[1] < levels[2]).
    assert.deepStrictEqual(r.d0, [1, 1, 1, 0]);
  });

  test('an untracked (null-status) span is carried across, not treated as a band', () => {
    const Dn = (n) => D0 + n * DAY;
    const band = { progress: 1, done: 2 };
    const bandIndexOf = (s) => (s in band ? band[s] : null);
    // null span between progress and done — must not create a phantom band 0 arrival
    // beyond the created event, and must not reset the previous mapped band.
    const rows = [{ created: new Date(Dn(0)), flow: { intervals: [
      { status: 'progress', start: Dn(0), end: Dn(2) },
      { status: null, start: Dn(2), end: Dn(4) },
      { status: 'done', start: Dn(4), end: Dn(4) },
    ] } }];
    const buckets = structuredClone(cfdBandReconstruct(rows, { from: null, to: null }, bandIndexOf, 3));
    const r = { d0: buckets[0].levels, d3: buckets[3].levels, d4: buckets[4].levels };

    assert.deepStrictEqual(r.d0, [1, 1, 0]);   // created + reached progress
    assert.deepStrictEqual(r.d3, [1, 1, 0]);   // untracked span — no change, progress line holds
    assert.deepStrictEqual(r.d4, [1, 1, 1]);   // reached done after the gap
  });
});

describe('Multi-band CFD — aria/footnote derive roles from categories, not position', () => {
  test('cfdBandRoleTotals sums by category; an Abandoned band below Done is NOT counted as completed', () => {
    // bands ordered todo · active · done · abandoned (canon order, abandoned below Done).
    // levels = cumulative reached-or-beyond. Reaching abandoned crosses Done's threshold
    // (nesting), so levels[doneIdx]=80 over-counts; the per-band subtraction nets it out.
    const bands = [{ category: 'todo' }, { category: 'active' }, { category: 'done' }, { category: 'abandoned' }];
    const levels = [100, 90, 80, 15];
    const r = structuredClone(cfdBandRoleTotals(bands, levels));

    // todo thick = 100−90 = 10 → backlog 10. active = 90−80 = 10 → wip 10 (only active
    // counts here; backlog is NOT WIP). done thick = 80−15 = 65 (the 15 abandoned that
    // crossed Done's line subtracted back). abandoned thick = 15. The naive levels[m−1]
    // would have said 15 "completed".
    assert.strictEqual(r.completed, 65);
    assert.strictEqual(r.wip, 10);
    assert.strictEqual(r.abandoned, 15);
    assert.strictEqual(r.backlog, 10);
  });
});

describe('Multi-band CFD', () => {
  test('the date window clamps the x-extent and burns through pre-window arrivals', () => {
    const Dn = (n) => D0 + n * DAY;
    const bandIndexOf = (s) => (s === 'done' ? 1 : 0);
    // Three WIP items created day0/2/4. Window [day2, day3] → day0 burns through.
    const rows = [0, 2, 4].map(n => ({ created: new Date(Dn(n)), flow: { intervals: [
      { status: 'todo', start: Dn(n), end: Dn(n + 1) },
    ] } }));
    const buckets = structuredClone(cfdBandReconstruct(rows, { from: new Date(Dn(2)), to: new Date(Dn(3)) }, bandIndexOf, 2));
    const r = { len: buckets.length, firstDay: buckets[0].date.getTime(), firstLevels: buckets[0].levels, expectFirst: Dn(2) };

    assert.strictEqual(r.len, 2);                  // only day2 + day3 in the window
    assert.strictEqual(r.firstDay, r.expectFirst); // x-extent starts at the window's `from`
    assert.deepStrictEqual(r.firstLevels, [2, 0]);  // day0 burned through (1) + day2 created (2) on the top line
  });

  test('an item with an empty intervals list stays in band 0 (created), never advancing', () => {
    const Dn = (n) => D0 + n * DAY;
    const bandIndexOf = (s) => (s === 'done' ? 1 : 0);
    const buckets = structuredClone(cfdBandReconstruct(
      [{ created: new Date(Dn(0)), flow: { intervals: [] } }],
      { from: null, to: new Date(Dn(3)) }, bandIndexOf, 2));
    const r = { allBacklog: buckets.every(b => b.levels[0] === 1 && b.levels[1] === 0), len: buckets.length };

    assert.strictEqual(r.allBacklog, true);   // created counted, never reaches done — no crash, no phantom advance
    assert.ok(r.len > 0);
  });

  test('an abandoned item (skipping done) lands in the abandoned band, NOT the done band', () => {
    const Dn = (n) => D0 + n * DAY;
    // bands: todo(0) · done(1) · abandoned(2) — canon order puts abandoned after done.
    const band = { todo: 0, done: 1, abandoned: 2 };
    const bandIndexOf = (s) => (s in band ? band[s] : null);
    // todo → abandoned, never touching 'done'.
    const rows = [{ created: new Date(Dn(0)), flow: { intervals: [
      { status: 'todo', start: Dn(0), end: Dn(2) },
      { status: 'abandoned', start: Dn(2), end: Dn(2) },
    ] } }];
    const buckets = structuredClone(cfdBandReconstruct(rows, { from: null, to: null }, bandIndexOf, 3));
    const lv = buckets[buckets.length - 1].levels;
    const r = { levels: lv, doneBand: lv[1] - lv[2], abandonedBand: lv[2] };

    assert.deepStrictEqual(r.levels, [1, 1, 1]);  // reaching abandoned crosses the done threshold (nesting holds)
    assert.strictEqual(r.doneBand, 0);           // …but the DONE band subtracts it back out — not counted as done
    assert.strictEqual(r.abandonedBand, 1);      // it shows in the abandoned band
  });

  test('a span over 730 days is capped to 730 buckets, left-truncated with burn-through', () => {
    const Dn = (n) => D0 + n * DAY;
    const bandIndexOf = (s) => (s === 'done' ? 1 : 0);
    // Created 800 days before day0, done at day0 → span 801 > 730.
    const rows = [{ created: new Date(Dn(-800)), flow: { intervals: [
      { status: 'todo', start: Dn(-800), end: Dn(0) },
      { status: 'done', start: Dn(0), end: Dn(0) },
    ] } }];
    const buckets = structuredClone(cfdBandReconstruct(rows, { from: null, to: new Date(Dn(0)) }, bandIndexOf, 2));
    const r = { len: buckets.length, firstLevels: buckets[0].levels };

    assert.strictEqual(r.len, 730);                 // capped
    assert.deepStrictEqual(r.firstLevels, [1, 0]);   // the pre-window created event burned through into the offset
  });

  test('an in-flight (never-done) item extends the right edge toward today', () => {
    const Dn = (n) => D0 + n * DAY;
    const bandIndexOf = (s) => (s === 'done' ? 1 : 0);
    // Created in 2025, still in 'todo', never done → the chart must run to ~now.
    const rows = [{ created: new Date(Dn(0)), flow: { intervals: [
      { status: 'todo', start: Dn(0), end: Dn(2) },
    ] } }];
    const buckets = structuredClone(cfdBandReconstruct(rows, { from: null, to: null }, bandIndexOf, 2));
    const r = { lastDay: buckets[buckets.length - 1].date.getTime() };

    // Without the WIP extension the chart would stop at the 2025 fixture date; with it,
    // the right edge reaches the current day. (Loose bound — avoids clock flakiness.)
    assert.ok(r.lastDay > Date.UTC(2026, 0, 1));
  });
});

// A column band's category must be the canon-MAX over EVERY status it absorbs,
// including ORPHAN stages folded in (off-board / retired statuses). The split path folds
// via moreAdvanced, and so must the leading- and trailing-orphan paths: otherwise a
// more-advanced orphan a user REORDERED next to a less-advanced column (defReorderStage
// has no canon-order guard) leaves the band mis-categorised and undercounts its terminal
// items. Hand-built so the band cats are exact.
describe('Multi-band CFD — orphan categories fold via moreAdvanced', () => {
  // Drive the pure cfdColumnBands directly: a band's category must be the canon-MAX over
  // every status it absorbs (column stages + folded orphans), so the fold lines are
  // isolated from the reconstruction's terminal-floor heuristics. The middle 'In Progress'
  // column is where the more-advanced orphan lands, so the band the orphan promotes is NOT
  // band 0 (keeping the scenario realistic and the assertion unambiguous).
  test('a LEADING more-advanced orphan promotes the first column band (todo → done)', () => {
    // Board columns: To Do | In Progress | Done. 'Closed Early' is off-board (done).
    const liveBoardConfig = { columns: [
      { name: 'To Do', statusNames: ['To Do'] },
      { name: 'In Progress', statusNames: ['Dev'] },
      { name: 'Done', statusNames: ['Done'] },
    ] };
    // User REORDERED the done orphan to index 0 — BEFORE any column opens — so it's a
    // LEADING orphan, flushed into the first column band (To Do) when it opens.
    const stages = [
      { id: 's0', name: 'Closed Early', category: 'done', statuses: ['Closed Early'] }, // leading orphan
      { id: 's1', name: 'To Do', category: 'todo', statuses: ['To Do'] },               // first column
      { id: 's2', name: 'In Progress', category: 'active', statuses: ['Dev'] },
      { id: 's3', name: 'Done', category: 'done', statuses: ['Done'] },
    ];
    const res = structuredClone(cfdColumnBands(stages, [0, 1, 2, 3], liveBoardConfig));
    const r = { names: res.bandsMeta.map((b) => b.name), cats: res.bandsMeta.map((b) => b.category) };

    // 'Closed Early' is flushed into the first (To Do) band and promotes it todo → done.
    // Mutation: drop the leading-orphan moreAdvanced fold → cats[0] stays 'todo' → red.
    assert.deepStrictEqual(r.names, ['To Do', 'In Progress', 'Done']);
    assert.deepStrictEqual(r.cats, ['done', 'active', 'done']);
  });

  test('a TRAILING more-advanced orphan promotes its preceding column band (active → done)', () => {
    const liveBoardConfig = { columns: [
      { name: 'To Do', statusNames: ['To Do'] },
      { name: 'In Progress', statusNames: ['Dev'] },
      { name: 'Done', statusNames: ['Done'] },
    ] };
    // 'Closed Early' sits AFTER the In Progress column → a TRAILING orphan that folds into
    // its preceding column band.
    const stages = [
      { id: 's0', name: 'To Do', category: 'todo', statuses: ['To Do'] },
      { id: 's1', name: 'In Progress', category: 'active', statuses: ['Dev'] },          // opens the In Progress band
      { id: 's2', name: 'Closed Early', category: 'done', statuses: ['Closed Early'] },  // trailing orphan → folds in
      { id: 's3', name: 'Done', category: 'done', statuses: ['Done'] },
    ];
    const res = structuredClone(cfdColumnBands(stages, [0, 1, 2, 3], liveBoardConfig));
    const r = { names: res.bandsMeta.map((b) => b.name), cats: res.bandsMeta.map((b) => b.category) };

    // Mutation: drop the trailing-orphan moreAdvanced fold → cats[1] stays 'active' → red.
    assert.deepStrictEqual(r.names, ['To Do', 'In Progress', 'Done']);
    assert.deepStrictEqual(r.cats, ['todo', 'done', 'done']);
  });
});

// The CFD's completion floor (tooltip "Done"/"In flight" + the x-extent's "still WIP?"
// test) is derived by CATEGORY (cfdBandSummary / cfdBandRoleTotals), not from the LAST band,
// levels[m-1]: canon order draws the abandoned band BELOW Done, so m-1 is the cancelled
// floor, which would announce the cancelled count as Done, and a >1-done-stage workflow
// would undercount Done to its last done band. The x-extent uses the FIRST done/abandoned
// band (terminalFromIdx). These tests pin both halves with hand-computed golden masters.
describe('Multi-band CFD — completion floor is category-derived, not the last band', () => {
  test('cfdBandSummary: an Abandoned band below Done is NOT counted as Done', () => {
    // todo · active · done · abandoned (canon order). levels = cumulative reached-or-beyond;
    // the 15 abandoned crossed Done's threshold (nesting), netted back out by category.
    const bands = [{ category: 'todo' }, { category: 'active' }, { category: 'done' }, { category: 'abandoned' }];
    const r = structuredClone(cfdBandSummary(bands, [100, 90, 80, 15]));
    // Hand-computed golden master: done = 80−15 = 65, cancelled = 15, created = 100.
    // inFlight = the active+wait WIP = 90−80 = 10 (the `isWIP` reading — backlog excluded),
    // backlog = the todo band = 100−90 = 10. Decomposition closes: 10+10+65+15 = 100.
    // (A footer-only `created−done−cancelled` = 20 would lump the backlog in.)
    assert.strictEqual(r.created, 100);
    assert.strictEqual(r.done, 65);
    assert.strictEqual(r.cancelled, 15);
    assert.strictEqual(r.inFlight, 10);
    assert.strictEqual(r.backlog, 10);
  });

  test('cfdBandSummary: TWO done stages — Done sums both, not just the last band', () => {
    // todo · active · done · done (e.g. "Done" + "Released"), no abandoned band.
    const bands = [{ category: 'todo' }, { category: 'active' }, { category: 'done' }, { category: 'done' }];
    const r = structuredClone(cfdBandSummary(bands, [100, 90, 80, 30]));
    // done = (80−30) + (30−0) = 80; the buggy levels[m-1] = 30 would undercount Done by 50.
    // inFlight = active+wait WIP = 90−80 = 10; backlog = todo = 100−90 = 10; cancelled 0.
    // Closes: 10 + 10 + 80 + 0 = 100. (Old created−done−cancelled = 20 included the backlog.)
    assert.strictEqual(r.done, 80);
    assert.strictEqual(r.inFlight, 10);
    assert.strictEqual(r.backlog, 10);
    assert.strictEqual(r.cancelled, 0);
  });

  test('cfdBandSummary: single done band — Done = levels[m-1]; In flight = active+wait only (backlog broken out)', () => {
    const bands = [{ category: 'todo' }, { category: 'active' }, { category: 'done' }];
    const r = structuredClone(cfdBandSummary(bands, [50, 40, 25]));
    // done = levels[m-1] = 25. inFlight = active+wait WIP = 40−25 = 15 (NOT 50−25 = 25,
    // which lumps the backlog in); backlog = todo = 50−40 = 10. Closes: 10 + 15 + 25 + 0 = 50.
    assert.strictEqual(r.done, 25);
    assert.strictEqual(r.inFlight, 15);
    assert.strictEqual(r.backlog, 10);
    assert.strictEqual(r.cancelled, 0);
  });
});

// The 2-band CFD's departures, through cfdDailyBuckets and the real cfd-dysfunction advisory, each test in a
// fresh context. `window` is a stub 01-live-connect reads on load; `state` is a plain object holding the two
// dashboard defaults the completion and abandoned rules read, and each test sets the rest.
const dailySource = pageSource(['00-safe-html', '00a-live-issue-mapping', '01-live-connect', '02c-transition-flow', '02d-percentiles',
  '02e-completion-reopen', '02f-date-calculations', '02g-workflow-classification', '02h-normalized-issues',
  '04b-work-item-types', '05-filtering', '05b-throughput-pool', '14-missing-data-banner', '16-cfd-advisory',
  '16z-advisory-registry', '18a-cfd', '20-helpers']);

function loadDaily() {
  const { context, page } = loadPage(dailySource, ['isAbandoned', 'cfdDailyBuckets', 'computeAdvisory'],
    { state: { completionRule: 'statusCategory', abandonedRule: 'name' }, window: {} });
  return { context, ...page };
}

// The CFD departure pool's abandoned arm must not read raw
// `r.statusCategoryChanged` with NO fallback. A transition export lacking the "Status
// Category Changed" column leaves an abandoned row with resolved=null AND
// statusCategoryChanged=null, so the old code's departure map returned null for it —
// the cancelled item never left the in-flight pool, permanently inflating the 2-band
// WIP that the cfd-dysfunction detector analyses (a false-fire risk for the "work in progress
// has been climbing" advisory).
//
// The fix routes the abandoned arm through getCompletionDate(r) || r.updated — the
// same completion resolver + fallback 09-abandoned-signals.js already uses for its
// cancellation date — so the item departs on r.updated instead of being stuck forever.
//
// Rows are built as TRANSITION-import rows (state.inputFormat = 'transitions',
// row.flow.enteredActive = true) so effectiveStatusCategory resolves 'abandoned' via
// crossedCommitment's rung-1 (the timeline flag), matching how a real no-SCC
// transition export is classified — never a hand-forced raw statusCategory string.
describe('CFD abandoned departure without Status Category Changed', () => {
  test('a no-SCC abandoned row still departs the in-flight pool, on r.updated', () => {
    const { context: { state }, isAbandoned, cfdDailyBuckets } = loadDaily();
    state.dateRange = { from: null, to: null };
    state.inputFormat = 'transitions';
    // 'Cancelled' seeds as the 'abandoned' category regardless of the raw Status
    // Category column (categorizeStatusForFallback) — the transition-import
    // resolver keys statusCategoriesById by status NAME.
    state.statusCategoriesById = { 'In Progress': 'active', Done: 'done', Cancelled: 'abandoned' };

    const rows = [
      // A: genuine WIP, still in flight — arrives Jan 1, never departs.
      {
        created: new Date(2025, 0, 1), resolved: null, statusCategoryChanged: null,
        updated: new Date(2025, 0, 1), status: 'In Progress', statusCategory: 'In Progress',
        flow: { enteredActive: true },
      },
      // B: completed — arrives Jan 2, departs Jan 6 (Resolved).
      {
        created: new Date(2025, 0, 2), resolved: new Date(2025, 0, 6), statusCategoryChanged: null,
        updated: new Date(2025, 0, 6), status: 'Done', statusCategory: 'Done',
        flow: { enteredActive: true },
      },
      // C: abandoned, NO Status Category Changed column (the bug shape) — but it DID
      // cross commitment (flow.enteredActive), so effectiveStatusCategory === 'abandoned'.
      // resolved is also null (a cancelled item's Resolved is frequently blank too).
      // Only r.updated carries the cancellation date.
      {
        created: new Date(2025, 0, 3), resolved: null, statusCategoryChanged: null,
        updated: new Date(2025, 0, 10), status: 'Cancelled', statusCategory: 'Done',
        flow: { enteredActive: true },
      },
      // D: same no-SCC abandoned shape, a second cancelled row, cancelled Jan 12.
      {
        created: new Date(2025, 0, 4), resolved: null, statusCategoryChanged: null,
        updated: new Date(2025, 0, 12), status: 'Cancelled', statusCategory: 'Done',
        flow: { enteredActive: true },
      },
    ];

    const abandonedFlags = rows.map(row => isAbandoned(row));
    const buckets = cfdDailyBuckets(rows);
    const last = buckets[buckets.length - 1];

    // Precondition: C and D really do classify as abandoned (crossed commitment, then
    // cancelled) — otherwise the scenario doesn't exercise the bug at all.
    assert.deepStrictEqual(abandonedFlags, [false, false, true, true]);

    // Independent hand-count (a fact about the constructed data, not the code's own
    // arithmetic): 4 created. B completed. C and D are cancelled and MUST depart on
    // r.updated (Jan 10 / Jan 12) even with no SCC — leaving ONLY A (true WIP) in flight.
    // True still-in-flight count = N created (4) − N departed (B, C, D = 3) = 1.
    assert.strictEqual(last.created, 4);
    assert.strictEqual(last.done, 1);        // B only
    assert.strictEqual(last.withdrawn, 2);   // C + D, via the r.updated fallback
    assert.strictEqual(last.wip, 1);         // only A remains — NOT 3 (C/D pinned forever)
  });

  // Mutation-proof at the advisory layer: a dataset engineered so the ONLY reason the
  // in-flight band would look like it's climbing is the no-SCC cancellations getting
  // stuck in the pool forever. With the fix they depart normally (on r.updated, one day
  // after creation) so true WIP stays flat at 1 and wip-creep never fires. Reverting to
  // the old `r.statusCategoryChanged`-only read pins EVERY cancelled row in the WIP band
  // permanently: since none of them ever departs, cfdDailyBuckets' "still some WIP?"
  // heuristic also extends the right edge all the way to `Date.now()`, so the dataset is
  // anchored close to today (the base date is 55 days before now) — the pinned pool
  // climbs steadily inside the trailing 42-day window the advisory actually inspects and
  // trips the wip-creep growth/relative thresholds on data with no genuine bottleneck.
  test('the cfd-dysfunction advisory does not false-fire wip-creep from no-SCC cancellations', () => {
    const { context: { state }, computeAdvisory } = loadDaily();
    state.inputFormat = 'transitions';
    const DAY = 86400000;
    // Anchor near Date.now() (not a fixed calendar date): the reverted-bug's own
    // "still some WIP? extend to now" heuristic only lands the pinned growth inside
    // detectCfdDysfunction's trailing 42-day window when the dataset sits there too.
    const base = Date.now() - 55 * DAY;
    const at = (d) => new Date(base + d * DAY);

    const rows = [];
    // 50 days of steady flow: one item created AND completed same-day, every day —
    // real (active) WIP contributes nothing to the pool at all.
    // Alongside it, one no-SCC abandoned item created each day, departing (under the
    // fix) one day later on r.updated — true steady-state WIP from these stays flat
    // at 1, never climbing.
    for (let d = 0; d < 50; d++) {
      rows.push({
        created: at(d), resolved: at(d), statusCategoryChanged: null, updated: at(d),
        status: 'Done', statusCategory: 'Done', flow: { enteredActive: true },
      });
      rows.push({
        created: at(d), resolved: null, statusCategoryChanged: null, updated: at(d + 1),
        status: 'Cancelled', statusCategory: 'Done', flow: { enteredActive: true },
      });
    }

    state.rows = rows;
    // Fresh object identity busts the cfd-dysfunction advisory's memo (keyed on
    // state.rows + state.statusCategoriesById identity).
    state.statusCategoriesById = { 'In Progress': 'active', Done: 'done', Cancelled: 'abandoned' };
    const advisory = computeAdvisory('cfd-dysfunction');
    const hasCreep = !!(advisory && advisory.signals.some(s => s.kind === 'wip-creep'));

    assert.strictEqual(hasCreep, false);
  });
});

// Guards that the CFD WIP band can never go negative. cfdDailyBuckets built the
// arrivals curve (createdTs) from rows WITH a Created date, but the departures curve
// (resolvedTs) from ALL rows. A malformed row with a blank/unparseable Created but a
// valid Resolved was counted as a departure with no matching arrival, so
// wip = cumC − cumR dipped below zero (Chart.js then drew the WIP band under the Done
// line) and the "still some WIP?" right-edge heuristic mis-fired.
//
// Mutation-proof: remove the `if (!r.created) return null;` departure guard → row B
// (no Created, Resolved Jan 10) re-enters resolvedTs and the final bucket's wip = −1,
// failing the "wip >= 0 in every bucket" assertion.
describe('CFD WIP band stays non-negative with a blank-Created row', () => {
  test('a row with no Created date is not counted as a departure (no matching arrival)', () => {
    const { context: { state }, cfdDailyBuckets } = loadDaily();
    state.dateRange = { from: null, to: null };
    state.inputFormat = 'snapshot';
    const rows = [
      // Healthy item: arrives Jan 1, departs Jan 2.
      { created: new Date(2025, 0, 1), resolved: new Date(2025, 0, 2), statusCategory: 'Done', status: 'Done' },
      // Malformed export: NO Created, but a Resolved date — must not depart alone.
      { created: null, resolved: new Date(2025, 0, 10), statusCategory: 'Done', status: 'Done' },
    ];
    const buckets = cfdDailyBuckets(rows);
    const wips = buckets ? Array.from(buckets, b => b.wip) : [];

    assert.ok(wips.length > 0);
    // THE FIX: no bucket dips below zero.
    assert.ok(Math.min(...wips) >= 0, `lowest WIP ${Math.min(...wips)}`);
    // Non-vacuity: there IS real WIP in the band (the healthy item is in-flight on Jan 1).
    assert.ok(Math.max(...wips) >= 1);
  });
});

// ── The page's own band choice and x-extent, on hand-built rows ────────────────
// The theme's colours need a document, so every band gets one stand-in colour and no test here checks colour.
function loadBands(options) {
  const page = loadUploadedPage(null, undefined, options);
  page.catRgb = () => [0, 0, 0];
  return page;
}

// existing behaviour
describe('Multi-band CFD — wiring (cfdStageBands / renderCFDChart)', () => {
  test('too many occupied stages collapse to category bands (readability cap)', () => {
    const { state, buildStageIndexOf, cfdStageBands } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    // Synthesise a 10-stage definition (> CFD_MAX_STAGE_BANDS = 8), all occupied by
    // one item that walks every status. Categories: todo, active×4, wait×3, done×2.
    const cats = ['todo', 'active', 'active', 'active', 'active', 'wait', 'wait', 'wait', 'done', 'done'];
    const def = { stages: cats.map((c, i) => ({ id: 'st' + i, name: 'S' + i, category: c, statuses: ['S' + i] })) };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    const intervals = cats.map((_, i) => ({ status: 'S' + i, start: Dn(i), end: Dn(i + 1) }));
    const rows = [{ created: new Date(Dn(0)), flow: { intervals } }];
    const multi = cfdStageBands(rows, { from: null, to: null });
    const r = structuredClone({
      mode: multi.mode,
      bandNames: multi.bands.map((b) => b.name),
      bandCats: multi.bands.map((b) => b.category),
      statusCount: multi.statusCount,
    });

    assert.strictEqual(r.mode, 'category');
    // 10 occupied stages → 3 present PHASES, canon order, with friendly labels. Wait is FOLDED
    // into In Progress: "Waiting" is a Flow-Efficiency concept, never a CFD band. The cats×4 + wait×3 collapse to ONE In Progress band, not separate active/wait bands.
    assert.deepStrictEqual(r.bandNames, ['Backlog', 'In Progress', 'Done']);
    assert.ok(!r.bandNames.includes('Waiting'));
    assert.deepStrictEqual(r.bandCats, ['todo', 'active', 'done']);   // no standalone 'wait' band
    assert.strictEqual(r.statusCount, 10);
  });

  // Golden master (hand-computed): a wait-only WIP item must be counted in the In Progress band,
  // proving the fold attributes wait time to active rather than to a (now-removed) "Waiting" lane.
  test('wait-only WIP folds into the In Progress band (Wait is never a CFD band)', () => {
    const { state, buildStageIndexOf, cfdStageBands, cfdBandSummary } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    // 10-stage def (>8 → category collapse). Categories todo, active×4, wait×3, done×2 → the
    // collapsed view has To Do / In Progress (active+wait FOLDED) / Done.
    const cats = ['todo', 'active', 'active', 'active', 'active', 'wait', 'wait', 'wait', 'done', 'done'];
    const def = { stages: cats.map((c, i) => ({ id: 'st' + i, name: 'S' + i, category: c, statuses: ['S' + i] })) };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    const rows = [
      // "walker" occupies all 10 stages (forces category mode) and reaches Done:
      { created: new Date(Dn(0)), flow: { intervals: cats.map((_, i) => ({ status: 'S' + i, start: Dn(i), end: Dn(i + 1) })) } },
      // "wait-only WIP" — created, then sits in a WAIT status (S5). Last valid band = wait. It must
      // count as In Progress, not land in a separate "Waiting" band.
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'S0', start: Dn(0), end: Dn(1) }, { status: 'S5', start: Dn(1), end: Dn(9) },
      ] } },
      // "backlog" — never leaves To Do.
      { created: new Date(Dn(0)), flow: { intervals: [{ status: 'S0', start: Dn(0), end: Dn(9) }] } },
    ];
    const multi = cfdStageBands(rows, { from: null, to: new Date(Dn(9)) });
    const lastLevels = multi.buckets[multi.buckets.length - 1].levels;
    const r = structuredClone({
      mode: multi.mode,
      bandNames: multi.bands.map((b) => b.name),
      bandCats: multi.bands.map((b) => b.category),
      lastLevels,
      summary: cfdBandSummary(multi.bands, lastLevels),
    });

    assert.strictEqual(r.mode, 'category');
    assert.deepStrictEqual(r.bandNames, ['Backlog', 'In Progress', 'Done']);   // no "Waiting" lane
    assert.deepStrictEqual(r.bandCats, ['todo', 'active', 'done']);
    // Hand-computed cumulative reached-or-beyond: walker reaches Done (band2); the wait-only WIP item
    // reaches the In Progress band (band1) because wait FOLDS into active; backlog stays band0.
    //   band0 = all 3 ; band1 = walker + waitWIP = 2 ; band2 = walker = 1.
    assert.deepStrictEqual(r.lastLevels, [3, 2, 1]);
    // The wait-only item shows as In Progress (inFlight), NOT a separate Waiting bucket.
    assert.strictEqual(r.summary.created, 3);
    assert.strictEqual(r.summary.backlog, 1);
    assert.strictEqual(r.summary.inFlight, 1);
    assert.strictEqual(r.summary.done, 1);
    assert.strictEqual(r.summary.cancelled, 0);
  });
});

// existing behaviour
describe('Multi-band CFD', () => {
  test('many stages that ALL share one category degrade to the 2-band view (no 1-band CFD)', () => {
    const { state, buildStageIndexOf, cfdStageBands } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    // 10 occupied stages, ALL 'active' (a team-managed board where nothing matched
    // To Do/Done). Category-collapse would yield ONE band — strictly worse than 2-band.
    const def = { stages: Array.from({ length: 10 }, (_, i) => ({ id: 'st' + i, name: 'S' + i, category: 'active', statuses: ['S' + i] })) };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    // TWO items created on different days so the single collapsed band WOULD span >0
    // days (otherwise the reconstruction nulls on its own and the guard is untested):
    // item A walks all 10 statuses (occupies all 10 → category collapse), item B is
    // created later. Without the bandsMeta.length<2 guard this draws a 1-band CFD.
    const rows = [
      { created: new Date(Dn(0)), flow: { intervals: Array.from({ length: 10 }, (_, i) => ({ status: 'S' + i, start: Dn(i), end: Dn(i + 1) })) } },
      { created: new Date(Dn(5)), flow: { intervals: [{ status: 'S0', start: Dn(5), end: Dn(6) }] } },
    ];
    const multi = cfdStageBands(rows, { from: null, to: null });
    const r = { isNull: multi === null };

    assert.strictEqual(r.isNull, true);   // degrades — a 1-band CFD must never render
  });

  test('a never-occupied (retired) stage is dropped from the bands', () => {
    const { state, buildStageIndexOf, cfdStageBands } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    // 'Ghost' sits between To Do and Done but no item ever passed through it.
    const def = { stages: [
      { id: 's0', name: 'To Do', category: 'todo', statuses: ['To Do'] },
      { id: 's1', name: 'Ghost', category: 'active', statuses: ['Ghost'] },
      { id: 's2', name: 'Done', category: 'done', statuses: ['Done'] },
    ] };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    const rows = [{ created: new Date(Dn(0)), flow: { intervals: [
      { status: 'To Do', start: Dn(0), end: Dn(2) },
      { status: 'Done', start: Dn(2), end: Dn(2) },
    ] } }];
    const multi = cfdStageBands(rows, { from: null, to: null });
    const r = structuredClone({ mode: multi.mode, bandNames: multi.bands.map((b) => b.name) });

    assert.strictEqual(r.mode, 'stage');
    assert.deepStrictEqual(r.bandNames, ['To Do', 'Done']);   // 'Ghost' dropped
  });
});

// The category-collapse view (>8 occupied stages) labels the merged terminal band "Cancelled" (umbrella),
// never the narrower "Abandoned".
// existing behaviour
describe('Multi-band CFD — footnote echoes user stage names; collapse uses the umbrella', () => {
  test('the collapsed (category) view labels the merged terminal band "Cancelled", not "Abandoned"', () => {
    const { state, buildStageIndexOf, cfdStageBands } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    // 10 occupied stages (> CFD_MAX_STAGE_BANDS = 8) → category collapse. One is
    // abandoned-category; the merged band must wear the umbrella label "Cancelled".
    const cats = ['todo', 'active', 'active', 'active', 'wait', 'wait', 'wait', 'done', 'done', 'abandoned'];
    const def = { stages: cats.map((c, i) => ({ id: 'st' + i, name: 'S' + i, category: c, statuses: ['S' + i] })) };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    const intervals = cats.map((_, i) => ({ status: 'S' + i, start: Dn(i), end: Dn(i + 1) }));
    const rows = [{ created: new Date(Dn(0)), flow: { intervals } }];
    const multi = cfdStageBands(rows, { from: null, to: null });
    const r = { mode: multi.mode, bandNames: multi.bands.map((b) => b.name) };

    assert.strictEqual(r.mode, 'category');
    assert.ok(r.bandNames.includes('Cancelled'));
    assert.ok(!r.bandNames.includes('Abandoned'));
  });
});

// END-TO-END of the ordering fix: deriveBoardWorkflowDefinition (the live board seed) →
// buildStageIndexOf → cfdBandReconstruct. A status that lives in the changelog but is no
// longer a board column (a renamed/removed "Selected for Development") must be ordered by
// its visit rank so active stages precede the terminal bands used for outcome accounting.
// Pure + golden-master:
// a degenerate timeline whose correct band counts are known exactly by hand.
// existing behaviour
describe('Multi-band CFD — off-board status is ordered by history, not appended after Done', () => {
  test('Done stays the top band and counts exactly the delivered items (no flat band below Done)', () => {
    const { buildStageIndexOf, cfdBandReconstruct, deriveBoardWorkflowDefinition } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    const columns = [
      { name: 'To Do', statusNames: ['To Do'] },
      { name: 'In Progress', statusNames: ['In Progress'] },
      { name: 'Done', statusNames: ['Done'] },
    ];
    const nameCategory = { 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' };
    // 'Selected for Development' is off-board (in history only). Its changelog visit rank
    // puts it between To Do and In Progress.
    const detected = ['To Do', 'In Progress', 'Done', 'Selected for Development'];
    const rank = { 'To Do': 0, 'Selected for Development': 1, 'In Progress': 2, 'Done': 3 };
    const def = deriveBoardWorkflowDefinition(columns, nameCategory, detected, rank);

    const idxOf = buildStageIndexOf(def);                 // status name → stage-array index
    const bandIndexOf = (s) => idxOf(s);
    const m = def.stages.length;                          // 4 stages after the interleave

    // 10 items, all created day0. 6 flow THROUGH the off-board status then to Done; 4
    // skip it and are still In Progress at the window edge (not Done). Hand-computed:
    // exactly 6 reach Done.
    const rows = [];
    for (let i = 0; i < 6; i++) rows.push({ created: new Date(Dn(0)), flow: { intervals: [
      { status: 'To Do', start: Dn(0), end: Dn(1) },
      { status: 'Selected for Development', start: Dn(1), end: Dn(2) },
      { status: 'In Progress', start: Dn(2), end: Dn(3) },
      { status: 'Done', start: Dn(3), end: Dn(3) },
    ] } });
    for (let i = 0; i < 4; i++) rows.push({ created: new Date(Dn(0)), flow: { intervals: [
      { status: 'To Do', start: Dn(0), end: Dn(2) },
      { status: 'In Progress', start: Dn(2), end: Dn(3) },
    ] } });

    const buckets = cfdBandReconstruct(rows, { from: null, to: new Date(Dn(3)) }, bandIndexOf, m);
    const last = buckets[buckets.length - 1].levels;
    const r = structuredClone({
      stageOrder: def.stages.map((s) => s.statuses[0]),
      m,
      selIdx: def.stages.findIndex((s) => s.statuses.includes('Selected for Development')),
      doneIdx: def.stages.findIndex((s) => s.statuses.includes('Done')),
      last,
      nested: buckets.every(b => b.levels.every((v, k) => k === 0 || b.levels[k - 1] >= v)),
    });

    // Order: off-board status interleaved before Done; Done is the LAST (top) band.
    assert.deepStrictEqual(r.stageOrder, ['To Do', 'Selected for Development', 'In Progress', 'Done']);
    assert.ok(r.selIdx < r.doneIdx);
    assert.strictEqual(r.doneIdx, r.m - 1);                 // Done on top — the buggy append put 'Selected' last
    // Golden master: every item crossed bands 0..2; exactly 6 reached Done (band 3).
    assert.deepStrictEqual(r.last, [10, 10, 10, 6]);
    assert.strictEqual(r.nested, true);                     // cumulative lines never cross
  });
});

// LIVE column-banding (Part B). When state.liveBoardConfig is set, the CFD bands by the board's
// COLUMNS (their names), folding renamed/retired "orphan" statuses into their column and merging a
// multi-status column into ONE band — so a board with more statuses than columns still draws its
// real columns, not a per-status sliver pile and not the generic phase fold. Hand-built so the
// expected band counts are known exactly; isolates cfdColumnBands from the seed (deriveBoard…).
// existing behaviour
describe('Multi-band CFD — LIVE path bands by board column, orphans folded in', () => {
  test('multi-status column is one band; an off-board (orphan) status folds into its column', () => {
    const { state, buildStageIndexOf, cfdStageBands, cfdBandSummary } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    // Board: To Do | In Progress (TWO statuses: Dev, Review) | Done. 'Old Review' is off-board
    // (in the changelog, not a current column) → must fold into In Progress, not get its own band.
    state.liveBoardConfig = {
      columns: [
        { name: 'To Do', statusNames: ['To Do'] },
        { name: 'In Progress', statusNames: ['Dev', 'Review'] },
        { name: 'Done', statusNames: ['Done'] },
      ],
      statusMeta: { 'To Do': 'todo', 'Dev': 'active', 'Review': 'active', 'Done': 'done' },
    };
    // Ordered def as the seed would build it: the In Progress column = ONE stage (both statuses);
    // the orphan 'Old Review' interleaved in the active phase as its own stage.
    const def = { stages: [
      { id: 's0', name: 'To Do', category: 'todo', statuses: ['To Do'] },
      { id: 's1', name: 'In Progress', category: 'active', statuses: ['Dev', 'Review'] },
      { id: 's2', name: 'Old Review', category: 'active', statuses: ['Old Review'] },
      { id: 's3', name: 'Done', category: 'done', statuses: ['Done'] },
    ] };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    const rows = [
      // A: To Do → Dev → Done (reaches Done):
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'To Do', start: Dn(0), end: Dn(1) }, { status: 'Dev', start: Dn(1), end: Dn(2) },
        { status: 'Done', start: Dn(2), end: Dn(2) },
      ] } },
      // B: To Do → Old Review (the off-board status). Furthest = In Progress (orphan folds in):
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'To Do', start: Dn(0), end: Dn(1) }, { status: 'Old Review', start: Dn(1), end: Dn(9) },
      ] } },
      // C: To Do only.
      { created: new Date(Dn(0)), flow: { intervals: [{ status: 'To Do', start: Dn(0), end: Dn(9) }] } },
    ];
    const multi = cfdStageBands(rows, { from: null, to: new Date(Dn(9)) });
    const lastLevels = multi.buckets[multi.buckets.length - 1].levels;
    const r = structuredClone({
      mode: multi.mode,
      bandNames: multi.bands.map((b) => b.name),
      bandCats: multi.bands.map((b) => b.category),
      lastLevels,
      summary: cfdBandSummary(multi.bands, lastLevels),
    });

    assert.strictEqual(r.mode, 'column');
    // One band PER COLUMN: the two In Progress statuses (Dev, Review) AND the off-board 'Old Review'
    // all collapse into the single 'In Progress' band — no per-status slivers, no orphan band.
    assert.deepStrictEqual(r.bandNames, ['To Do', 'In Progress', 'Done']);
    assert.ok(!r.bandNames.includes('Old Review'));
    assert.ok(!r.bandNames.includes('Dev'));
    assert.deepStrictEqual(r.bandCats, ['todo', 'active', 'done']);
    // Hand-computed cumulative reached-or-beyond: To Do = all 3; In Progress = A (via Dev) + B (via the
    // folded Old Review) = 2; Done = A = 1.
    assert.deepStrictEqual(r.lastLevels, [3, 2, 1]);
    // The off-board item B shows as In Progress (inFlight), proving the fold attributed its time to
    // the column rather than dropping it (which would have collapsed B straight to Done).
    assert.strictEqual(r.summary.created, 3);
    assert.strictEqual(r.summary.backlog, 1);
    assert.strictEqual(r.summary.inFlight, 1);
    assert.strictEqual(r.summary.done, 1);
    assert.strictEqual(r.summary.cancelled, 0);
  });

  // A board column that mixes categories is SPLIT by the seed into adjacent same-name sub-stages in
  // canon order (least-advanced first), e.g. a "Done" column holding both a wait status (On Hold) and
  // a done status (Closed) → [Done/wait, Done/done]. The column band must take the MOST-ADVANCED
  // category (done), or terminalFromIdx + the role totals would treat a terminal column as WIP and
  // report 0 completed. (Mutation guard: first-sub-stage logic → bandCats ['todo','wait'], done 0 → red.)
  test('mixed wait+done column is categorised by its most-advanced sub-stage (terminal), not the first', () => {
    const { state, buildStageIndexOf, cfdStageBands, cfdBandSummary } = loadBands();
    const Dn = (n) => D0 + n * DAY;
    state.liveBoardConfig = {
      columns: [
        { name: 'To Do', statusNames: ['To Do'] },
        { name: 'Done', statusNames: ['On Hold', 'Closed'] },   // one column, two categories
      ],
      statusMeta: { 'To Do': 'todo', 'On Hold': 'wait', 'Closed': 'done' },
    };
    // Seed split: the Done column → wait sub-stage THEN done sub-stage (canon order), same name.
    const def = { stages: [
      { id: 's0', name: 'To Do', category: 'todo', statuses: ['To Do'] },
      { id: 's1', name: 'Done', category: 'wait', statuses: ['On Hold'] },
      { id: 's2', name: 'Done', category: 'done', statuses: ['Closed'] },
    ] };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    const rows = [
      // A occupies the wait AND done sub-stages of the Done column, then finishes:
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'To Do', start: Dn(0), end: Dn(1) }, { status: 'On Hold', start: Dn(1), end: Dn(2) },
        { status: 'Closed', start: Dn(2), end: Dn(2) },
      ] } },
      // B never leaves To Do.
      { created: new Date(Dn(0)), flow: { intervals: [{ status: 'To Do', start: Dn(0), end: Dn(9) }] } },
    ];
    const multi = cfdStageBands(rows, { from: null, to: new Date(Dn(9)) });
    const lastLevels = multi.buckets[multi.buckets.length - 1].levels;
    const r = structuredClone({
      mode: multi.mode,
      bandNames: multi.bands.map((b) => b.name),
      bandCats: multi.bands.map((b) => b.category),
      lastLevels,
      summary: cfdBandSummary(multi.bands, lastLevels),
    });

    assert.strictEqual(r.mode, 'column');
    assert.deepStrictEqual(r.bandNames, ['To Do', 'Done']);
    // The Done column band is 'done' (canon-max of wait+done), NOT 'wait' (the first sub-stage).
    assert.deepStrictEqual(r.bandCats, ['todo', 'done']);
    assert.deepStrictEqual(r.lastLevels, [2, 1]);
    // Item A is counted as COMPLETED (done=1), not stuck in WIP — the terminal column is recognised.
    assert.strictEqual(r.summary.created, 2);
    assert.strictEqual(r.summary.backlog, 1);
    assert.strictEqual(r.summary.inFlight, 0);
    assert.strictEqual(r.summary.done, 1);
    assert.strictEqual(r.summary.cancelled, 0);
  });
});

// existing behaviour
describe('Multi-band CFD — completion floor is category-derived, not the last band', () => {
  test('x-extent: a fully-terminal board with an abandoned floor does NOT run to now (pure)', () => {
    // A spurious extension to "now" jumps the x-extent far out.
    const { cfdBandReconstruct } = loadBands({ now: D0 + 1000 * DAY });
    const Dn = (n) => D0 + n * DAY;
    const band = { todo: 0, done: 1, cancelled: 2 };
    const bandIndexOf = (s) => (s in band ? band[s] : null);
    // 2 items, BOTH terminal: A reaches Done(day2), B is Cancelled(day3). NO real WIP.
    const rows = [
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'todo', start: Dn(0), end: Dn(2) },
        { status: 'done', start: Dn(2), end: Dn(2) },
      ] } },
      { created: new Date(Dn(1)), flow: { intervals: [
        { status: 'todo', start: Dn(1), end: Dn(3) },
        { status: 'cancelled', start: Dn(3), end: Dn(3) },
      ] } },
    ];
    // Fixed: terminalFromIdx = 1 (Done is the first terminal band). m = 3.
    const fixed = cfdBandReconstruct(rows, { from: null, to: null }, bandIndexOf, 3, 1);
    // Buggy default (terminalFromIdx = m-1 = 2 = the cancelled band) extends to farFuture.
    const buggy = cfdBandReconstruct(rows, { from: null, to: null }, bandIndexOf, 3);
    const r = {
      fixedLen: fixed.length,
      fixedLastDay: fixed[fixed.length - 1].date.getTime(),
      buggyLen: buggy.length,
      expectLastDay: Math.floor(Dn(3) / DAY) * DAY,
    };

    assert.strictEqual(r.fixedLastDay, r.expectLastDay);          // stops at the last real event (day3)
    assert.strictEqual(r.fixedLen, 4);                            // day0..day3 — four daily buckets
    assert.ok(r.buggyLen > r.fixedLen);        // the m-1 path balloons toward "now"
  });

  test('x-extent: cfdStageBands passes the terminal floor — a finished board with cancellations stops at the last event', () => {
    // A spurious extension to "now" jumps the x-extent far out.
    const { state, buildStageIndexOf, cfdStageBands } = loadBands({ now: D0 + 1000 * DAY });
    const Dn = (n) => D0 + n * DAY;
    const def = { stages: [
      { id: 's0', name: 'To Do', category: 'todo', statuses: ['To Do'] },
      { id: 's1', name: 'In Progress', category: 'active', statuses: ['In Progress'] },
      { id: 's2', name: 'Done', category: 'done', statuses: ['Done'] },
      { id: 's3', name: 'Cancelled', category: 'abandoned', statuses: ['Cancelled'] },
    ] };
    state.inputFormat = 'transitions';
    state.workflowDefinition = def;
    state.stageIndexOf = buildStageIndexOf(def);
    // Both items terminal (Done / Cancelled) — no real WIP, so the chart must stop at
    // the last event, not run to the (far-future) "now". With the old m-1 floor the
    // abandoned band (1 item) < created (2) would falsely flag "still WIP" and extend.
    const rows = [
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'To Do', start: Dn(0), end: Dn(1) },
        { status: 'In Progress', start: Dn(1), end: Dn(2) },
        { status: 'Done', start: Dn(2), end: Dn(2) },
      ] } },
      { created: new Date(Dn(0)), flow: { intervals: [
        { status: 'To Do', start: Dn(0), end: Dn(1) },
        { status: 'In Progress', start: Dn(1), end: Dn(3) },
        { status: 'Cancelled', start: Dn(3), end: Dn(3) },
      ] } },
    ];
    const multi = cfdStageBands(rows, { from: null, to: null });
    const r = structuredClone({
      bandCats: multi.bands.map((b) => b.category),
      len: multi.buckets.length,
      lastDay: multi.buckets[multi.buckets.length - 1].date.getTime(),
      expectLastDay: Math.floor(Dn(3) / DAY) * DAY,
    });

    assert.deepStrictEqual(r.bandCats, ['todo', 'active', 'done', 'abandoned']);  // abandoned is the floor
    assert.strictEqual(r.lastDay, r.expectLastDay);   // stops at the last real event (day3)…
    assert.strictEqual(r.len, 4);                     // …NOT ballooning toward the far-future now
  });
});

// Wiring: tests/multi-band-cfd.spec.ts.
//
// Guards the CFD departure-pool fix. cfdDailyBuckets treats any row that
// has LEFT the in-flight pool as a "departure" on the Resolved line. The rule:
//   • Resolved present            → departure on the Resolved date
//   • Resolved blank, but the row is currently in a Done-category status and has a
//     Status Category Changed date → departure on the SCC date (SCC-only / abandoned
//     completions whose Resolved was never set)
// The SCC fallback keys off the row's current Status Category (matching
// isCompleted/isWIP/the missing-data banner), not a status-id lookup: r.statusId is
// never assigned on any row, so such a lookup would never fire.
//
// This drives the pure cfdDailyBuckets() with three hand-built rows so the
// assertion is exact and mutation-proof against BOTH failure modes:
//   resolved===2 fails at 1 if the SCC fallback is dead (the original bug), and
//   fails at 3 if the Done-category GATE is dropped (an over-broad fix that lets a
//   WIP row's last category-move SCC masquerade as a departure).
// existing behaviour
describe('CFD departure pool', () => {
  test('an SCC-only Done item registers as a departure; a WIP row\'s SCC does not', () => {
    const { context: { state }, cfdDailyBuckets } = loadDaily();
    // No global date clipping — exercise the full span.
    state.dateRange = { from: null, to: null };
    const rows = [
      // A: resolved Done → departure via the Resolved branch.
      { created: new Date(2025, 0, 1), resolved: new Date(2025, 0, 5), statusCategoryChanged: null, statusCategory: 'Done' },
      // B: SCC-only Done (blank Resolved) → departure via the FIXED SCC fallback.
      { created: new Date(2025, 0, 2), resolved: null, statusCategoryChanged: new Date(2025, 0, 6), statusCategory: 'Done' },
      // C: WIP — its statusCategoryChanged is just its last category move
      //    (To Do → In Progress), NOT a completion. Must NOT count as a departure.
      { created: new Date(2025, 0, 3), resolved: null, statusCategoryChanged: new Date(2025, 0, 7), statusCategory: 'In Progress' },
    ];
    const buckets = cfdDailyBuckets(rows);
    const last = buckets[buckets.length - 1];
    const r = { finalDone: last.done, finalWithdrawn: last.withdrawn, finalCreated: last.created, finalWip: last.wip };

    assert.strictEqual(r.finalCreated, 3);      // all three arrived
    // A + B are Done-category completions (isCompleted under the 'statusCategory' rule),
    // so BOTH land on the Done line; neither is a withdrawal. C (WIP) departs on neither.
    assert.strictEqual(r.finalDone, 2);         // A + B completed
    assert.strictEqual(r.finalWithdrawn, 0);    // no cancelled/abandoned rows here
    assert.strictEqual(r.finalWip, 1);          // only the genuine WIP row remains in flight
  });

  // Value-pin: MAX_BUCKETS (730-day) left-truncation + burn-through.
  //
  // When the Created→last-event span exceeds ~2 years, cfdDailyBuckets caps the chart
  // at 730 daily buckets and moves `effectiveStart` forward to `endDay − 729·day`. The
  // pre-loop BURN-THROUGH then pre-increments the cumulative Created/Resolved counters
  // for every event that landed BEFORE that visible window, so the cumulative lines
  // (and the WIP band) start at the correct offset instead of restarting from zero.
  //
  // We span ~800 days (events at day 0, 400, 799). All three items resolve so the
  // "extend the right edge to now" branch (createdTs.length > resolvedTs.length) does
  // NOT fire — the x-extent stays anchored to the data and `effectiveStart` lands at
  // day 70, strictly after the day-0 arrival. The day-0 item resolves at day 750
  // (AFTER effectiveStart), so its arrival is burned through while its departure is
  // not: only the burn-through can carry that arrival into the cumulative total.
  //
  // EXPECTED VALUES ARE INDEPENDENT of the burn-through code path: there are exactly
  // three constructed rows, so the final cumulative Created line MUST read 3 — derived
  // from "every arrival contributes to the cumulative Created count", not from re-running
  // the truncation. buckets.length===730 pins the MAX_BUCKETS cap.
  //
  // Mutation it catches: drop the cumulative pre-increment from the burn-through
  // (advance the index past the pre-window events WITHOUT counting them). The day-0
  // arrival is then consumed but never tallied, so the final Created undercounts to 2.
  test('MAX_BUCKETS left-truncation: burn-through carries pre-window arrivals into the totals', () => {
    const { context: { state }, cfdDailyBuckets } = loadDaily();
    const DAY = 86400000;
    // Anchor to a UTC-day boundary so the floor-to-day bucketing is exact.
    const base = Math.floor(Date.UTC(2022, 0, 1) / DAY) * DAY;
    const at = (day) => new Date(base + day * DAY);

    // No global date clipping — let the data define the full ~800-day span.
    state.dateRange = { from: null, to: null };

    const rows = [
      // X: arrives at day 0 (BEFORE the day-70 effectiveStart → burned through),
      //    but resolves at day 750 (inside the visible window). Its arrival can only
      //    reach the cumulative Created total via the burn-through pre-increment.
      { created: at(0),   resolved: at(750), statusCategoryChanged: null, statusCategory: 'Done' },
      // Y: arrives day 400, resolves day 799 — both inside the window.
      { created: at(400), resolved: at(799), statusCategoryChanged: null, statusCategory: 'Done' },
      // Z: arrives + resolves day 799 (defines the right edge).
      { created: at(799), resolved: at(799), statusCategoryChanged: null, statusCategory: 'Done' },
    ];
    // resolvedTs.length === createdTs.length (3 === 3) → the right edge stays at the
    // data's last event (day 799), NOT extended to Date.now(); keeps the test
    // deterministic and forces the span past MAX_BUCKETS via the day-0 arrival.

    const buckets = cfdDailyBuckets(rows);
    const last = buckets[buckets.length - 1];
    const r = {
      length: buckets.length,
      dropped: buckets.dropped,
      firstCreated: buckets[0].created,
      finalCreated: last.created,
      finalDone: last.done,
      finalWithdrawn: last.withdrawn,
    };

    assert.strictEqual(r.length, 730);          // span (~800d) > MAX_BUCKETS → capped at 730
    assert.strictEqual(r.finalCreated, 3);      // all three arrivals counted, incl. the burned-through day-0 one
    assert.strictEqual(r.finalDone, 3);         // all three are Done-category completions
    assert.strictEqual(r.finalWithdrawn, 0);    // none cancelled
    // The left-truncation is disclosed via .dropped (span 800 − 730 cap = 70
    // omitted days) so renderCFDChart can say so out loud instead of silently narrowing.
    assert.strictEqual(r.dropped, 70);
    // The day-0 arrival sits before the visible window, so the burn-through must seed
    // the very first bucket with it already counted (Created line never restarts at 0).
    assert.strictEqual(r.firstCreated, 1);
  });
});
