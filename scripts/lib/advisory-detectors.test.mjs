import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';

process.env.TZ = 'Europe/London';

// Pieces in the build's concatenation order: 03c supplies TRANSITION_REQUIRED_COLS for 16c and 02f the month table 16i reads.
const source = pageSource(['02c-transition-flow', '02f-date-calculations', '02h-normalized-issues', '03c-dataset-exchange', '05b-throughput-pool', '16-cfd-advisory',
  '16b-bulk-migration-advisory', '16c-partial-transition-advisory', '16d-multi-project-advisory', '16e-export-recency-advisory',
  '16f-header-recognition-advisory', '16g-scrum-board-advisory', '16h-left-censored-advisory', '16i-date-parse-advisory',
  '16k-charset-advisory', '16q-completed-before-created-advisory']);
const { detectCharsetMojibake, detectBulkMigration, detectMultiProject, detectPartialTransition, detectExportRecency, dataRightEdgeMs,
  detectUnrecognisedHeaders, detectScrumBoard, detectLeftCensored, detectCfdDysfunction, detectUnparseableDates, detectCompletedBeforeCreated } = loadPage(
  // parseJiraDate reads the page's slash order, which starts as 'mdy'.
  `${source}\nfunction parseJiraDate(s) { return parseJiraDateWithOrder(s, 'mdy'); }`,
  ['detectCharsetMojibake', 'detectBulkMigration', 'detectMultiProject', 'detectPartialTransition', 'detectExportRecency', 'dataRightEdgeMs',
    'detectUnrecognisedHeaders', 'detectScrumBoard', 'detectLeftCensored', 'detectCfdDysfunction', 'detectUnparseableDates', 'detectCompletedBeforeCreated'],
).page;

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
// ── charset detector (wiring: tests/advisory-registry-contract.spec.ts) ─────────────────
const FFFD = '�';   // the U+FFFD replacement char a bad decode produces

describe('charset — pure detector (detectCharsetMojibake)', () => {
  test('correctly-decoded accents are NOT flagged → null', () => {
    const r = structuredClone(detectCharsetMojibake([{ a: 'José', b: 'Café' }, { a: 'Señor', b: 'Köln' }]));
    assert.strictEqual(r, null);   // é/ñ/ö are real characters, not U+FFFD
  });

  test('below the floor (2 replacement chars) → null', () => {
    const c = FFFD;
    const r = structuredClone(detectCharsetMojibake([{ a: `Jos${c}`, b: `Caf${c}` }]));
    assert.strictEqual(r, null);
  });

  test('at the floor (3 replacement chars) → fires', () => {
    const c = FFFD;
    const r = structuredClone(detectCharsetMojibake([{ a: `Jos${c}`, b: `Caf${c}` }, { a: `Se${c}or` }]));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.count, 3);   // early-exits exactly at the floor
  });

  test('non-string cells are skipped (no crash, counts only strings)', () => {
    const c = FFFD;
    const r = structuredClone(detectCharsetMojibake([{ n: 42, b: true, c: null, d: `${c}${c}${c}` }]));
    assert.notStrictEqual(r, null);
  });

  test('empty / null input → null', () => {
    assert.strictEqual(structuredClone(detectCharsetMojibake([])), null);
    assert.strictEqual(structuredClone(detectCharsetMojibake(null)), null);
  });
});

// ── bulk-migration detector (wiring: tests/advisory-registry-contract.spec.ts) ───
// detectBulkMigration buckets by LOCAL calendar day (mirrors startOfDay in
// 05b-throughput-pool.js), not UTC day index. `onDay`/`spread` below build timestamps from an
// explicit local calendar date (`new Date(2026, 4, 17 + dayOffset, hour, min)` — Node's
// `Date` constructor interprets Y/M/D/H in the RUNNER's local timezone, same as the
// browser it's fed into) so every case is anchored to a real local calendar day
// regardless of the runner's TZ offset, rather than a raw ms/DAY index that only lines
// up with a calendar day in UTC. `localDayMs(dayOffset)` gives the independent expected
// peakDayMs (local midnight of that same calendar date) for the `.toBe` assertions.
const BASE_YEAR = 2026, BASE_MONTH = 4, BASE_DATE = 17;   // 17 May 2026 — arbitrary anchor
function localDayMs(dayOffset) {
  return new Date(BASE_YEAR, BASE_MONTH, BASE_DATE + dayOffset).getTime();
}
// `count` timestamps that all fall on local calendar day `BASE_DATE + dayOffset` (spread
// across hours so they're realistic, but every one is in the same LOCAL day → the
// detector buckets them together regardless of the runner's TZ).
function onDay(dayOffset, count) {
  return Array.from({ length: count }, (_, i) =>
    new Date(BASE_YEAR, BASE_MONTH, BASE_DATE + dayOffset, i % 20, 1).getTime());
}
// `perDay` items on each of `totalDays` consecutive local days from `startDayOffset` (a
// benign, distributed background so no single background day approaches the peak).
function spread(startDayOffset, perDay, totalDays) {
  let out = [];
  for (let d = 0; d < totalDays; d++) out = out.concat(onDay(startDayOffset + d, perDay));
  return out;
}

