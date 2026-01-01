import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// 02c supplies MS_PER_DAY, which 05b's gapFilledPeriodAxis reads.
const source = ['02c-transition-flow', '02d-percentiles', '05b-throughput-pool', '06-metrics', '06c-engineering-flow']
  .map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { reviewResponseRecords, engineeringTrend, changeLeadTimeRecords, deploymentFrequencyRecords, percentile } =
  vm.runInNewContext(`${source}\n;({ reviewResponseRecords, engineeringTrend, changeLeadTimeRecords, deploymentFrequencyRecords, percentile })`);

const NO_WINDOW = { from: null, to: null };
const READ_AT = Date.parse('2026-09-01T00:00:00Z');
const pull = (number, fields) => ({ id: `PR_${number}`, number, state: 'OPEN', createdAt: '2026-07-01T00:00:00Z',
  readyAt: null, firstResponseAt: null, returnedToDraft: false, mergedAt: null, closedAt: null, evidence: 'read', ...fields });
const member = (nameWithOwner, pullRequests, capped = false) => ({ nameWithOwner,
  engineeringFlow: { readAt: '2026-09-01T00:00:00Z', reviews: { status: 'read', capped, oldestCreatedAt: '2026-07-01T00:00:00Z', pullRequests } } });
// Plain objects copied across the vm boundary compare by value.
const plain = value => JSON.parse(JSON.stringify(value));

test('review response classifies and times pull requests against hand-worked values', () => {
  // #1 ready 08-03 09:00, first review 08-03 21:00: 12 h = 0.5 day, a timed sample.
  // #2 a draft that was never ready: counted as a draft.
  // #3 ready 08-05 09:00 but reviewed 08-04 09:00: responded to while a draft, counted and not timed.
  // #4 open, ready 08-30 00:00, no review, read at 09-01 00:00: still waiting 2 days.
  // #5 closed 08-12 09:00 with no review: closed with no review response.
  // #6 draft history beyond the read: rule 1 comes first, so it is not timed (not a draft) with its reason.
  const flow = member('octo-team/flow', [
    pull(1, { state: 'MERGED', readyAt: '2026-08-03T09:00:00Z', firstResponseAt: '2026-08-03T21:00:00Z', mergedAt: '2026-08-04T09:00:00Z', closedAt: '2026-08-04T09:00:00Z' }),
    pull(2),
    pull(3, { state: 'MERGED', readyAt: '2026-08-05T09:00:00Z', firstResponseAt: '2026-08-04T09:00:00Z', mergedAt: '2026-08-06T09:00:00Z', closedAt: '2026-08-06T09:00:00Z' }),
    pull(4, { readyAt: '2026-08-30T00:00:00Z' }),
    pull(5, { state: 'CLOSED', readyAt: '2026-08-10T09:00:00Z', closedAt: '2026-08-12T09:00:00Z' }),
    pull(6, { evidence: 'draft-history-capped' }),
  ]);
  const result = reviewResponseRecords([flow], NO_WINDOW, READ_AT);
  assert.deepEqual(plain(result.samples), [{ days: 0.5, at: Date.parse('2026-08-03T21:00:00Z'), key: 'octo-team/flow#1' }]);
  assert.deepEqual(plain(result.waiting), [{ key: 'octo-team/flow#4', days: 2 }]);
  assert.deepEqual(plain(result.notTimed), [{ key: 'octo-team/flow#6', reason: 'draft-history-capped' }]);
  assert.deepEqual(plain(result.counts), { total: 6, timed: 1, waiting: 1, closedNoResponse: 1, draft: 1, respondedWhileDraft: 1, notTimed: 1, returnedToDraft: 0 });
  assert.deepEqual(plain(result.coverage), [{ repository: 'octo-team/flow', status: 'read', capped: false, oldestCreatedAt: '2026-07-01T00:00:00Z' }]);
});

