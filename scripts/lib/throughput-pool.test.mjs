import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

process.env.TZ = 'Europe/London';

const source = ['02c-transition-flow', '02h-normalized-issues', '05b-throughput-pool']
  .map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { MAX_PERIOD_BUCKETS, gapFilledPeriodAxis, throughputBucketsForRows, bucketByPeriod } = vm.runInNewContext(
  `${source}\n;({ MAX_PERIOD_BUCKETS, gapFilledPeriodAxis, throughputBucketsForRows, bucketByPeriod })`,
);

// ── throughput bucket cap (wiring: tests/throughput-bucket-cap.spec.ts) ───────
// All dates built at LOCAL midnight via setDate so the assertions are DST-robust (the
// helper's forward walk is calendar-stepped, so window length + boundaries are exact;
// only the dropped COUNT is from an approximate ms-division, hence asserted as > 0).
describe('Gap-fill bucket cap keeps the most recent periods (cluster G)', () => {
  test('gapFilledPeriodAxis: left-truncates a long span, passes a short one through', () => {
    const MAX = MAX_PERIOD_BUCKETS;
    // Span MAX+200 daily periods -> must truncate, keeping the most recent MAX.
    const last = new Date(2020, 0, 1);                 // local midnight
    const first = new Date(last); first.setDate(first.getDate() - (MAX + 199));
    const expFirstKept = new Date(last); expFirstKept.setDate(expFirstKept.getDate() - (MAX - 1));
    const axis = gapFilledPeriodAxis([+first, +last], 'day');

    // Short span (10 periods) -> untouched, no dropped flag.
    const sLast = new Date(2019, 5, 15);
    const sFirst = new Date(sLast); sFirst.setDate(sFirst.getDate() - 10);
    const axis2 = gapFilledPeriodAxis([+sFirst, +sLast], 'day');

    assert.strictEqual(axis.length, MAX);          // exactly MAX recent buckets kept
    assert.ok(axis.dropped > 0);
    // Exact omitted count: the input is a calendar-stepped span of MAX+200 daily
    // periods (first = last - (MAX+199) days, inclusive), capped at MAX, so exactly
    // 200 front periods are dropped. Computed from the synthetic span the test built,
    // NOT from the axis the helper returned — so under-reporting by one goes red.
    assert.strictEqual(axis.dropped, 200);
    assert.strictEqual(axis[axis.length - 1].getTime() === +last, true);      // newest period retained
    assert.strictEqual(axis[0].getTime() === +expFirstKept, true);     // window starts MAX-1 periods before newest
    assert.strictEqual(axis2.length, 11);        // 10-day span inclusive = 11 buckets
    assert.strictEqual(axis2.dropped, undefined);
    assert.strictEqual(axis2[0].getTime() === +sFirst, true);
    assert.strictEqual(axis2[axis2.length - 1].getTime() === +sLast, true);
  });

  test('gapFilledPeriodAxis: WEEKLY span left-truncates on a 7-day step (stepDays=7 branch)', () => {
    const DAY = 86400000; // ms in a day — drives the independent offset arithmetic
    const MAX = MAX_PERIOD_BUCKETS;
    const N = 50; // overshoot the cap by 50 weekly buckets so truncation fires
    // Span MAX+N-1 weeks (MAX+N weekly keys, inclusive). Build both ends via setDate
    // so the calendar walk is DST-robust and matches the helper's forward walk.
    const last = new Date(2020, 0, 1); // local midnight
    const first = new Date(last); first.setDate(first.getDate() - 7 * (MAX + N - 1));
    // Expected first KEPT week, computed INDEPENDENTLY of the helper's keep-recent
    // offset: newest minus 7*(MAX-1) days. Asserted two ways — a DST-robust calendar
    // walk AND a DAY-in-ms span — so a wrong weekly offset can't slip past either.
    const expFirstKept = new Date(last); expFirstKept.setDate(expFirstKept.getDate() - 7 * (MAX - 1));
    const expSpanMs = 7 * (MAX - 1) * DAY; // last - axis[0], in ms (no DST in this window)

    const axis = gapFilledPeriodAxis([+first, +last], 'week');

    assert.strictEqual(axis.length, MAX);             // exactly MAX recent weekly buckets kept
    assert.strictEqual(axis.dropped, N);           // the N front weeks beyond the cap dropped
    assert.strictEqual(axis[axis.length - 1].getTime() === +last, true);         // newest week retained
    assert.strictEqual(axis[0].getTime() === +expFirstKept, true); // axis[0] === last - 7*(MAX-1) days
    assert.strictEqual((+last - axis[0].getTime()) === expSpanMs, true);   // ...same fact, via the DAY-in-ms constant
    // adjacent buckets are exactly one week apart (confirms the 7-day step)
    assert.strictEqual((axis[1].getTime() - axis[0].getTime()) === 7 * DAY, true);        // weekly cadence (stepDays=7)
  });

  test('throughputBucketsForRows keeps the recent completion and drops the old one', () => {
    const MAX = MAX_PERIOD_BUCKETS;
    // Two completions spanning > MAX days: a recent one and a far-older one.
    const recent = new Date(2020, 0, 1);
    const old = new Date(recent); old.setDate(old.getDate() - (MAX + 199));
    // throughputBucketsForRows buckets on getCompletionDate(r) = resolved || SCC.
    const res = throughputBucketsForRows([{ resolved: old }, { resolved: recent }], 'day');
    const total = res.reduce((s, b) => s + b.count, 0);

    // Short span: both completions survive.
    const a = new Date(2019, 5, 1);
    const b = new Date(a); b.setDate(b.getDate() + 10);
    const res2 = throughputBucketsForRows([{ resolved: a }, { resolved: b }], 'day');

    // Jan 6 and Jan 7 are separate days in the same Monday-start week.
    const calendarRows = [{ resolved: new Date(2025, 0, 6) }, { resolved: new Date(2025, 0, 7) }];
    const daily = structuredClone(throughputBucketsForRows(calendarRows, 'day').map(bucket => bucket.count));
    const weekly = structuredClone(throughputBucketsForRows(calendarRows, 'week').map(bucket => bucket.count));
    const rawPeriod = structuredClone(throughputBucketsForRows(calendarRows, {}).map(bucket => bucket.count));
    const undated = structuredClone(throughputBucketsForRows([{ resolved: null }], 'day'));

    assert.strictEqual(res.length, MAX);
    // Exact dropped count pinned on the CONSUMER path too. throughputBucketsForRows
    // forwards axis.dropped (index.html:6226); two completions spanning MAX+199 days
    // = MAX+200 daily periods, capped at MAX, so exactly 200 front periods are dropped.
    // Test 1 pins this on gapFilledPeriodAxis directly; this pins the forward-propagation,
    // so a `result.dropped = axis.dropped - 1` regression at 6226 reddens HERE but not test 1.
    assert.strictEqual(res.dropped, 200);
    assert.strictEqual(res[res.length - 1].count, 1);        // recent completion kept...
    assert.strictEqual(res[res.length - 1].date.getTime() === +recent, true);
    assert.strictEqual(total, 1);            // ...and the old one was the dropped bucket
    assert.strictEqual(res2.length, 11);
    assert.strictEqual(res2.dropped, undefined);
    assert.strictEqual(res2.reduce((s, b) => s + b.count, 0), 2);       // both kept when span is short
    assert.deepStrictEqual(daily, [1, 1]);
    assert.deepStrictEqual(weekly, [2]);
    assert.deepStrictEqual(rawPeriod, [2]);
    assert.deepStrictEqual(undated, []);
  });
});