describe('bulk-migration — pure detector (detectBulkMigration)', () => {
  test('391 on one day + 4 scattered → fires (99%)', () => {
    const { a, b } = { a: onDay(100, 391), b: [onDay(101, 1)[0], onDay(102, 1)[0], onDay(103, 1)[0], onDay(104, 1)[0]] };
    const r = structuredClone(detectBulkMigration(a.concat(b)));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.peakCount, 391);
    assert.strictEqual(r.total, 395);
    closeTo(r.frac, 391 / 395, 5);   // ≈ 0.9899
    assert.strictEqual(r.peakDayMs, localDayMs(100));   // independent expected value: local midnight of that calendar day
  });

  test('MIN_ITEMS floor: 20-on-one-day fires; 19 does not', () => {
    const fire = structuredClone(detectBulkMigration(onDay(5, 20)));
    assert.notStrictEqual(fire, null);
    assert.strictEqual(fire.peakCount, 20);
    assert.strictEqual(fire.frac, 1);

    // 19 total → below the floor entirely.
    const tooFew = structuredClone(detectBulkMigration(onDay(5, 19)));
    assert.strictEqual(tooFew, null);

    // A 19-item peak that is NOT below the dataset length still fails the per-peak floor.
    const { a, b } = { a: onDay(5, 19), b: onDay(6, 5) };   // total 24, peak 19
    const peakTooSmall = structuredClone(detectBulkMigration(a.concat(b)));
    assert.strictEqual(peakTooSmall, null);
  });

  test('MIN_FRAC is load-bearing: a 25-item peak in 200 stays silent (an abs-only gate would fire)', () => {
    // 25 on day 5, 175 spread 5/day over 35 days → frac 12.5%, peak 25 ≥ 20.
    const { a, b } = { a: onDay(5, 25), b: spread(10, 5, 35) };
    const r = structuredClone(detectBulkMigration(a.concat(b)));
    assert.strictEqual(r, null);
  });

  test('MIN_FRAC boundary: 24/60 (40%) fires, 23/60 (38%) does not', () => {
    // 24 on day 5 + 36 spread (4/day × 9 days) = 60 total, frac exactly 0.40.
    const at = structuredClone(detectBulkMigration(onDay(5, 24).concat(spread(10, 4, 9))));
    assert.notStrictEqual(at, null);
    assert.strictEqual(at.peakCount, 24);
    assert.strictEqual(at.total, 60);
    closeTo(at.frac, 0.4, 5);

    // 23 on day 5 + 37 spread (4/day × 9 days + 1) = 60 total, frac 0.383 < 0.40.
    const { a, b, c } = { a: onDay(5, 23), b: spread(10, 4, 9), c: onDay(19, 1) };
    const below = structuredClone(detectBulkMigration(a.concat(b, c)));
    assert.strictEqual(below, null);
  });

  test('low-end floor is deliberate: a 20-of-50 day (exactly both gates) fires', () => {
    // Documents the intended low-volume firing boundary the thresholds were chosen at:
    // 20 on day 5 + 30 spread (3/day × 10 days) = 50 total, peak 20 (= MIN_ITEMS),
    // frac 0.40 (= MIN_FRAC). If MIN_ITEMS or MIN_FRAC is ever raised, this case flips.
    const r = structuredClone(detectBulkMigration(onDay(5, 20).concat(spread(10, 3, 10))));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.peakCount, 20);
    assert.strictEqual(r.total, 50);
    closeTo(r.frac, 0.4, 5);
  });

  test('healthy distributed flow → null', () => {
    // 5/day × 40 days = 200 items, no day above 5.
    const r = structuredClone(detectBulkMigration(spread(0, 5, 40)));
    assert.strictEqual(r, null);
  });

  // LOCAL-day bucketing, not UTC-day-index
  // bucketing. Build a burst spread across every hour of ONE local calendar day
  // (2026-05-17), including the hours nearest local midnight on both ends — the hours
  // that straddle 00:00 UTC whenever the runner's TZ is offset from UTC (e.g. the dev
  // Mac, UTC+1 in summer). Under `Math.floor(t / DAY)` UTC-index bucketing, an
  // offset runner would split this single local day across TWO UTC-day buckets, so no
  // single bucket would reach the full 24-item count — the peak would fall (and
  // potentially miss MIN_ITEMS/MIN_FRAC). Under local bucketing, every timestamp shares one
  // LOCAL-midnight key regardless of TZ, so the full 24 land in one bucket.
  //
  // TZ-robustness of the two assertions below: the burst-stays-in-one-
  // bucket assertion (peakCount === 24) is true in EVERY timezone by construction (all
  // 24 timestamps share one local calendar day, so local bucketing always merges them,
  // proving the *mechanism* everywhere) — but it is NOT red-on-revert when the
  // runner IS UTC (local day == UTC day there, so UTC-index code would also keep
  // them in one bucket and still report 24). The peakDayMs-literal assertion IS
  // red-on-revert on any runner OFFSET from UTC (the dev Mac, UTC+1): reverting to
  // `Math.floor(t / DAY) * DAY` yields UTC midnight, which is a DIFFERENT ms value than
  // `new Date(2026, 4, 17).getTime()` (local midnight) whenever the runner isn't UTC. On
  // a UTC runner (CI) the two coincide and this assertion alone wouldn't catch the
  // revert — that TZ must be exercised by a mutation-revert check on an offset runner
  // (e.g. UTC+1).
  test('one-local-day burst spanning both sides of local midnight stays ONE bucket (LOCAL, not UTC, day)', () => {
    const burst = Array.from({ length: 24 }, (_, h) =>
      new Date(BASE_YEAR, BASE_MONTH, BASE_DATE, h, 30).getTime());   // every hour 00:30..23:30 local, one calendar day
    const r = structuredClone(detectBulkMigration(burst));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.peakCount, 24);               // TZ-invariant: proves the burst is treated as ONE local day
    assert.strictEqual(r.total, 24);
    assert.strictEqual(r.frac, 1);
    assert.strictEqual(r.peakDayMs, localDayMs(0));    // red-on-revert on any TZ-offset runner (e.g. the dev Mac)
  });
});