test('review response dates samples by first response and keeps still waiting outside the date range', () => {
  const window = { from: new Date('2026-08-10T00:00:00Z'), to: new Date('2026-08-20T23:59:59.999Z') };
  // A ready 08-01 09:00, first review 08-12 09:00: 11 days, dated 08-12, inside the range though ready before it.
  // B ready 08-15 09:00, first review 08-25 09:00: dated 08-25, outside the range though ready inside it.
  // C open, ready 08-02 00:00, read at 09-01 00:00: waiting 30 days, a stock the range ignores.
  // D closed 08-18 with no review: dated by closure, inside. E closed 08-25: outside. F a draft: undated, always counted.
  const flow = member('octo-team/flow', [
    pull(1, { state: 'MERGED', readyAt: '2026-08-01T09:00:00Z', firstResponseAt: '2026-08-12T09:00:00Z', mergedAt: '2026-08-13T09:00:00Z', closedAt: '2026-08-13T09:00:00Z' }),
    pull(2, { state: 'MERGED', readyAt: '2026-08-15T09:00:00Z', firstResponseAt: '2026-08-25T09:00:00Z', mergedAt: '2026-08-26T09:00:00Z', closedAt: '2026-08-26T09:00:00Z' }),
    pull(3, { readyAt: '2026-08-02T00:00:00Z' }),
    pull(4, { state: 'CLOSED', readyAt: '2026-08-10T09:00:00Z', closedAt: '2026-08-18T09:00:00Z' }),
    pull(5, { state: 'CLOSED', readyAt: '2026-08-10T09:00:00Z', closedAt: '2026-08-25T09:00:00Z' }),
    pull(6),
  ]);
  const older = { nameWithOwner: 'octo-team/older' };
  const budget = { nameWithOwner: 'octo-team/limited', engineeringFlow: { readAt: '2026-09-01T00:00:00Z', reviews: { status: 'unavailable', reason: 'budget', reset: '2026-09-01T01:00:00Z' } } };
  const result = reviewResponseRecords([flow, older, budget], window, READ_AT);
  assert.deepEqual(plain(result.samples), [{ days: 11, at: Date.parse('2026-08-12T09:00:00Z'), key: 'octo-team/flow#1' }]);
  assert.deepEqual(plain(result.waiting), [{ key: 'octo-team/flow#3', days: 30 }]);
  assert.deepEqual(plain(result.counts), { total: 4, timed: 1, waiting: 1, closedNoResponse: 1, draft: 1, respondedWhileDraft: 0, notTimed: 0, returnedToDraft: 0 });
  assert.deepEqual(plain(result.coverage), [
    { repository: 'octo-team/flow', status: 'read', capped: false, oldestCreatedAt: '2026-07-01T00:00:00Z' },
    { repository: 'octo-team/older', status: 'unavailable', reason: 'not-read', reset: null },
    { repository: 'octo-team/limited', status: 'unavailable', reason: 'budget', reset: '2026-09-01T01:00:00Z' },
  ]);
});

test('review response keeps a real zero and gives no sample for empty input', () => {
  const none = reviewResponseRecords([], NO_WINDOW, READ_AT);
  assert.deepEqual(plain(none), { samples: [], waiting: [], notTimed: [],
    counts: { total: 0, timed: 0, waiting: 0, closedNoResponse: 0, draft: 0, respondedWhileDraft: 0, notTimed: 0, returnedToDraft: 0 }, coverage: [] });
  const empty = reviewResponseRecords([member('octo-team/flow', [])], NO_WINDOW, READ_AT);
  assert.deepEqual(plain(empty.samples), []);
  assert.equal(empty.counts.total, 0);
  assert.equal(empty.coverage.length, 1);
  // A review at the very instant of ready is a real 0 days, kept; two reviews at one instant are two samples (ties).
  const at = '2026-08-03T09:00:00Z';
  const ties = reviewResponseRecords([member('octo-team/flow', [
    pull(1, { readyAt: at, firstResponseAt: at }),
    pull(2, { readyAt: at, firstResponseAt: at }),
  ])], NO_WINDOW, READ_AT);
  assert.deepEqual(plain(ties.samples), [
    { days: 0, at: Date.parse(at), key: 'octo-team/flow#1' },
    { days: 0, at: Date.parse(at), key: 'octo-team/flow#2' },
  ]);
  assert.equal(ties.counts.timed, 2);
  const single = reviewResponseRecords([member('octo-team/flow', [pull(1, { readyAt: at, firstResponseAt: '2026-08-04T09:00:00Z' })])], NO_WINDOW, READ_AT);
  assert.deepEqual(plain(single.samples), [{ days: 1, at: Date.parse('2026-08-04T09:00:00Z'), key: 'octo-team/flow#1' }]);
});

