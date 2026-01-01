import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

process.env.TZ = 'Europe/London';

const source = ['02c-transition-flow', '02g-workflow-classification', '02h-normalized-issues', '05b-throughput-pool', '18a-cfd']
  .map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { cfdBandReconstruct, cfdBandRoleTotals, cfdBandSummary, cfdColumnBands } = vm.runInNewContext(
  `${source}\n;({ cfdBandReconstruct, cfdBandRoleTotals, cfdBandSummary, cfdColumnBands })`,
);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const run = (fn, ...args) => structuredClone(fn(...args));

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
    const buckets = run(cfdBandReconstruct, rows, { from: null, to: new Date(Dn(3)) }, bandIndexOf, 2);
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
    const ledgers = rows.map(row => run(cfdBandReconstruct, [row], { from: null, to: new Date(at(10)) }, bandIndexOf, 4));
    const clipped = run(cfdBandReconstruct, [rows[0]], { from: new Date(at(5)), to: new Date(at(6)) }, bandIndexOf, 4);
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
    const buckets = run(cfdBandReconstruct, rows, { from: null, to: null }, bandIndexOf, 4);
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
    const buckets = run(cfdBandReconstruct, rows, { from: null, to: null }, bandIndexOf, 3);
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
    const r = run(cfdBandRoleTotals, bands, levels);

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
    const buckets = run(cfdBandReconstruct, rows, { from: new Date(Dn(2)), to: new Date(Dn(3)) }, bandIndexOf, 2);
    const r = { len: buckets.length, firstDay: buckets[0].date.getTime(), firstLevels: buckets[0].levels, expectFirst: Dn(2) };

    assert.strictEqual(r.len, 2);                  // only day2 + day3 in the window
    assert.strictEqual(r.firstDay, r.expectFirst); // x-extent starts at the window's `from`
    assert.deepStrictEqual(r.firstLevels, [2, 0]);  // day0 burned through (1) + day2 created (2) on the top line
  });

  test('an item with an empty intervals list stays in band 0 (created), never advancing', () => {
    const Dn = (n) => D0 + n * DAY;
    const bandIndexOf = (s) => (s === 'done' ? 1 : 0);
    const buckets = run(cfdBandReconstruct,
      [{ created: new Date(Dn(0)), flow: { intervals: [] } }],
      { from: null, to: new Date(Dn(3)) }, bandIndexOf, 2);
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
    const buckets = run(cfdBandReconstruct, rows, { from: null, to: null }, bandIndexOf, 3);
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
    const buckets = run(cfdBandReconstruct, rows, { from: null, to: new Date(Dn(0)) }, bandIndexOf, 2);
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
    const buckets = run(cfdBandReconstruct, rows, { from: null, to: null }, bandIndexOf, 2);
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
    const res = run(cfdColumnBands, stages, [0, 1, 2, 3], liveBoardConfig);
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
    const res = run(cfdColumnBands, stages, [0, 1, 2, 3], liveBoardConfig);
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
    const r = run(cfdBandSummary, bands, [100, 90, 80, 15]);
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
    const r = run(cfdBandSummary, bands, [100, 90, 80, 30]);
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
    const r = run(cfdBandSummary, bands, [50, 40, 25]);
    // done = levels[m-1] = 25. inFlight = active+wait WIP = 40−25 = 15 (NOT 50−25 = 25,
    // which lumps the backlog in); backlog = todo = 50−40 = 10. Closes: 10 + 15 + 25 + 0 = 50.
    assert.strictEqual(r.done, 25);
    assert.strictEqual(r.inFlight, 15);
    assert.strictEqual(r.backlog, 10);
    assert.strictEqual(r.cancelled, 0);
  });
});