// ── multi-project detector (wiring: tests/advisory-registry-contract.spec.ts) ─────
// `count` rows in project `key` (with a key prefix so the prefix-fallback also resolves).
function proj(key, count) {
  return Array.from({ length: count }, (_, i) => ({ project: key, key: `${key}-${i + 1}` }));
}

describe('multi-project — pure detector (detectMultiProject)', () => {
  test('single project → null', () => {
    const r = structuredClone(detectMultiProject(proj('ALPHA', 40)));
    assert.strictEqual(r, null);
  });

  test('three material projects → fires, sorted by count desc', () => {
    const r = structuredClone(detectMultiProject([...proj('ALPHA', 50), ...proj('BETA', 10), ...proj('GAMMA', 8)]));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.count, 3);
    assert.strictEqual(r.total, 68);
    assert.deepStrictEqual(r.projects.map(p => p.key), ['ALPHA', 'BETA', 'GAMMA']);
  });

  test('MIN_ABS gate: a 4-item secondary project stays silent (1 material → null)', () => {
    const r = structuredClone(detectMultiProject([...proj('ALPHA', 100), ...proj('BETA', 4)]));
    assert.strictEqual(r, null);
  });

  test('MIN_FRAC gate is load-bearing: a 6-of-1006 stray link stays silent (abs-only would fire)', () => {
    // BETA has 6 (≥ MIN_ABS 5) but 6/1006 = 0.6% < 1% → not a material blend.
    const r = structuredClone(detectMultiProject([...proj('ALPHA', 1000), ...proj('BETA', 6)]));
    assert.strictEqual(r, null);
  });

  test('key-prefix fallback: rows with no project column resolve project from the key', () => {
    const rows = [
      ...Array.from({ length: 8 }, (_, i) => ({ key: `ALPHA-${i + 1}` })),
      ...Array.from({ length: 7 }, (_, i) => ({ key: `BETA-${i + 1}` })),
    ];
    const r = structuredClone(detectMultiProject(rows));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.count, 2);
    assert.deepStrictEqual(r.projects.map(p => p.key).sort(), ['ALPHA', 'BETA']);
  });

  test('keyless rows do NOT dilute the fraction gate (denominator = attributed rows)', () => {
    // 5 ALPHA + 5 BETA + 990 keyless rows. Anchored to rows.length (1000) each real
    // project is 0.5% < 1% and the blend is silently suppressed (the bug); anchored to
    // ATTRIBUTED rows (10) it's 50% → fires. Mutation-proof for the denominator fix.
    const rows = [
      ...proj('ALPHA', 5),
      ...proj('BETA', 5),
      ...Array.from({ length: 990 }, () => ({})),   // no project, no resolvable key
    ];
    const r = structuredClone(detectMultiProject(rows));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.count, 2);
    assert.strictEqual(r.total, 10);   // attributed rows, NOT 1000
    assert.deepStrictEqual(r.projects.map(p => p.key), ['ALPHA', 'BETA']);
  });
});