test('review response records count timed pull requests that returned to draft', () => {
  const window = { from: new Date('2026-08-10T00:00:00Z'), to: new Date('2026-08-20T23:59:59.999Z') };
  // #1 timed in range and returned to draft: counted. #2 timed in range, never returned: not counted.
  // #3 returned to draft but its first review (08-25) is outside the range: not timed, so not counted.
  // #4 open and still waiting with returnedToDraft true: waiting is not timed, so not counted.
  // The count is a sub-count of timed: total is 3 (two timed and one waiting) with or without it.
  const flow = member('octo-team/flow', [
    pull(1, { state: 'MERGED', readyAt: '2026-08-11T09:00:00Z', firstResponseAt: '2026-08-12T09:00:00Z', returnedToDraft: true, mergedAt: '2026-08-13T09:00:00Z', closedAt: '2026-08-13T09:00:00Z' }),
    pull(2, { state: 'MERGED', readyAt: '2026-08-11T09:00:00Z', firstResponseAt: '2026-08-12T09:00:00Z', mergedAt: '2026-08-13T09:00:00Z', closedAt: '2026-08-13T09:00:00Z' }),
    pull(3, { state: 'MERGED', readyAt: '2026-08-15T09:00:00Z', firstResponseAt: '2026-08-25T09:00:00Z', returnedToDraft: true, mergedAt: '2026-08-26T09:00:00Z', closedAt: '2026-08-26T09:00:00Z' }),
    pull(4, { readyAt: '2026-08-30T00:00:00Z', returnedToDraft: true }),
  ]);
  const result = reviewResponseRecords([flow], window, READ_AT);
  assert.equal(result.counts.returnedToDraft, 1);
  assert.equal(result.counts.timed, 2);
  assert.equal(result.counts.total, 3);
});

// Local-time instants keep the day buckets the same in every time zone the suite runs in.
const local = (day, hour = 12) => +new Date(2026, 8, day, hour);
const sample = (day, days, n = 1) => Array.from({ length: n }, (_, i) => ({ days, at: local(day, 9 + i), key: `octo-team/flow#${day}${i}` }));

test('engineering trend matches a hand-worked period comparison', () => {
  // Daily buckets, cutoff 09-17 12:00 inside the last day, so 09-17 (holding a 100-day sample) is partial and dropped.
  // A 4-day window: 09-10 and 09-14 hold nothing, and gap-filling keeps the eight complete days 09-09 to 09-16, so the
  // windows are 09-13..16 and 09-09..12.
  // Prior pool [1,2,3,4,5,6,7,8]: 85th percentile at index 0.85 * 7 = 5.95, so 6 + 0.95 * (7 - 6) = 6.95.
  // Current pool [2,4,6,8,10,12,14,16]: index 5.95 lies between 12 and 14, so 12 + 0.95 * 2 = 13.9.
  // Change = 13.9 - 6.95 = 6.95, which is 100 % of 6.95; 100 >= the 2 % flat tolerance, positive, so 'up'.
  const samples = [
    ...[1, 2].map(d => sample(9, d)[0]), ...[3, 4, 5].map(d => sample(11, d, 1)[0]), ...[6, 7, 8].map(d => sample(12, d)[0]),
    ...[2, 4].map(d => sample(13, d)[0]), ...[6, 8, 10].map(d => sample(15, d)[0]), ...[12, 14, 16].map(d => sample(16, d)[0]),
    sample(17, 100)[0],
  ];
  const result = engineeringTrend(samples, local(17, 12), 4);
  assert.ok(result.trend);
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
  near(result.trend.priorStat, 6.95);
  near(result.trend.currStat, 13.9);
  near(result.trend.deltaPct, 100);
  assert.equal(result.trend.direction, 'up');
  assert.equal(result.trend.currN, 8);
  assert.equal(result.trend.priorN, 8);
});

test('engineering trend names why no comparison is possible', () => {
  const reasons = samples => {
    const { trend, reason, completeDays, currN, priorN } = engineeringTrend(samples, local(17, 12), 4);
    return { trend, reason, completeDays, currN, priorN };
  };
  // Nothing at all: only the cutoff day exists and it is partial, so no complete day.
  assert.deepEqual(reasons([]), { trend: null, reason: 'periods', completeDays: 0, currN: 0, priorN: 0 });
  // One sample a day on 09-12..09-16 plus the partial 09-17: five complete days is fewer than the 2 x 4 = 8 needed.
  // Current span 09-13..16 holds 4; the four days before it reach only 09-12, holding 1.
  assert.deepEqual(reasons([12, 13, 14, 15, 16].map(d => sample(d, 3)[0])),
    { trend: null, reason: 'periods', completeDays: 5, currN: 4, priorN: 1 });
  // Eight complete days 09-09..16 with one sample each: eight days, but 4 + 4 values is below the 8 a side needs.
  assert.deepEqual(reasons([9, 10, 11, 12, 13, 14, 15, 16].map(d => sample(d, 3)[0])),
    { trend: null, reason: 'samples', completeDays: 8, currN: 4, priorN: 4 });
  // Eight complete days, two samples a day: 8 a side, enough. The prior days all took 0 days, so its 85th percentile is 0
  // and a percentage change would divide by zero.
  const zeroPrior = [9, 10, 11, 12].flatMap(d => sample(d, 0, 2));
  const current = [13, 14, 15, 16].flatMap(d => sample(d, 5, 2));
  assert.deepEqual(reasons([...zeroPrior, ...current]),
    { trend: null, reason: 'zero-baseline', completeDays: 8, currN: 8, priorN: 8 });
});