// Guards bucketByPeriod — the FRONT-half companion to gapFilledPeriodAxis:
// group rows by dateAccessor(row) into a period bucket, gap-fill onto the shared
// keep-recent axis, and fold each bucket via reducer(date, bucketRows). Its two
// callers (arrivalBuckets, buildFailureDemandBuckets) both go through it — this pins the shared primitive directly so a regression in
// the sort, gap-fill, reducer application, or .dropped forwarding shows up here
// independent of either caller's own specs. (Counterpart of tests/bucket-by-period.spec.ts;
// the first test also stays there as the calculation's named browser test.)
describe('bucketByPeriod', () => {
  test('sorts unsorted input, gap-fills an interior gap, and applies the reducer', () => {
    // 4 rows at day 0, 5, 2, 5 (UNSORTED, interior gap at days 1, 3, 4) — the
    // count reducer folds each bucket to its row count. Hand-computed expectation:
    // day0=1, day1=0 (gap), day2=1, day3=0, day4=0, day5=2 (two rows share the day).
    const base = new Date(2021, 0, 1); // local midnight
    const at = (n) => { const d = new Date(base); d.setDate(d.getDate() + n); return d; };
    const rows = [
      { created: at(0) },
      { created: at(5) },
      { created: at(2) },
      { created: at(5) },
    ];
    const res = bucketByPeriod(rows, (r) => r.created, 'day',
      (date, rs) => ({ date, count: rs.length }));
    const counts = structuredClone(res.map((b) => b.count));

    assert.deepStrictEqual(counts, [1, 0, 1, 0, 0, 2]);
  });

  test('a falsy-accessor row is skipped, and the left-truncation .dropped marker is forwarded', () => {
    const MAX = MAX_PERIOD_BUCKETS;
    // Two rows spanning MAX+4 days apart (inclusive span = MAX+5 daily periods),
    // so the keep-recent axis truncates the front by exactly 5 periods. A third
    // row with no created date must be skipped entirely (falsy accessor).
    const last = new Date(2021, 0, 1); // local midnight
    const first = new Date(last); first.setDate(first.getDate() - (MAX + 4));
    const rows = [{ created: first }, { created: last }, { created: null }];
    const res = bucketByPeriod(rows, (r) => r.created, 'day',
      (date, rs) => ({ date, count: rs.length }));
    const r = {
      MAX,
      len: res.length,
      dropped: res.dropped,
      lastCount: res[res.length - 1].count,
      lastIsLast: res[res.length - 1].date.getTime() === +last,
      frontCount: res[0].count,
    };

    assert.strictEqual(r.len, r.MAX);
    // Exact dropped count from the synthetic span (MAX+5 periods capped at MAX),
    // computed independently of the axis the helper returned.
    assert.strictEqual(r.dropped, 5);
    assert.strictEqual(r.lastCount, 1);
    assert.strictEqual(r.lastIsLast, true);
    assert.strictEqual(r.frontCount, 0); // the earliest row was truncated away
  });
});

// Hand-counted, Monday-start weeks: Sun 5 Jan 2025 closes the week of Mon 30 Dec 2024; Mon 6, Tue 7 and
// Sun 12 Jan fall in the week of Mon 6 Jan (3); the week of Mon 13 Jan holds none (gap-filled 0); Mon 20 Jan opens the last.
test('weekly throughput counts each completion in its Monday-start week and gap-fills an empty week with zero', () => {
  const rows = [5, 6, 7, 12, 20].map(d => ({ resolved: new Date(2025, 0, d) }));
  const weeks = structuredClone(throughputBucketsForRows(rows, 'week').map(b => [b.date.getTime(), b.count]));
  assert.deepStrictEqual(weeks, [
    [+new Date(2024, 11, 30), 1], [+new Date(2025, 0, 6), 3], [+new Date(2025, 0, 13), 0], [+new Date(2025, 0, 20), 1],
  ]);
});