// ── partial-transition detector (wiring: tests/advisory-registry-contract.spec.ts) ───
const FROM = 'Status Transition.from';
const TO = 'Status Transition.to';
const DATE = 'Status Transition.date';
const PARENT = 'Status Transition';

describe('partial-transition — pure detector (detectPartialTransition)', () => {
  test('all three sub-fields present → null (correctly routes to transitions)', () => {
    const r = structuredClone(detectPartialTransition([PARENT, FROM, TO, DATE, 'Key', 'Status']));
    assert.strictEqual(r, null);
  });

  test('pure snapshot (no transition columns) → null', () => {
    const r = structuredClone(detectPartialTransition(
      ['Issue key', 'Summary', 'Status', 'Status Category', 'Created', 'Resolved', 'Labels', 'Labels_1']));
    assert.strictEqual(r, null);
  });

  test('parent + from + to but NO date → fires, names the missing .date', () => {
    const r = structuredClone(detectPartialTransition([PARENT, FROM, TO, 'Key', 'Status']));
    assert.notStrictEqual(r, null);
    assert.deepStrictEqual(r.missing, [DATE]);
    assert.deepStrictEqual(r.present, [FROM, TO]);
    assert.strictEqual(r.parentPresent, true);
  });

  test('sub-fields without the bare parent still fire (the signal is any sub-field)', () => {
    const r = structuredClone(detectPartialTransition([FROM, TO, 'Key']));
    assert.notStrictEqual(r, null);
    assert.deepStrictEqual(r.missing, [DATE]);
    assert.strictEqual(r.parentPresent, false);
  });

  test('lone parent column with zero sub-fields → fires (all three missing)', () => {
    const r = structuredClone(detectPartialTransition([PARENT, 'Key', 'Status']));
    assert.notStrictEqual(r, null);
    assert.deepStrictEqual(r.missing, [FROM, TO, DATE]);
  });
});

// ── CSV honesty detectors (wiring: tests/csv-honesty-advisories.spec.ts) ──────
const DAY = 86400000;

describe('export-recency — pure detector (detectExportRecency)', () => {
  test('older than 14 days → fires with the age', () => {
    const [edge, now] = [100 * DAY, 130 * DAY];
    const r = structuredClone(detectExportRecency(edge, now));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.ageDays, 30);
  });
  test('within 14 days → null (fresh)', () => {
    const [edge, now] = [130 * DAY, 130 * DAY + 5 * DAY];
    const r = structuredClone(detectExportRecency(edge, now));
    assert.strictEqual(r, null);
  });
  test('exactly 14 days → null (boundary is inclusive of fresh)', () => {
    const [edge, now] = [0, 14 * DAY];
    const r = structuredClone(detectExportRecency(edge, now));
    assert.strictEqual(r, null);
  });
  test('non-finite edge (dateless dataset) → null', () => {
    const r = structuredClone(detectExportRecency(-Infinity, 130 * DAY));
    assert.strictEqual(r, null);
  });
  // A stale (past) hit carries future:false so the renderer can branch copy.
  test('past staleness is tagged future:false', () => {
    const [edge, now] = [100 * DAY, 130 * DAY];
    const r = structuredClone(detectExportRecency(edge, now));
    assert.strictEqual(r.future, false);
  });
  // A FUTURE-dated export (edge ahead of now) is its own variant, not swallowed by the
  // past-only gate. Mutation guard: dropping the `ageDays < -FUTURE_DAYS` branch → these go null.
  test('edge >1 day in the future → fires with future:true', () => {
    const [edge, now] = [135 * DAY, 130 * DAY];
    const r = structuredClone(detectExportRecency(edge, now));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.future, true);
    assert.strictEqual(r.ageDays, -5);
  });
  test('edge within 1 day ahead (timezone jitter) → null', () => {
    // ~12h in the future: ageDays floors to -1, which is NOT < -FUTURE_DAYS(1) → no fire.
    const [edge, now] = [130 * DAY + DAY / 2, 130 * DAY];
    const r = structuredClone(detectExportRecency(edge, now));
    assert.strictEqual(r, null);
  });
});