// Fixture B, in 2026 local time: 40 items complete Thu 8 Jan with a Lead Time of 100 days, then two items
// complete at 12:00 each weekday Mon 12 Jan to Fri 6 Mar with a Lead Time of 5 days. Each sample's value is its Lead
// Time in hours: 2400 for the outliers, 120 for the rest. The read ends Sat 7 Mar 00:00, so 8 Jan to 6 Mar is 58 days.
const fixtureDate = (month, day, hour = 12) => +new Date(2026, month - 1, day, hour);
const FIXTURE_B_CUTOFF = fixtureDate(3, 7, 0);
const FIXTURE_B = (() => {
  const samples = Array.from({ length: 40 }, (_, i) => ({ days: 2400, at: fixtureDate(1, 8), key: `octo-team/flow#outlier${i}` }));
  for (let day = new Date(2026, 0, 12, 12); +day < FIXTURE_B_CUTOFF; day.setDate(day.getDate() + 1)) {
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    samples.push(...[0, 1].map(i => ({ days: 120, at: +day, key: `octo-team/flow#${+day}-${i}` })));
  }
  return samples;
})();
const trendFigures = ({ trend }) => trend && plain({ currStat: trend.currStat, priorStat: trend.priorStat,
  deltaPct: trend.deltaPct, direction: trend.direction, currN: trend.currN, priorN: trend.priorN, window: trend.window });

test('engineering trend ignores a partial first week', () => {
  assert.deepEqual(trendFigures(engineeringTrend(FIXTURE_B, FIXTURE_B_CUTOFF, 14)), {
    currStat: 120, // last 14 days [21 Feb, 7 Mar): 10 weekdays x 2 = 20 items, all 120 h, so the 85th percentile is 120
    priorStat: 120, // the 14 days before [7 Feb, 21 Feb): 10 weekdays x 2 = 20 items of 120 h; 8 Jan lies outside
    deltaPct: 0, // (120 - 120) / 120
    direction: 'flat', // a zero change is flat
    currN: 20, // 10 weekdays x 2 items
    priorN: 20, // 10 weekdays x 2 items
    window: 14, // the comparison window in days it was given
  });
});

test('engineering trend needs twice the window in complete days', () => {
  // Fixture B read to Wed 4 Feb 06:00: 4 Feb is partial and dropped, so 8 Jan to 3 Feb is 24 + 3 = 27 complete days,
  // fewer than the 2 x 14 = 28 a 14-day comparison needs.
  const cutoff = fixtureDate(2, 4, 6);
  const { trend, reason, completeDays } = engineeringTrend(FIXTURE_B.filter(s => s.at < cutoff), cutoff, 14);
  assert.deepEqual({ trend, reason, completeDays }, { trend: null, reason: 'periods', completeDays: 27 });
  // Fixture B's 58 complete days hold the 2 x 28 = 56 a 28-day comparison needs.
  assert.deepEqual(trendFigures(engineeringTrend(FIXTURE_B, FIXTURE_B_CUTOFF, 28)), {
    currStat: 120, // last 28 days [7 Feb, 7 Mar): 20 weekdays x 2 = 40 items, all 120 h
    priorStat: 120, // the 28 days before [10 Jan, 7 Feb): 20 weekdays (12 Jan to 6 Feb) x 2 = 40 items; 8 Jan lies outside
    deltaPct: 0, // (120 - 120) / 120
    direction: 'flat', // a zero change is flat
    currN: 40, // 20 weekdays x 2 items
    priorN: 40, // 20 weekdays x 2 items
    window: 28, // the comparison window in days it was given
  });
});