describe('right-edge — pure helper (dataRightEdgeMs)', () => {
  test('picks the max across created, completion, and last transition', () => {
    const day = DAY;
    const edge = structuredClone(dataRightEdgeMs([
      { created: new Date(10 * day) },                                          // created-only
      { created: new Date(5 * day), resolved: new Date(40 * day) },             // completion is latest here
      { transitions: [{ at: 20 * day }, { at: 90 * day }] },                    // transition-only, last wins
    ]));
    assert.strictEqual(edge, 90 * DAY);   // the last transition is the true right edge
  });
  test('a fully dateless dataset → -Infinity (the +null===0 trap is guarded)', () => {
    const edge = structuredClone(dataRightEdgeMs([{ status: 'x' }, { type: 'Story' }]));
    assert.strictEqual(edge, -Infinity);   // NOT 0 — a null/undefined date must not register as epoch activity
  });
});

describe('header-recognition — pure detector (detectUnrecognisedHeaders)', () => {
  test('all rows missing created+category+type → fires', () => {
    const rows = Array.from({ length: 10 }, () => ({ status: 'In Arbeit' }));   // German Status present, rest empty
    const r = structuredClone(detectUnrecognisedHeaders(rows));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.frac, 1);
  });
  test('recognised English rows → null (created present is the anchor)', () => {
    const rows = Array.from({ length: 10 }, () => ({ created: new Date('2025-01-01'), statusCategory: 'Done', type: 'Story' }));
    const r = structuredClone(detectUnrecognisedHeaders(rows));
    assert.strictEqual(r, null);
  });
  test('valid transition shape (created present, no type) → null', () => {
    // The transition export legitimately lacks Issue Type; Created is the anchor that
    // keeps it from being flagged as unrecognised. Mutation-proof for the anchor choice.
    const rows = Array.from({ length: 10 }, () => ({ created: new Date('2025-01-01'), statusCategory: 'In Progress', type: '' }));
    const r = structuredClone(detectUnrecognisedHeaders(rows));
    assert.strictEqual(r, null);
  });
  test('below 90% → null (a few unparsed rows are not a recognition failure)', () => {
    const rows = [
      ...Array.from({ length: 8 }, () => ({ created: new Date('2025-01-01'), statusCategory: 'Done', type: 'Story' })),
      ...Array.from({ length: 2 }, () => ({ status: 'x' })),   // 20% unparsed
    ];
    const r = structuredClone(detectUnrecognisedHeaders(rows));
    assert.strictEqual(r, null);
  });
});

describe('scrum-board — pure detector (detectScrumBoard)', () => {
  test('≥50% carry Sprint data → fires', () => {
    const rows = [
      ...Array.from({ length: 6 }, () => ({ sprints: ['Sprint 4'] })),
      ...Array.from({ length: 4 }, () => ({ sprints: [] })),
    ];
    const r = structuredClone(detectScrumBoard(rows));
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.withSprint, 6);
  });
  test('Kanban board (no Sprint data) → null', () => {
    const rows = Array.from({ length: 10 }, () => ({ sprints: [] }));
    const r = structuredClone(detectScrumBoard(rows));
    assert.strictEqual(r, null);
  });
  test('below 50% → null', () => {
    const rows = [
      ...Array.from({ length: 4 }, () => ({ sprints: ['Sprint 1'] })),
      ...Array.from({ length: 6 }, () => ({ sprints: [] })),
    ];
    const r = structuredClone(detectScrumBoard(rows));
    assert.strictEqual(r, null);
  });
});

describe('left-censored — pure detector (detectLeftCensored)', () => {
  // A status-name → category resolver for the synthetic rows below.
  const catMap = { 'Backlog': 'todo', 'In Progress': 'active', 'Review': 'wait', 'Done': 'done' };
  const censored = (rows, m) => structuredClone(detectLeftCensored(rows, n => m[n]));

  test('≥15% start from a committed category → fires', () => {
    const rows = [
      // 3 of 10 issues start mid-flow (first transition `from` is committed) → 30%
      ...Array.from({ length: 3 }, () => ({ transitions: [{ from: 'In Progress', to: 'Review' }] })),
      ...Array.from({ length: 7 }, () => ({ transitions: [{ from: 'Backlog', to: 'In Progress' }] })),
    ];
    const r = censored(rows, catMap);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.censored, 3);
    assert.strictEqual(r.total, 10);
  });
  test('empty first `from` (creation event) is NOT censored', () => {
    // Without the explicit empty-`from` guard, catOf('') would default to active and
    // miscount every creation row. Mutation-proof: all empty-from → null.
    const rows = Array.from({ length: 10 }, () => ({ transitions: [{ from: '', to: 'Backlog' }] }));
    const r = censored(rows, catMap);
    assert.strictEqual(r, null);
  });
  test('all start from To Do → null (complete history)', () => {
    const rows = Array.from({ length: 10 }, () => ({ transitions: [{ from: 'Backlog', to: 'In Progress' }] }));
    const r = censored(rows, catMap);
    assert.strictEqual(r, null);
  });
  test('rows with no timeline are not counted (total = timeline rows)', () => {
    const rows = [
      ...Array.from({ length: 2 }, () => ({ transitions: [{ from: 'In Progress', to: 'Done' }] })),
      ...Array.from({ length: 8 }, () => ({ transitions: [] })),
    ];
    const r = censored(rows, catMap);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.total, 2);   // the 8 timeline-less rows are excluded
    assert.strictEqual(r.censored, 2);
  });
});

// ── CFD dysfunction detector (wiring: tests/advisory-registry-contract.spec.ts) ───
// Build a daily bucket array (oldest → newest) like cfdDailyBuckets emits. `wip` and
// `resolved` are what the detector reads; `created` = resolved + wip keeps it coherent;
// `date` is unused by the detector but included for shape fidelity.
function buckets(spec) {
  return spec.map((b, i) => ({ date: new Date(i * 86400000), created: b.resolved + b.wip, resolved: b.resolved, wip: b.wip }));
}
// n days, wip from `wipFn(day)`, resolved from `resFn(day)` (default: a steady ramp so
// "delivered across the window" is large → the delivery-stall signal stays OFF unless a
// test deliberately flattens it).
function series(n, wipFn, resFn = d => d) {
  return buckets(Array.from({ length: n }, (_, d) => ({ wip: wipFn(d), resolved: resFn(d) })));
}