const CHANGES_READ_AT = '2026-09-01T00:00:00Z';
const change = (number, fields) => ({ number, mergedAt: '2026-08-01T00:00:00Z', trace: 'untraced', deployedAt: null, commits: null, committedAt: [], ...fields });
const deployed = (number, mergedAt, deployedAt, committedAt, commits = 'read') => change(number, { mergedAt, trace: 'traced', deployedAt, commits, committedAt });
const changesMember = (nameWithOwner, merges, { readAt = CHANGES_READ_AT, deployments = {}, pulls = {} } = {}) => ({ nameWithOwner,
  engineeringFlow: { readAt, reviews: { status: 'unavailable', reason: 'access', reset: null },
    changes: { status: 'read', readAt,
      deployments: { read: 3, capped: false, oldestCreatedAt: '2026-07-01T00:00:00Z', production: 3, statusesCapped: 0, ...deployments },
      pulls: { read: merges.length, capped: false, oldestCreatedAt: '2026-07-01T00:00:00Z', ...pulls }, merges } } });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('change lead time times each commit to its deployment against hand-worked values', () => {
  // #21 deployed 2026-08-12 12:00. Its commits: 08-02 12:00 (10 days before), 08-11 12:00 (1 day), 08-12 12:00 (the
  // deployment instant, a real 0 days) and 08-13 00:00 (dated after the deployment: excluded and counted, never a sample).
  // Samples [10, 1, 0]: sorted [0, 1, 10], 85th percentile at index 0.85 * 2 = 1.7, so 1 + 0.7 * (10 - 1) = 7.3.
  // Had the late commit been zeroed the samples would be [0, 0, 1, 10], index 0.85 * 3 = 2.55, so 1 + 0.55 * 9 = 5.95.
  const flow = changesMember('octo-team/flow', [deployed(21, '2026-08-05T09:00:00Z', '2026-08-12T12:00:00Z',
    ['2026-08-02T12:00:00Z', '2026-08-11T12:00:00Z', '2026-08-12T12:00:00Z', '2026-08-13T00:00:00Z'])]);
  const result = changeLeadTimeRecords([flow], NO_WINDOW);
  const at = Date.parse('2026-08-12T12:00:00Z');
  assert.deepEqual(plain(result.samples), [10, 1, 0].map(days => ({ days, at, key: 'octo-team/flow#21' })));
  assert.equal(result.counts.excludedCommits, 1);
  assert.equal(result.counts.timed, 3);
  near(percentile(result.samples.map(sample => sample.days), 85), 7.3);
});

test('change lead time names every untimed pull request and filters by deployment or merge date', () => {
  const window = { from: new Date('2026-08-10T00:00:00Z'), to: new Date('2026-08-20T23:59:59.999Z') };
  // Traced merges filter by their deployment, every other merge by its merge date; awaiting is a stock the window ignores.
  // #21 merged 08-05, deployed 08-12 12:00, commits 08-11 12:00 (1 day) and 08-13 00:00 (late): one sample, one excluded.
  // #22 merged 08-08 (before the window) but deployed 08-12 18:00 (inside it), commit 08-12 06:00: a 0.5-day sample.
  // #23 merged 08-14 (inside) but deployed 08-25 (after the window), commits 08-20 and a late 08-26: not a sample and
  //     its late commit is not counted, because the deployment is outside the window.
  // #24 deployed 08-15, its only commit 08-16 is late: no sample, named, and its late commit counted.
  // #25 #26 #27 deployed 08-16, 08-17, 08-18 with commits capped, unreadable and not read: named with their reason.
  // #28 untraced, #29 outside the deployment history, #30 statuses capped, all merged 08-15..17 inside: named by trace.
  // #31 untraced but merged 08-02, before the window: neither counted nor named.
  // #32 awaiting, merged 07-20: 43 days to the 09-01 read (11 to 07-31, 31 in August, 1 more). #33 awaiting, merged
  //     08-30 12:00: 1.5 days (12 h to midnight, then 1 day). Both are listed though outside the window, the longest first.
  const flow = changesMember('octo-team/flow', [
    deployed(21, '2026-08-05T09:00:00Z', '2026-08-12T12:00:00Z', ['2026-08-11T12:00:00Z', '2026-08-13T00:00:00Z']),
    deployed(22, '2026-08-08T09:00:00Z', '2026-08-12T18:00:00Z', ['2026-08-12T06:00:00Z']),
    deployed(23, '2026-08-14T09:00:00Z', '2026-08-25T09:00:00Z', ['2026-08-20T09:00:00Z', '2026-08-26T09:00:00Z']),
    deployed(24, '2026-08-13T09:00:00Z', '2026-08-15T09:00:00Z', ['2026-08-16T09:00:00Z']),
    deployed(25, '2026-08-13T09:00:00Z', '2026-08-16T09:00:00Z', [], 'capped'),
    deployed(26, '2026-08-13T09:00:00Z', '2026-08-17T09:00:00Z', [], 'unreadable'),
    deployed(27, '2026-08-13T09:00:00Z', '2026-08-18T09:00:00Z', [], 'not-read'),
    change(28, { mergedAt: '2026-08-15T09:00:00Z', trace: 'untraced' }),
    change(29, { mergedAt: '2026-08-16T09:00:00Z', trace: 'outside-history' }),
    change(30, { mergedAt: '2026-08-17T09:00:00Z', trace: 'statuses-capped' }),
    change(31, { mergedAt: '2026-08-02T09:00:00Z', trace: 'untraced' }),
    change(32, { mergedAt: '2026-07-20T00:00:00Z', trace: 'awaiting' }),
    change(33, { mergedAt: '2026-08-30T12:00:00Z', trace: 'awaiting' }),
  ]);
  const result = changeLeadTimeRecords([flow], window);
  assert.deepEqual(plain(result.samples), [
    { days: 1, at: Date.parse('2026-08-12T12:00:00Z'), key: 'octo-team/flow#21' },
    { days: 0.5, at: Date.parse('2026-08-12T18:00:00Z'), key: 'octo-team/flow#22' },
  ]);
  assert.deepEqual(plain(result.notTimed), [
    { key: 'octo-team/flow#24', reason: 'commits-after-deployment' },
    { key: 'octo-team/flow#25', reason: 'commits-capped' },
    { key: 'octo-team/flow#26', reason: 'commits-unreadable' },
    { key: 'octo-team/flow#27', reason: 'commits-not-read' },
    { key: 'octo-team/flow#28', reason: 'untraced' },
    { key: 'octo-team/flow#29', reason: 'outside-history' },
    { key: 'octo-team/flow#30', reason: 'statuses-capped' },
  ]);
  assert.deepEqual(plain(result.awaiting), [{ key: 'octo-team/flow#32', days: 43 }, { key: 'octo-team/flow#33', days: 1.5 }]);
  assert.deepEqual(plain(result.counts), { timed: 2, awaiting: 2, notTimed: 7, excludedCommits: 2 });
});

test('change lead time coverage names older Snapshots, unavailable reads and repositories with no production deployment', () => {
  // older: a Snapshot saved before any engineering read. reviewsOnly: saved after the review read, before deployments.
  // Both are unavailable as 'not-read' with no reset, and contribute no record.
  // limited: a budget stop keeps its reset; denied: a missing permission keeps the account to grant it to.
  // quiet: read, but no production deployment (production 0, deployments and pull requests capped): it can time nothing,
  //   yet its two merges (untraced 08-02, outside the history 08-03) are still counted and named, never dropped, and
  //   its two history limits are kept with the oldest deployment and pull request read.
  // busy: read 09-02, with 5 deployments of which 3 production and 1 had its statuses capped, and 10 pull requests capped.
  //   Its limits are reported as read; it holds no merge.
  // readAtMs is the latest read instant among the members whose evidence was read: busy's 09-02.
  const older = { nameWithOwner: 'octo-team/older' };
  const reviewsOnly = { nameWithOwner: 'octo-team/reviews-only', engineeringFlow: { readAt: CHANGES_READ_AT, reviews: { status: 'unavailable', reason: 'access', reset: null } } };
  const unavailable = (nameWithOwner, changes) => ({ nameWithOwner, engineeringFlow: { readAt: CHANGES_READ_AT, reviews: { status: 'unavailable', reason: 'access', reset: null },
    changes: { status: 'unavailable', ...changes } } });
  const limited = unavailable('octo-team/limited', { reason: 'budget', reset: '2026-09-01T01:00:00Z', deploymentsMissing: [] });
  const denied = unavailable('octo-team/denied', { reason: 'permission', reset: null, deploymentsMissing: ['octocat'] });
  const quiet = changesMember('octo-team/quiet', [
    change(1, { mergedAt: '2026-08-02T09:00:00Z', trace: 'untraced' }),
    change(2, { mergedAt: '2026-08-03T09:00:00Z', trace: 'outside-history' }),
  ], { deployments: { read: 4, capped: true, production: 0 }, pulls: { capped: true, oldestCreatedAt: '2026-07-10T00:00:00Z' } });
  const busy = changesMember('octo-team/busy', [], { readAt: '2026-09-02T00:00:00Z',
    deployments: { read: 5, capped: false, oldestCreatedAt: '2026-06-01T00:00:00Z', production: 3, statusesCapped: 1 },
    pulls: { read: 10, capped: true, oldestCreatedAt: '2026-06-15T00:00:00Z' } });
  const result = changeLeadTimeRecords([older, reviewsOnly, limited, denied, quiet, busy], NO_WINDOW);
  assert.deepEqual(plain(result.coverage), [
    { repository: 'octo-team/older', status: 'unavailable', reason: 'not-read', reset: null },
    { repository: 'octo-team/reviews-only', status: 'unavailable', reason: 'not-read', reset: null },
    { repository: 'octo-team/limited', status: 'unavailable', reason: 'budget', reset: '2026-09-01T01:00:00Z', deploymentsMissing: [] },
    { repository: 'octo-team/denied', status: 'unavailable', reason: 'permission', reset: null, deploymentsMissing: ['octocat'] },
    { repository: 'octo-team/quiet', status: 'no-production', capped: true, deploymentsOldestCreatedAt: '2026-07-01T00:00:00Z',
      pullsCapped: true, pullsOldestCreatedAt: '2026-07-10T00:00:00Z' },
    { repository: 'octo-team/busy', status: 'read', statusesCapped: 1, deploymentsCapped: false, deploymentsOldestCreatedAt: '2026-06-01T00:00:00Z',
      pullsCapped: true, pullsOldestCreatedAt: '2026-06-15T00:00:00Z' },
  ]);
  assert.deepEqual(plain(result.notTimed), [{ key: 'octo-team/quiet#1', reason: 'untraced' }, { key: 'octo-team/quiet#2', reason: 'outside-history' }]);
  assert.deepEqual(plain(result.counts), { timed: 0, awaiting: 0, notTimed: 2, excludedCommits: 0 });
  assert.equal(result.readAtMs, Date.parse('2026-09-02T00:00:00Z'));
  assert.equal(changeLeadTimeRecords([older, limited], NO_WINDOW).readAtMs, null);
});