describe('CFD dysfunction — pure detector (detectCfdDysfunction)', () => {
  test('wip-creep fires on a band that widened ≥5 items / ≥50% and HELD', () => {
    const r = structuredClone(detectCfdDysfunction(series(42, d => (d < 21 ? 10 : 20))));   // first half wip 10, second half 20
    assert.notStrictEqual(r, null);
    const creep = r.signals.find(s => s.kind === 'wip-creep');
    assert.ok(creep);
    assert.strictEqual(creep.startWip, 10);
    assert.strictEqual(creep.endWip, 20);
    assert.strictEqual(creep.growth, 10);
    assert.strictEqual(creep.days, 21);            // every second-half day sits above the baseline
    // delivered across the window is large (steady ramp) → no delivery-stall
    assert.strictEqual(r.signals.some(s => s.kind === 'delivery-stall'), false);
  });

  test('healthy flat band → null (no widening, plenty delivered)', () => {
    const r = structuredClone(detectCfdDysfunction(series(42, () => 15)));
    assert.strictEqual(r, null);
  });

  test('declining band (WIP shrinking) → null', () => {
    const r = structuredClone(detectCfdDysfunction(series(42, d => 20 - Math.floor(d / 4))));
    assert.strictEqual(r, null);
  });

  test('absolute floor: a band that grows by <5 items does NOT fire (toy board)', () => {
    // 3 → 6 is +100% but only +3 items → below WIP_MIN_ABS (5). Mutation-proofs the abs gate.
    const r = structuredClone(detectCfdDysfunction(series(42, d => (d < 21 ? 3 : 6))));
    assert.strictEqual(r, null);
  });

  test('relative floor: a band that grows by <50% does NOT fire', () => {
    // 100 → 120 is +20 items but only +20% → below WIP_MIN_REL (0.5). Mutation-proofs the rel gate.
    const r = structuredClone(detectCfdDysfunction(series(42, d => (d < 21 ? 100 : 120))));
    assert.strictEqual(r, null);
  });

  test('"held" gate: a band that spiked then fell back below baseline does NOT fire', () => {
    // Second half averages high (≥50% up) but dips to 8 < first-half mean 10 on one day →
    // secondTrough < firstWip → not a sustained widening. Mutation-proofs the trough clause.
    const r = structuredClone(detectCfdDysfunction(series(42, d => (d < 21 ? 10 : (d === 30 ? 8 : 22)))));
    assert.strictEqual(r, null);
  });

  test('too little history (< 21 days) → null even when clearly widening', () => {
    const r = structuredClone(detectCfdDysfunction(series(20, d => (d < 10 ? 10 : 30))));
    assert.strictEqual(r, null);
  });

  test('delivery-stall fires on a LIVE board: arrivals continue, ~nothing completes', () => {
    // 50 days so the trailing 42-day window has REAL pre-window history: in-window deltas
    // are measured against the bucket just BEFORE the window (delivered/arrived = cumulative
    // change WITHIN the window, inclusive of its first day). Resolved flat at 5 throughout →
    // delivered-in-window 0; wip nudges 20→23 at day 29 → created climbs 25→28 across the
    // window (arrivals=3, board is live); climb is <5 items so it's a stall, NOT creep.
    const r = structuredClone(detectCfdDysfunction(series(50, d => (d < 29 ? 20 : 23), () => 5)));
    assert.notStrictEqual(r, null);
    const stall = r.signals.find(s => s.kind === 'delivery-stall');
    assert.ok(stall);
    assert.strictEqual(stall.endWip, 23);
    assert.strictEqual(stall.delivered, 0);
    assert.strictEqual(r.signals.some(s => s.kind === 'wip-creep'), false);  // grew <5 items → no creep
  });

  test('off-by-one: deliveries on the FIRST window day are counted (not dropped)', () => {
    // Cumulative resolved jumps 0→2 on the first day of the trailing window (day 8 of 50),
    // then stays flat. The in-window delivered count is buckets[last] − buckets[day-before-
    // window] = 2 − 0 = 2 — the day-0 delivery is INSIDE the window. An off-by-one
    // (last − win[0]) would exclude it and report delivered = 0. Pool is large (wip 40) so the
    // cap (round(40·0.05)=2) still admits the stall; arrivals=2 keeps the board live.
    const r = structuredClone(detectCfdDysfunction(series(50, () => 40, d => (d < 8 ? 0 : 2))));
    assert.notStrictEqual(r, null);
    const stall = r.signals.find(s => s.kind === 'delivery-stall');
    assert.ok(stall);
    assert.strictEqual(stall.delivered, 2);   // buggy off-by-one → 0
  });

  test('STALE EXPORT: a flat tail with NO arrivals does NOT fire (the false-positive guard)', () => {
    // Flat wip 20, flat resolved → created is also flat (arrivals=0). cfdDailyBuckets extends
    // its right edge to today whenever WIP exists, so an OLD export with open items produces
    // exactly this synthetic flat tail. 50 days so the trailing window has a pre-window
    // baseline: created flat through it → in-window arrivals = 0. Pool (20) and delivered cap
    // are both satisfied, so ONLY the arrivals gate suppresses the stall — mutation-proofs
    // STALL_MIN_ARRIVED. Without it this false-fires "delivery has stalled".
    const r = structuredClone(detectCfdDysfunction(series(50, () => 20, () => 5)));
    assert.strictEqual(r, null);
  });

  test('delivery-stall gated off when the in-flight pool is small (< 8)', () => {
    // Live board (wip 5→6 → arrivals present) but the pool stays below STALL_MIN_WIP.
    // Isolates the min-pool gate (the arrivals gate is satisfied). Mutation-proofs STALL_MIN_WIP.
    const r = structuredClone(detectCfdDysfunction(series(42, d => (d < 21 ? 5 : 6), () => 5)));
    assert.strictEqual(r, null);
  });

  test('delivery-stall gated off when work IS completing (above the cap)', () => {
    // Flat wip 20 but resolved climbs by >cap across the window → not stalled. Mutation-proofs the delivered cap.
    const r = structuredClone(detectCfdDysfunction(series(42, () => 20, d => d)));
    assert.strictEqual(r, null);
  });

  test('both signals fire together: widening band AND flat Done line', () => {
    const r = structuredClone(detectCfdDysfunction(series(42, d => (d < 21 ? 10 : 20), () => 0)));
    assert.notStrictEqual(r, null);
    const kinds = r.signals.map(s => s.kind).sort();
    assert.deepStrictEqual(kinds, ['delivery-stall', 'wip-creep']);
  });
});