// Deployment frequency. Every instant is 12:00Z on a Wednesday, which is that Wednesday in every time zone the suite
// runs in, so each lands in the same local Monday-started week everywhere. The capped example: read Wed 2 Sep, oldest
// deployment read Wed 5 Aug, successes 19 Aug, 19 Aug and 26 Aug, one deployment that never succeeded and one whose
// statuses were capped.
const monday = (month, day) => +new Date(2026, month - 1, day);
const frequencyWeeks = coverage => plain(coverage.weeks.map(week => [Number(week.start), week.count, week.partial]));
const FREQUENCY_RECORDS = [
  { succeededAt: '2026-08-19T12:00:00Z', statusesCapped: false },
  { succeededAt: '2026-08-19T12:00:00Z', statusesCapped: false },
  { succeededAt: '2026-08-26T12:00:00Z', statusesCapped: false },
  { succeededAt: null, statusesCapped: false },
  { succeededAt: null, statusesCapped: true },
];
const FREQUENCY_READ_AT = '2026-09-02T12:00:00Z';
const FREQUENCY_OLDEST = '2026-08-05T12:00:00Z';
// `productionDeployments` null stores no key, as a Snapshot saved before success dates were kept.
const frequencyMember = (nameWithOwner, capped, productionDeployments = FREQUENCY_RECORDS, production = 5) => {
  const member = changesMember(nameWithOwner, [], { readAt: FREQUENCY_READ_AT,
    deployments: { read: capped ? 300 : 5, capped, oldestCreatedAt: FREQUENCY_OLDEST, production, statusesCapped: production ? 1 : 0 } });
  if (productionDeployments) member.engineeringFlow.changes.productionDeployments = productionDeployments;
  return member;
};
const frequencyOf = (member, window) => deploymentFrequencyRecords([member], window).coverage[0];
const BEFORE_OLDEST = { from: new Date('2026-07-22T12:00:00Z'), to: new Date('2026-07-29T12:00:00Z') };

test('deployment frequency counts a capped read from the oldest deployment read, every week observed', () => {
  // No window: counting starts at the oldest deployment read (Wed 5 Aug), so its week of 3 Aug is partial, and ends
  // at the read (Wed 2 Sep), so the week of 31 Aug is partial. 19 Aug twice in the week of 17 Aug, 26 Aug in the week
  // of 24 Aug: 3 counted. The record that never succeeded and the capped one are not counted.
  const capped = frequencyOf(frequencyMember('octo-team/flow', true), NO_WINDOW);
  assert.equal(capped.status, 'read');
  assert.deepEqual(frequencyWeeks(capped), [
    [monday(8, 3), 0, true], [monday(8, 10), 0, false], [monday(8, 17), 2, false], [monday(8, 24), 1, false], [monday(8, 31), 0, true],
  ]);
  assert.equal(capped.counted, 3);
  assert.equal(capped.statusesCapped, 1);
  assert.equal(capped.capped, true);
  assert.equal(capped.deploymentsOldestCreatedAt, FREQUENCY_OLDEST);
  assert.equal(capped.fromMs, Date.parse(FREQUENCY_OLDEST));
  assert.equal(capped.toMs, Date.parse(FREQUENCY_READ_AT));
  assert.ok(!capped.outside);
  // Window 12 Aug 00:00Z to 20 Aug 00:00Z, inside the read: two partial weeks, the second holding both 19 Aug successes.
  const windowed = frequencyOf(frequencyMember('octo-team/flow', true), { from: new Date('2026-08-12T00:00:00Z'), to: new Date('2026-08-20T00:00:00Z') });
  assert.deepEqual(frequencyWeeks(windowed), [[monday(8, 10), 0, true], [monday(8, 17), 2, true]]);
  assert.equal(windowed.counted, 2);
  assert.equal(windowed.fromMs, Date.parse('2026-08-12T00:00:00Z'));
  assert.equal(windowed.toMs, Date.parse('2026-08-20T00:00:00Z'));
  assert.ok(!windowed.outside);
  // A window ending before the oldest deployment read covers nothing that was observed: outside, never zero weeks.
  assert.equal(frequencyOf(frequencyMember('octo-team/flow', true), BEFORE_OLDEST).outside, true);
});