// ── date-parse advisory (wiring: tests/localization.spec.ts) ───────────────
describe('date-parse advisory (detectUnparseableDates)', () => {
  test('pure: enough unreadable month-name dates fire; parseable/numeric/below-threshold stay null', () => {
    const cols = ['Created'];
    const french = n => Array.from({ length: n }, () => ({ Created: '12/janv./26 10:00' }));
    const english = n => Array.from({ length: n }, () => ({ Created: '28/Oct/21 9:47 AM' }));
    const numeric = n => Array.from({ length: n }, () => ({ Created: '12/05/2025 10:00' }));
    // A RECOGNISED month token ("Feb") but an impossible day — parseJiraDate drops
    // it at local construction, so this must be counted too, not just an unreadable token.
    const overflow = n => Array.from({ length: n }, () => ({ Created: '31/Feb/26' }));
    const out = {
      sixFrench: structuredClone(detectUnparseableDates(french(6), cols)),       // 6 shaped, 6 failed → fires
      allEnglish: structuredClone(detectUnparseableDates(english(6), cols)),     // shaped but all parse → null
      numericOnly: structuredClone(detectUnparseableDates(numeric(6), cols)),    // not month-name shaped → null
      twoFrench: structuredClone(detectUnparseableDates(french(2), cols)),       // shaped < MIN_ABS(3) → null
      oneOfSix: structuredClone(detectUnparseableDates([...english(5), ...french(1)], cols)), // failed 1 < MIN_ABS → null
      noCols: structuredClone(detectUnparseableDates(french(6), ['Summary'])),   // no recognised date column → null
      sixOverflow: structuredClone(detectUnparseableDates(overflow(6), cols)),   // valid token, impossible day → all 6 counted
    };
    assert.notEqual(out.sixFrench, null);
    assert.equal(out.sixFrench.failed, 6);
    assert.equal(out.sixFrench.shaped, 6);
    assert.equal(out.allEnglish, null);
    assert.equal(out.numericOnly, null);
    assert.equal(out.twoFrench, null);
    assert.equal(out.oneOfSix, null);
    assert.equal(out.noCols, null);
    assert.notEqual(out.sixOverflow, null);
    assert.equal(out.sixOverflow.failed, 6);
  });

  // A large ABSOLUTE number of unreadable dates fires even as a MINORITY (below the 50%
  // fraction gate). Without the MIN_ABS_LOUD OR-branch a real minority stays silent though
  // dozens of items drop out of every date view. Mutation guard: remove `|| failed >=
  // MIN_ABS_LOUD` (revert to the frac-only gate) → minorityButLoud goes null.
  test('pure: a sizeable minority of unreadable dates still fires (absolute-drop gate)', () => {
    const cols = ['Created'];
    const french = n => Array.from({ length: n }, () => ({ Created: '12/janv./26 10:00' }));
    const english = n => Array.from({ length: n }, () => ({ Created: '28/Oct/21 9:47 AM' }));
    const out = {
      minorityButLoud: structuredClone(detectUnparseableDates([...english(200), ...french(30)], cols)), // 30/230 = 13% < 50% but ≥25 → fires
      minorityQuiet: structuredClone(detectUnparseableDates([...english(200), ...french(10)], cols)),    // 10/210 = 5% < 50% and <25 → null
    };
    assert.notEqual(out.minorityButLoud, null);
    assert.equal(out.minorityButLoud.failed, 30);
    assert.equal(out.minorityQuiet, null);
  });
});

// ── completed-before-created detector (wiring: tests/cycle-lead-durations.spec.ts) ──
// A delivered row whose completion date is earlier than its Created date has no Lead Time. The
// count is over the rows handed in (the registry hands it every delivered row of the export).
// Expected values by construction: three delivered rows, exactly one reversed.
describe('completed-before-created — pure detector (detectCompletedBeforeCreated)', () => {
  const DAY = 86400000;
  const created = new Date(2025, 0, 10);
  const row = (key, completedOffsetDays, withCreated = true) => ({
    key, created: withCreated ? created : null, resolved: new Date(+created + completedOffsetDays * DAY), statusCategoryChanged: null,
  });

  test('completed-before-created detector counts delivered items completed before Created', () => {
    const reversed = row('R-1', -5);
    const equal = row('R-2', 0);
    const normal = row('R-3', 4);
    const noCreated = row('R-4', -5, false);
    // The reversed row is counted once; an equal-dates row and a normal row are not.
    assert.deepEqual(structuredClone(detectCompletedBeforeCreated([reversed, equal, normal])), { count: 1, delivered: 3 });
    // No reversed row: null.
    assert.strictEqual(structuredClone(detectCompletedBeforeCreated([equal, normal])), null);
    // A delivered row with no Created has nothing to be earlier than: not counted.
    assert.strictEqual(structuredClone(detectCompletedBeforeCreated([noCreated, normal])), null);
    assert.deepEqual(structuredClone(detectCompletedBeforeCreated([reversed, noCreated, normal])), { count: 1, delivered: 3 });
  });
});