test("deployment frequency draws an uncapped read's real zero weeks from the selected start", () => {
  // The same records with the whole deployment list read. From Wed 22 Jul the weeks before the first deployment are
  // real zeros: 20 Jul (partial, counting from Wednesday), 27 Jul, 3 Aug and 10 Aug.
  const fromJuly = frequencyOf(frequencyMember('octo-team/flow', false), { from: new Date('2026-07-22T12:00:00Z'), to: null });
  assert.equal(fromJuly.status, 'read');
  assert.deepEqual(frequencyWeeks(fromJuly), [
    [monday(7, 20), 0, true], [monday(7, 27), 0, false], [monday(8, 3), 0, false], [monday(8, 10), 0, false],
    [monday(8, 17), 2, false], [monday(8, 24), 1, false], [monday(8, 31), 0, true],
  ]);
  assert.equal(fromJuly.counted, 3);
  assert.equal(fromJuly.capped, false);
  assert.equal(fromJuly.fromMs, Date.parse('2026-07-22T12:00:00Z'));
  assert.equal(fromJuly.toMs, Date.parse(FREQUENCY_READ_AT));
  assert.ok(!fromJuly.outside);
  // No window: the weeks start at the oldest deployment's week of 3 Aug, which is whole because nothing older exists.
  const whole = frequencyOf(frequencyMember('octo-team/flow', false), NO_WINDOW);
  assert.deepEqual(frequencyWeeks(whole), [
    [monday(8, 3), 0, false], [monday(8, 10), 0, false], [monday(8, 17), 2, false], [monday(8, 24), 1, false], [monday(8, 31), 0, true],
  ]);
  assert.equal(whole.fromMs, Date.parse(FREQUENCY_OLDEST));
  assert.ok(!whole.outside);
  // A window ending before the oldest deployment: its weeks are real zeros, not outside.
  const before = frequencyOf(frequencyMember('octo-team/flow', false), BEFORE_OLDEST);
  assert.deepEqual(frequencyWeeks(before), [[monday(7, 20), 0, true], [monday(7, 27), 0, true]]);
  assert.equal(before.counted, 0);
  assert.ok(!before.outside);
});

test('deployment frequency coverage names unavailable reads, no production and missing success dates in order', () => {
  // older: saved before any change read. denied: a refused deployment read. quiet: no production deployment and saved
  // without success dates, which rule 2 names before rule 3. saved: production deployments, but saved before their
  // success dates were kept. read: the capped example.
  const older = { nameWithOwner: 'octo-team/older' };
  const denied = { nameWithOwner: 'octo-team/denied', engineeringFlow: { readAt: CHANGES_READ_AT, reviews: { status: 'unavailable', reason: 'access', reset: null },
    changes: { status: 'unavailable', reason: 'permission', reset: null, deploymentsMissing: ['octocat'] } } };
  const quiet = frequencyMember('octo-team/quiet', true, null, 0);
  const saved = frequencyMember('octo-team/saved', false, null);
  const read = frequencyMember('octo-team/read', true);
  const { coverage } = deploymentFrequencyRecords([older, denied, quiet, saved, read], NO_WINDOW);
  assert.deepEqual(plain(coverage.map(member => [member.repository, member.status, member.reason ?? null])), [
    ['octo-team/older', 'unavailable', 'not-read'],
    ['octo-team/denied', 'unavailable', 'permission'],
    ['octo-team/quiet', 'no-production', null],
    ['octo-team/saved', 'unavailable', 'success-dates-missing'],
    ['octo-team/read', 'read', null],
  ]);
  assert.equal(coverage[2].capped, true);
  assert.equal(coverage[2].deploymentsOldestCreatedAt, FREQUENCY_OLDEST);
  // Only a read member has weeks: no gap is ever drawn as zero.
  assert.deepEqual(plain(coverage.map(member => Array.isArray(member.weeks))), [false, false, false, false, true]);
});
