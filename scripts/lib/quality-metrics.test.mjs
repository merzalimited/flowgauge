import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';
const source = pageSource(['02c-transition-flow', '02d-percentiles', '05b-throughput-pool', '06-metrics']);
const {
  computeQualityFigures, qualityDeliveryContext, computeReturnedRate, computeBugRate, qualityReviewRows, qualityRevertRows, qualityCiRows, qualityReviewRounds,
} = loadPage(source, [
  'computeQualityFigures', 'qualityDeliveryContext', 'computeReturnedRate', 'computeBugRate', 'qualityReviewRows', 'qualityRevertRows', 'qualityCiRows',
  'qualityReviewRounds',
]).page;
const date = day => new Date(`2026-09-${String(day).padStart(2, '0')}T12:00:00Z`);
const window = { from: new Date('2026-09-01T00:00:00Z'), to: new Date('2026-09-30T23:59:59.999Z') };
const row = (key, delivered = date(20), transitions = []) => ({ key, created: date(1), delivered, transitions });
const resolvers = {
  completedRowsOf: rows => rows.filter(r => r.done && r.created && r.delivered),
  isCompleted: r => !!r.done,
  isCancelled: r => !!r.cancelled,
  completionDateOf: r => r.delivered,
  statusCategoryOf: r => r.category,
};
const returnedOptions = {
  inputFormat: 'transitions',
  stageIndexOf: s => ({ 'To Do': 0, Build: 1, Review: 2, Done: 3, Cancelled: 4 })[s] ?? null,
  categoryOf: s => ({ 'To Do': 'todo', Build: 'active', Review: 'active', Done: 'done', Cancelled: 'abandoned' })[s] ?? null,
  completionDateOf: r => r.delivered,
};
const move = (from, to, day) => ({ from, to, at: +date(day) });

test('Returned uses delivery window and excludes post-delivery moves', () => {
  const returned = { ...row('RETURN'), done: true, transitions: [move('To Do', 'Build', 2), move('Build', 'Review', 4), move('Review', 'Build', 5), move('Build', 'Review', 6), move('Review', 'Build', 7), move('Build', 'Done', 19)] };
  const reopened = { ...row('REOPEN'), done: true, transitions: [move('To Do', 'Build', 2), move('Build', 'Done', 19), move('Done', 'Build', 21)] };
  const clean = n => ({ ...row(`CLEAN${n}`), done: true, transitions: [move('To Do', 'Build', 2), move('Build', 'Done', 19)] });
  const august = { ...row('AUGUST', new Date('2026-08-25T12:00:00Z')), done: true, transitions: [move('Review', 'Build', 2)] };
  const context = qualityDeliveryContext([returned, reopened, clean(1), clean(2), august], window, resolvers);
  assert.equal(context.completed.length, 4);
  assert.deepEqual({ ...computeReturnedRate(context.completed, returnedOptions) }, { numerator: 1, denominator: 4, percent: 25, unavailableCount: 0, reason: null });
});

test('GitHub Returned accepts opening Project placement but rejects later gaps', () => {
  const opening = { from: '', to: 'To Do', at: +date(1) };
  const base = n => ({ ...row(`GITHUB-${n}`), created: new Date('2026-08-01T12:00:00Z'), done: true,
    status: 'Done', github: { unrecordedStatus: false },
    transitions: [opening, move('To Do', 'Build', 2), move('Build', 'Review', 3), move('Review', 'Done', 19)] });
  const returned = base(1);
  returned.transitions.splice(3, 0, move('Review', 'Build', 4), move('Build', 'Review', 5));
  const clean = [base(2), base(3), base(4)];
  assert.deepEqual({ ...computeReturnedRate([returned, ...clean], returnedOptions) },
    { numerator: 1, denominator: 4, percent: 25, unavailableCount: 0, reason: null });
  assert.equal(computeReturnedRate(clean, returnedOptions).percent, 0);
  const laterGap = base(5);
  laterGap.transitions.splice(3, 0, move('', 'Review', 4));
  assert.equal(computeReturnedRate([laterGap], returnedOptions).reason, 'partial-history');
  const unrecorded = { ...base(6), github: { unrecordedStatus: true } };
  assert.equal(computeReturnedRate([unrecorded], returnedOptions).reason, 'partial-history');
  const jira = { ...base(7), github: undefined };
  assert.equal(computeReturnedRate([jira], returnedOptions).reason, 'partial-history');
});

test('Returned bounds incomplete histories without certifying missing evidence', () => {
  const confirmed = row('RETURN', date(20), [move('Review', 'Build', 3), move('Build', 'Done', 20)]);
  const clean = { ...row('CLEAN', date(20), [move('', 'Build', 2), move('Build', 'Done', 20)]),
    github: { unrecordedStatus: false }, status: 'Done' };
  const gap = row('GAP', date(20), [move('Review', 'Build', 3), move('', 'Review', 4), move('Review', 'Done', 20)]);
  assert.partialDeepStrictEqual({ ...computeReturnedRate([confirmed, clean, gap], returnedOptions) }, {
    partial: true, numerator: 1, denominator: 3, percent: null, unavailableCount: 1, lowerPercent: 33.3, upperPercent: 66.7,
  });
  assert.deepEqual({ ...computeReturnedRate([gap, { ...clean, github: undefined }], returnedOptions) },
    { numerator: null, denominator: 2, percent: null, unavailableCount: 2, reason: 'partial-history' });
  assert.deepEqual({ ...computeReturnedRate([clean], returnedOptions) },
    { numerator: 0, denominator: 1, percent: 0, unavailableCount: 0, reason: null });
});

test('A malformed non-first transition makes Returned unavailable', () => {
  const bad = { ...row('BAD'), done: true, invalidTransitionRows: 1, transitions: [move('To Do', 'Build', 2), move('Build', 'Done', 19)] };
  const result = computeReturnedRate([bad], returnedOptions);
  assert.equal(result.reason, 'malformed-history');
  assert.equal(result.unavailableCount, 1);
});

test('Returned marks a recorded return with incomplete history unavailable', () => {
  const gap = { ...row('RETURN-GAP'), done: true, transitions: [
    move('To Do', 'Build', 2), move('Build', 'Review', 3), move('Review', 'Build', 4),
    move('', 'Build', 5), move('Build', 'Done', 19),
  ] };
  const unknown = { ...row('RETURN-UNKNOWN'), done: true, transitions: [
    move('To Do', 'Review', 2), move('Review', 'Build', 3), move('Build', 'Other', 4),
    move('Other', 'Done', 19),
  ] };
  assert.deepEqual({ ...computeReturnedRate([gap], returnedOptions) },
    { numerator: null, denominator: 1, percent: null, unavailableCount: 1, reason: 'partial-history' });
  assert.deepEqual({ ...computeReturnedRate([unknown], returnedOptions) },
    { numerator: null, denominator: 1, percent: null, unavailableCount: 1, reason: 'unknown-stage' });
});

test('Missing Created on an in-window delivery makes quality rates unavailable', () => {
  const rows = Array.from({ length: 4 }, (_, n) => ({ ...row(`GOOD${n}`), done: true }));
  const missing = { ...row('MISSING'), created: null, done: true };
  const context = qualityDeliveryContext([...rows, missing], window, resolvers);
  assert.equal(context.completed.length, 4);
  assert.equal(context.missingCreatedCount, 1);
  assert.equal(context.reason, 'missing-created');
  missing.delivered = new Date('2026-08-25T12:00:00Z');
  assert.equal(qualityDeliveryContext([...rows, missing], window, resolvers).missingCreatedCount, 0);
});

test('Missing completion dates make quality rates unavailable', () => {
  const missing = { ...row('JIRA', null), done: true };
  assert.equal(qualityDeliveryContext([missing], window, resolvers).missingCompletionCount, 1);
  assert.equal(qualityDeliveryContext([missing], { from: null, to: null }, resolvers).missingCompletionCount, 1);
  missing.created = null;
  const both = qualityDeliveryContext([missing], window, resolvers);
  assert.equal(both.missingCompletionCount, 1);
  assert.equal(both.missingCreatedCount, 0);
  missing.created = new Date('2026-10-01T00:00:00Z');
  assert.equal(qualityDeliveryContext([missing], window, resolvers).missingCompletionCount, 0);
});

test('GitHub missing-completion candidates include completed closure and open Done only', () => {
  const candidate = (state, stateReason, category) => ({ ...row(`${state}-${stateReason}`, null), github: { state, stateReason }, category });
  const candidates = [candidate('CLOSED', 'COMPLETED', 'active'), candidate('OPEN', null, 'done')];
  const excluded = [candidate('CLOSED', 'NOT_PLANNED', 'done'), candidate('CLOSED', 'DUPLICATE', 'done'), candidate('CLOSED', 'REOPENED', 'done'), candidate('OPEN', null, 'active')];
  assert.equal(qualityDeliveryContext([...candidates, ...excluded], window, resolvers).missingCompletionCount, 2);
});

test('Returned requires complete classifiable history but counts a demonstrated return once', () => {
  const noHistory = { ...row('NONE'), done: true };
  const unknown = { ...row('UNKNOWN'), done: true, transitions: [move('To Do', 'Other', 2), move('Other', 'Done', 19)] };
  const same = { ...row('SAME'), done: true, transitions: [move('To Do', 'Build', 2), move('Build', 'Build', 3), move('Build', 'Done', 19)] };
  const proven = { ...row('PROVEN'), done: true, transitions: [move('Review', 'Build', 2), move('Build', 'Done', 19)] };
  assert.equal(computeReturnedRate([noHistory], returnedOptions).reason, 'missing-history');
  assert.equal(computeReturnedRate([unknown], returnedOptions).reason, 'unknown-stage');
  assert.equal(computeReturnedRate([same], returnedOptions).percent, 0);
  assert.equal(computeReturnedRate([proven], returnedOptions).numerator, 1);
  assert.equal(computeReturnedRate([], returnedOptions).reason, 'no-deliveries');
  assert.equal(computeReturnedRate([same], { ...returnedOptions, inputFormat: 'snapshot' }).reason, 'snapshot-history');
});

test('Returned boundaries, duplicate moves and pre-delivery gaps stay classifiable only with evidence', () => {
  const edge = { ...row('EDGE'), done: true, transitions: [move('To Do', 'Build', 2), move('Build', 'Review', 3), move('Review', 'Build', 4), move('Build', 'Review', 5), move('Review', 'Build', 6), move('Build', 'Done', 20)] };
  assert.equal(computeReturnedRate([edge], returnedOptions).numerator, 1);
  const atDelivery = { ...row('BOUNDARY'), done: true, transitions: [move('To Do', 'Build', 2), move('Build', 'Review', 3), move('Review', 'Build', 20)] };
  assert.equal(computeReturnedRate([atDelivery], returnedOptions).percent, 0);
  const partial = { ...row('PARTIAL'), done: true, transitions: [move('To Do', 'Build', 2), move('Review', 'Done', 19)] };
  assert.equal(computeReturnedRate([partial], returnedOptions).reason, 'partial-history');
  const gap = { ...row('GAP'), done: true, transitions: [move('', 'Build', 2), move('Build', 'Done', 19)] };
  assert.equal(computeReturnedRate([gap], returnedOptions).reason, 'partial-history');
  const malformed = { ...row('BAD-AT'), done: true, transitions: [{ from: 'Review', to: 'Build', at: 'broken' }, move('Build', 'Done', 19)] };
  assert.equal(computeReturnedRate([malformed], returnedOptions).reason, 'partial-history');
});

test('An unrecorded current stage or missing Done move cannot certify zero returns', () => {
  const moves = [move('To Do', 'Build', 2)];
  const github = { ...row('GITHUB'), done: true, github: { unrecordedStatus: true }, status: 'Done', transitions: moves };
  const jira = { ...row('JIRA'), done: true, status: 'Done', transitions: moves };
  assert.equal(computeReturnedRate([github], returnedOptions).reason, 'partial-history');
  assert.equal(computeReturnedRate([jira], returnedOptions).reason, 'partial-history');
});

const bugOf = item => ['bug', 'defect', 'incident'].includes((item.type || '').toLowerCase());

test('Bug rate windows creation independently of delivery', () => {
  const bugs = Array.from({ length: 6 }, (_, n) => ({ type: n === 0 ? 'Defect' : 'Bug', created: date(n + 2), delivered: n === 0 ? new Date('2026-10-02T12:00:00Z') : null }));
  const augustBug = { type: 'Bug', created: new Date('2026-08-10T12:00:00Z'), delivered: date(20) };
  const featureWithBugLabel = { type: 'Feature', labels: ['bug'], created: date(10) };
  const result = computeBugRate([...bugs, augustBug, featureWithBugLabel], 4, window, bugOf);
  assert.deepEqual({ ...result }, { numerator: 6, denominator: 4, percent: 150, reason: null });
});

test('Bug rate makes unknown type or bug intake date unavailable rather than zero', () => {
  assert.equal(computeBugRate([{ type: '', created: date(5) }], 4, window, bugOf).reason, 'unknown-type');
  assert.equal(computeBugRate([{ type: 'Bug', created: null }], 4, window, bugOf).reason, 'missing-bug-created');
  assert.deepEqual({ ...computeBugRate([{ type: 'Feature', created: date(5) }], 4, window, bugOf) }, { numerator: 0, denominator: 4, percent: 0, reason: null });
  assert.equal(computeBugRate([], 0, window, bugOf).reason, 'no-deliveries');
});

test('Bug rate bounds missing intake against every delivery', () => {
  const bugs = Array.from({ length: 6 }, (_, i) => ({ type: 'Bug', created: date(i + 2) }));
  const missing = { type: '', created: date(9) };
  const outside = { type: '', created: new Date('2026-08-20T09:00:00Z') };
  assert.partialDeepStrictEqual({ ...computeBugRate([...bugs, missing, outside], 4, window, bugOf) }, {
    partial: true, numerator: 6, denominator: 4, percent: null, unavailableCount: 1, lowerPercent: 150, upperPercent: 175,
  });
  assert.partialDeepStrictEqual({ ...computeBugRate([bugs[0], missing], 3, window, bugOf) }, {
    partial: true, numerator: 1, denominator: 3, percent: null, unavailableCount: 1, lowerPercent: 33.3, upperPercent: 66.7,
  });
  assert.deepEqual({ ...computeBugRate([...bugs, outside], 4, window, bugOf) },
    { numerator: 6, denominator: 4, percent: 150, reason: null });
  for (const type of ['Bug', '']) {
    const undated = computeBugRate([...bugs, missing, { type, created: null }], 4, window, bugOf);
    assert.equal(undated.numerator, null);
    assert.equal(undated.percent, null);
    assert.ok(undated.reason);
  }
});

test('Quality flow distinguishes carried stock and dated exits', () => {
  const week = { from: new Date(2026, 8, 7), to: new Date(2026, 8, 13, 23, 59, 59, 999) };
  const delivered = { ...row('FIXED', date(9), [move('Build', 'Done', 9)]), type: 'Bug', status: 'Done', done: true };
  const intake = { ...row('NEW', null), type: 'Bug', status: 'Build', created: date(8) };
  const cancelled = { ...row('CANCELLED', null), type: 'Bug', status: 'Cancelled', cancelled: true, updated: date(12) };
  const read = transitions => computeQualityFigures([delivered, intake, { ...cancelled, transitions }], week, {
    ...resolvers, ...returnedOptions, bugPredicate: bugOf, coverage: { firstMs: +week.from, cutoffMs: +week.to + 1 },
  }).flow;
  const flow = read([move('Build', 'Cancelled', 10)]);
  assert.ok(flow, 'Quality figures must expose the bug flow for the selected window');
  assert.equal(flow.weeks.length, 1);
  for (const period of [flow, flow.weeks[0]]) {
    assert.equal(period.openingStock, 2);
    assert.deepEqual(Array.from(period.opened, r => r.key), ['NEW']);
    assert.deepEqual(Array.from(period.closed, r => r.key), ['FIXED']);
    assert.deepEqual(Array.from(period.otherExits, r => r.key), ['CANCELLED']);
    assert.equal(period.closingStock, 1);
  }
  const undated = read([]);
  for (const period of [undated, undated.weeks[0]]) {
    assert.equal(period.openingStock, null);
    assert.equal(period.closingStock, null);
    assert.deepEqual(Array.from(period.opened, r => r.key), ['NEW']);
    assert.deepEqual(Array.from(period.closed, r => r.key), ['FIXED']);
    assert.equal(period.otherExits.length, 0);
  }
});

function weeklyBugFlow(bug) {
  const week = { from: new Date(2026, 8, 7), to: new Date(2026, 8, 13, 23, 59, 59, 999) };
  return computeQualityFigures([bug], week, {
    ...resolvers, ...returnedOptions, bugPredicate: bugOf, coverage: { firstMs: +week.from, cutoffMs: +week.to + 1 },
  }).flow;
}

test('Revived cancellations make Quality stock ambiguous', () => {
  const moves = [move('Build', 'Cancelled', 8), move('Cancelled', 'Build', 9)];
  const active = { ...row('REVIVED', null, moves), type: 'Bug', status: 'Build' };
  const cancelledAgain = { ...active, status: 'Cancelled', cancelled: true, transitions: [...moves, move('Build', 'Cancelled', 11)] };
  const flows = [weeklyBugFlow(active), weeklyBugFlow(cancelledAgain)];
  assert.deepEqual(flows.map(flow => flow.ambiguous), [1, 1], 'Leaving Cancelled makes both lifetimes ambiguous');
  for (const flow of flows) {
    for (const period of [flow, flow.weeks[0]]) {
      assert.equal(period.openingStock, null);
      assert.equal(period.closingStock, null);
    }
  }
});

test('Quality uses recorded resolution for a cancellation without stage history', () => {
  const cancelled = { ...row('NOT-PLANNED', null), type: 'Bug', cancelled: true, resolved: date(10), updated: date(20),
    github: { state: 'CLOSED', stateReason: 'NOT_PLANNED' } };
  const earlierExit = weeklyBugFlow({ ...cancelled, transitions: [move('Build', 'Cancelled', 5)] });
  for (const period of [earlierExit, earlierExit.weeks[0]]) {
    assert.equal(period.openingStock, 0);
    assert.equal(period.closingStock, 0);
    assert.equal(period.otherExits.length, 0);
    assert.equal(period.closed.length, 0);
  }
  const flow = weeklyBugFlow(cancelled);
  for (const period of [flow, flow.weeks[0]]) {
    assert.deepEqual(Array.from(period.otherExits, r => r.key), ['NOT-PLANNED'], 'The recorded resolution dates the non-delivery exit');
    assert.equal(period.closed.length, 0);
    assert.equal(period.openingStock, 1);
    assert.equal(period.closingStock, 0);
  }
});

test('Reversed dates across the cutoff make Quality stock ambiguous', () => {
  const flow = weeklyBugFlow({ ...row('REVERSED', date(10)), type: 'Bug', created: date(20), status: 'Done', done: true });
  for (const period of [flow, flow.weeks[0]]) {
    assert.deepEqual(Array.from(period.closed, r => r.key), ['REVERSED']);
    assert.equal(period.opened.length, 0);
  }
  assert.equal(flow.ambiguous, 1, 'Delivery before creation makes stock ambiguous even when creation follows the cutoff');
  for (const period of [flow, flow.weeks[0]]) {
    assert.equal(period.openingStock, null);
    assert.equal(period.closingStock, null);
  }
});

// new behaviour
test('Unsafe bugs count once, and only when they may have been open when the window began', () => {
  const bug = fields => ({ ...row('UNSAFE', null), type: 'Bug', status: 'Build', ...fields });
  const done = (day, fields) => bug({ status: 'Done', done: true, delivered: date(day), ...fields });
  // An import keeps a reopened bug's first Done date as its delivery date.
  const reopened = { flow: { reopened: true }, delivered: date(3), transitions: [move('Build', 'Done', 3), move('Done', 'Build', 4)] };
  const doneAgain = day => bug({ ...reopened, status: 'Done', done: true, transitions: [...reopened.transitions, move('Build', 'Done', day)] });
  const cases = {
    noCreated: bug({ created: null }),
    reopenedStillOpen: bug(reopened),
    reopenedDoneInWindow: doneAgain(10),
    reopenedDoneAfterWindow: doneAgain(20),
    revivedCancelledAgain: bug({ status: 'Cancelled', cancelled: true,
      transitions: [move('Build', 'Cancelled', 3), move('Cancelled', 'Build', 4), move('Build', 'Cancelled', 10)] }),
    reopenedDoneForGood: doneAgain(5),
    reopenedFiledInWindow: bug({ created: new Date(2026, 8, 7), flow: { reopened: true }, delivered: date(8),
      transitions: [move('Build', 'Done', 8), move('Done', 'Build', 9)] }),
    reversedBefore: done(2, { created: date(4) }),
    reversedFiledInWindow: done(5, { created: date(8) }),
    safeCarried: bug({}),
  };
  const counts = Object.fromEntries(Object.entries(cases).map(([name, row]) => {
    const flow = weeklyBugFlow(row);
    return [name, [flow.openingRows, flow.unsafeOpeningRows, flow.opened.length]];
  }));
  assert.deepEqual(counts, {
    noCreated: [0, 1, 0],
    reopenedStillOpen: [0, 1, 0],
    reopenedDoneInWindow: [0, 1, 0],
    reopenedDoneAfterWindow: [0, 1, 0],
    revivedCancelledAgain: [0, 1, 0],
    reopenedDoneForGood: [0, 0, 0],
    reopenedFiledInWindow: [0, 0, 1],
    reversedBefore: [0, 1, 0],
    reversedFiledInWindow: [0, 0, 1],
    safeCarried: [1, 0, 0],
  });
});

function assertExactWeekCap(from, cases) {
  const bug = { ...row('LONG-OPEN', null), type: 'Bug', status: 'Build', created: from };
  for (const { lastMonday, firstShown, dropped } of cases) {
    const cutoff = new Date(lastMonday);
    cutoff.setDate(cutoff.getDate() + 1);
    const { flow } = computeQualityFigures([bug], { from, to: new Date(+cutoff - 1) }, {
      ...resolvers, ...returnedOptions, bugPredicate: bugOf, coverage: { firstMs: +from, cutoffMs: +cutoff },
    });
    assert.equal(flow.weeks.length, 1000);
    assert.equal(flow.dropped, dropped);
    assert.equal(+flow.weeks[0].date, +firstShown);
    assert.equal(+flow.weeks.at(-1).date, +lastMonday);
    assert.equal(flow.weeks[0].openingStock, 1);
  }
}

test('bug flow week cap is exact from a winter start to a summer end', () => {
  // 1,001 and 1,002 Mondays from a GMT week to a BST week.
  assertExactWeekCap(new Date(2007, 1, 12), [
    { lastMonday: new Date(2026, 3, 13), firstShown: new Date(2007, 1, 19), dropped: 1 },
    { lastMonday: new Date(2026, 3, 20), firstShown: new Date(2007, 1, 26), dropped: 2 },
  ]);
});

test('bug flow week cap is exact from a summer start to a winter end', () => {
  // 1,001 and 1,002 Mondays from a BST week to a GMT week.
  assertExactWeekCap(new Date(2007, 8, 3), [
    { lastMonday: new Date(2026, 10, 2), firstShown: new Date(2007, 8, 10), dropped: 1 },
    { lastMonday: new Date(2026, 10, 9), firstShown: new Date(2007, 8, 17), dropped: 2 },
  ]);
});

const reviewPr = (id, number, mergedAt, review) => ({ id, number, repository: 'team/repo', mergedAt, review });
const reviewRow = (reviews, extra = {}) => ({ github: { closingPrReviews: reviews, closingPrsCapped: false, closingPrsUnreadable: false, ...extra } });
const septemberMerge = '2026-09-10T12:00:00Z';

test('Review rows use each merged pull request clock and deduplicate linked issues', () => {
  const shared = reviewPr('PR_shared', 73, septemberMerge, { kind: 'recorded', rounds: 7 });
  const missing = reviewPr('PR_missing', 74, '2026-09-11T12:00:00Z', { kind: 'missing' });
  const invalid = reviewPr('PR_invalid', 75, '2026-09-12T12:00:00Z', { kind: 'invalid' });
  const unmerged = reviewPr('PR_unmerged', 76, null, { kind: 'missing' });
  const august = reviewPr('PR_august', 77, '2026-08-31T12:00:00Z', { kind: 'recorded', rounds: 2 });
  const result = qualityReviewRows([reviewRow([shared, unmerged, august]), reviewRow([shared, missing, invalid])], window);
  assert.equal(result.reason, null);
  assert.deepEqual(Array.from(result.entries, e => e.id), ['PR_shared', 'PR_missing', 'PR_invalid']);
  assert.equal(result.entries[0].review.rounds, 7);
  assert.equal(result.entries[1].review.kind, 'missing');
  assert.equal(result.entries[2].review.kind, 'invalid');
});

test('Review inventory gaps block partial lists and empty selection wins first', () => {
  const valid = reviewRow([reviewPr('PR_valid', 73, septemberMerge, { kind: 'recorded', rounds: 7 })]);
  assert.equal(qualityReviewRows([], window).reason, 'no-selected-issues');
  assert.equal(qualityReviewRows([valid, reviewRow(undefined)], window).reason, 'legacy-inventory');
  assert.equal(qualityReviewRows([valid, reviewRow([], { closingPrsCapped: true })], window).reason, 'capped-inventory');
  assert.equal(qualityReviewRows([valid, reviewRow(null, { closingPrsUnreadable: true })], window).reason, 'unreadable-inventory');
  assert.equal(qualityReviewRows([valid, {}], window).reason, 'no-github-source');
  assert.equal(qualityReviewRows([reviewRow([])], window).reason, 'no-merged-pull-requests');
  assert.equal(qualityReviewRows([valid], { from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-10-31T23:59:59Z') }).reason, 'no-merged-pull-requests');
});

// Review rounds for one pull request, from hand-built repository members. Expected values come from the
// approved source order: a six- or nine-field line is reviewer passes, an open `rounds=<n>` line is rounds, else the
// review read's count for the pull request with the record's id, else why it is missing; an invalid line
// replaces every such gap. A pull request sent back three times counts 3.
const roundsRecord = (review, repository = 'team/repo') => ({ id: 'PR_owner', number: 73, repository, mergedAt: septemberMerge, review });
const roundsPull = (id, reviewRounds, firstResponseAt = '2026-09-03T12:00:00Z') => ({ id, number: id === 'PR_owner' ? 73 : 80,
  state: 'MERGED', createdAt: '2026-09-01T09:00:00Z', readyAt: '2026-09-01T09:00:00Z', firstResponseAt, returnedToDraft: false,
  mergedAt: septemberMerge, closedAt: septemberMerge, evidence: 'read', ...(reviewRounds ? { reviewRounds } : {}) });
const roundsRead = (pullRequests, capped = false) => ({ status: 'read', capped, oldestCreatedAt: '2026-09-01T09:00:00Z', pullRequests });
const roundsMember = (nameWithOwner, reviews) => ({ nameWithOwner, ...(reviews ? { engineeringFlow: { readAt: '2026-09-20T12:00:00Z', reviews } } : {}) });
const ownerExample = { kind: 'counted', rounds: 3 };
const missingLine = { kind: 'missing' };
const invalidLine = { kind: 'invalid' };
const rounds = (record, members) => ({ ...qualityReviewRounds(record, members) });
const gap = name => ({ source: null, gap: name });

test('Review rounds take a review line before GitHub reviews', () => {
  const counted = [roundsMember('team/repo', roundsRead([roundsPull('PR_owner', { kind: 'counted', rounds: 5 })]))];
  assert.deepEqual(rounds(roundsRecord({ kind: 'recorded', rounds: 3 }), counted), { source: 'line', unit: 'passes', rounds: 3 });
  assert.deepEqual(rounds(roundsRecord({ kind: 'recorded', rounds: 1 }), []), { source: 'line', unit: 'passes', rounds: 1 });
  assert.deepEqual(rounds(roundsRecord({ kind: 'line', rounds: 0 }), counted), { source: 'line', unit: 'rounds', rounds: 0 });
  assert.deepEqual(rounds(roundsRecord({ kind: 'line', rounds: 2 }), []), { source: 'line', unit: 'rounds', rounds: 2 });
  assert.deepEqual(rounds(roundsRecord({ kind: 'line', rounds: 4 }), [roundsMember('team/repo', roundsRead([]))]), { source: 'line', unit: 'rounds', rounds: 4 });
});

test('Review rounds count from GitHub reviews when no line is valid', () => {
  const read = pull => [roundsMember('team/other', roundsRead([roundsPull('PR_elsewhere', { kind: 'counted', rounds: 9 })])), roundsMember('team/repo', roundsRead([pull]))];
  assert.deepEqual(rounds(roundsRecord(missingLine), read(roundsPull('PR_owner', ownerExample))),
    { source: 'github', rounds: 3, reviewed: true, lineIgnored: false });
  assert.deepEqual(rounds(roundsRecord(missingLine), read(roundsPull('PR_owner', { kind: 'counted', rounds: 0 }, null))),
    { source: 'github', rounds: 0, reviewed: false, lineIgnored: false });
  assert.deepEqual(rounds(roundsRecord(missingLine), read(roundsPull('PR_owner', { kind: 'counted', rounds: 0 }))),
    { source: 'github', rounds: 0, reviewed: true, lineIgnored: false });
  assert.deepEqual(rounds(roundsRecord(invalidLine), read(roundsPull('PR_owner', ownerExample))),
    { source: 'github', rounds: 3, reviewed: true, lineIgnored: true });
});

test('Review rounds name why a pull request in the review read has no count', () => {
  const read = reviewRounds => [roundsMember('team/repo', roundsRead([roundsPull('PR_owner', reviewRounds)]))];
  assert.deepEqual(rounds(roundsRecord(missingLine), read(null)), gap('rounds-not-read'));
  for (const reason of ['reviews-capped', 'author-unknown']) {
    assert.deepEqual(rounds(roundsRecord(missingLine), read({ kind: 'unknown', reason })), gap(reason), reason);
  }
});

test('Review rounds name why a pull request outside the review read has no count', () => {
  const elsewhere = roundsPull('PR_elsewhere', ownerExample);
  assert.deepEqual(rounds(roundsRecord(missingLine), []), gap('other-repository'));
  assert.deepEqual(rounds(roundsRecord(missingLine), [roundsMember('team/other', roundsRead([elsewhere]))]), gap('other-repository'));
  assert.deepEqual(rounds(roundsRecord(missingLine), [roundsMember('team/repo', null)]), gap('not-read'));
  const unavailable = { status: 'unavailable', reason: 'budget', reset: '2026-09-20T14:00:00Z' };
  assert.deepEqual(rounds(roundsRecord(missingLine), [roundsMember('team/repo', unavailable)]),
    { source: null, gap: 'reviews-unavailable', repository: 'team/repo', reason: 'budget', reset: '2026-09-20T14:00:00Z' });
  assert.deepEqual(rounds(roundsRecord(missingLine), [roundsMember('team/repo', roundsRead([elsewhere], true))]), gap('beyond-read'));
  assert.deepEqual(rounds(roundsRecord(missingLine), [roundsMember('team/repo', roundsRead([elsewhere]))]), gap('not-in-read'));
  // The member is found ignoring letter case, as GitHub matches repository names.
  assert.deepEqual(rounds(roundsRecord(missingLine, 'Team/Repo'), [roundsMember('team/repo', roundsRead([elsewhere]))]), gap('not-in-read'));
});

test('An invalid review line replaces every GitHub reviews gap', () => {
  const elsewhere = roundsPull('PR_elsewhere', ownerExample);
  const unknown = reason => [roundsMember('team/repo', roundsRead([roundsPull('PR_owner', { kind: 'unknown', reason })]))];
  const cases = {
    'other-repository': [roundsMember('team/other', roundsRead([elsewhere]))],
    'not-read': [roundsMember('team/repo', null)],
    'reviews-unavailable': [roundsMember('team/repo', { status: 'unavailable', reason: 'access', reset: null })],
    'beyond-read': [roundsMember('team/repo', roundsRead([elsewhere], true))],
    'not-in-read': [roundsMember('team/repo', roundsRead([elsewhere]))],
    'rounds-not-read': [roundsMember('team/repo', roundsRead([roundsPull('PR_owner', null)]))],
    'reviews-capped': unknown('reviews-capped'),
    'author-unknown': unknown('author-unknown'),
  };
  for (const [name, members] of Object.entries(cases)) {
    assert.equal(rounds(roundsRecord(missingLine), members).gap, name, `${name} without an invalid line`);
    assert.deepEqual(rounds(roundsRecord(invalidLine), members), gap('invalid-line'), name);
  }
});

// Records as a read since revert and CI evidence carries them. Expected values are worked by hand
// from the approved definitions: a revert counts in the window of its own merge; a pull request
// with at least one failed commit before its first pass counts as a failure, and so does one that
// never passed; no concluded check run, or check runs still running, exclude it with the count
// disclosed; any other missing verdict blocks the rate.
const evidencePr = (id, number, mergedAt, extra = {}) => ({ id, number, repository: 'team/repo', mergedAt, review: { kind: 'missing' },
  reverts: [], revertsCapped: false, ci: { kind: 'counted', failedHeads: 0, green: true }, ...extra });
const revertPr = (id, number, mergedAt) => ({ id, number, repository: 'team/repo', mergedAt });
const counted = (failedHeads, green) => ({ kind: 'counted', failedHeads, green });
const unmergedPr = evidencePr('PR_unmerged', 99, null, { ci: null });
const ids = records => Array.from(records, record => record.id);
const allGranted = { checksMissing: [], actionsMissing: [], statusesMissing: [] };
const reset = '2026-09-20T14:00:00Z';

test('Reverts count each distinct revert in the window of its own merge and list each reverted pull request', () => {
  const r1 = revertPr('PR_r1', 11, '2026-09-01T00:00:00.000Z');
  const olderTarget = evidencePr('PR_older', 1, '2026-08-20T12:00:00Z', { reverts: [r1] });
  const twice = evidencePr('PR_twice', 2, septemberMerge, { reverts: [revertPr('PR_r2', 12, '2026-09-12T12:00:00Z'), revertPr('PR_r3', 13, '2026-09-30T23:59:59.999Z')] });
  const outside = evidencePr('PR_outside', 3, '2026-09-03T12:00:00Z', { reverts: [revertPr('PR_r4', 14, '2026-10-01T00:00:00.000Z'), revertPr('PR_r5', 15, '2026-08-31T23:59:59.999Z')] });
  const sameRevert = evidencePr('PR_same', 4, '2026-09-04T12:00:00Z', { reverts: [r1] });
  const result = qualityRevertRows([reviewRow([olderTarget, twice, unmergedPr]), reviewRow([twice, outside, sameRevert])], window);
  assert.equal(result.reason, null);
  assert.equal(result.count, 3);
  assert.equal(result.merged, 4);
  assert.deepEqual(Array.from(result.targets, target => [target.record.id, ids(target.reverts)]),
    [['PR_older', ['PR_r1']], ['PR_twice', ['PR_r2', 'PR_r3']], ['PR_same', ['PR_r1']]]);
});

test('Reverts read zero only from a whole inventory of revert evidence', () => {
  const quiet = evidencePr('PR_quiet', 1, septemberMerge);
  assert.equal(qualityRevertRows([], window).reason, 'no-selected-issues');
  assert.equal(qualityRevertRows([reviewRow([quiet]), reviewRow([], { closingPrsCapped: true })], window).reason, 'capped-inventory');
  assert.equal(qualityRevertRows([reviewRow([quiet]), {}], window).reason, 'no-github-source');
  assert.equal(qualityRevertRows([reviewRow([quiet, reviewPr('PR_legacy', 2, septemberMerge, { kind: 'missing' })])], window).reason, 'legacy-reverts');
  const refused = evidencePr('PR_refused', 3, '2026-08-01T12:00:00Z', { reverts: null });
  assert.equal(qualityRevertRows([reviewRow([quiet, refused])], window).reason, 'unreadable-reverts');
  const capped = evidencePr('PR_capped', 4, septemberMerge, { revertsCapped: true });
  assert.equal(qualityRevertRows([reviewRow([quiet, capped])], window).reason, 'capped-reverts');
  const zero = qualityRevertRows([reviewRow([quiet, unmergedPr])], window);
  assert.deepEqual([zero.reason, zero.count, zero.merged, zero.targets.length], [null, 0, 1, 0]);
});

test('Reverts block only on a capped reference list among the selected rows', () => {
  const reverted = evidencePr('PR_reverted', 5, septemberMerge, { reverts: [revertPr('PR_r6', 16, '2026-09-15T12:00:00Z')] });
  const selected = reviewRow([evidencePr('PR_quiet', 1, septemberMerge), reverted]);
  const cappedRow = reviewRow([evidencePr('PR_capped', 4, septemberMerge, { revertsCapped: true })]);
  assert.equal(qualityRevertRows([selected, cappedRow], window).reason, 'capped-reverts');
  // The capped row is filtered out, so it is not passed in: the selection's own count stands.
  const result = qualityRevertRows([selected], window);
  assert.deepEqual([result.reason, result.count, result.merged], [null, 1, 2]);
  assert.deepEqual(Array.from(result.targets, target => [target.record.id, ids(target.reverts)]), [['PR_reverted', ['PR_r6']]]);
});

const ciFigures = result => [result.reason, result.numerator, result.denominator, result.percent, result.noChecks, result.incomplete, result.unread];

test('engineering summaries separate review rounds and clean CI verdicts', () => {
  const line = (number, rounds) => reviewPr(`PR_${number}`, number, septemberMerge, { kind: 'line', rounds });
  const members = [roundsMember('team/repo', roundsRead([roundsPull('PR_owner', ownerExample)]))];
  const unknown = reviewPr('PR_unknown', 8, septemberMerge, missingLine);
  const passes = reviewPr('PR_passes', 9, septemberMerge, { kind: 'recorded', rounds: 7 });
  const zero = line(1, 0);
  const measurements = [line(2, 4), zero, roundsRecord(missingLine), line(3, 1), line(4, 2)];
  const review = qualityReviewRows([reviewRow([...measurements, passes, unknown]), reviewRow([zero])], window, members);
  assert.equal(review.entries.length, 7);
  assert.equal(review.median, 2);
  assert.equal(review.p85, 3.4);
  assert.deepEqual(Array.from(review.rounds).sort((a, b) => a - b), [0, 1, 2, 3, 4]);

  const summary = records => {
    const { rounds, median, p85 } = qualityReviewRows([reviewRow(records)], window, members);
    return [rounds.length, median, p85];
  };
  assert.deepEqual(summary([zero]), [1, 0, 0]);
  assert.deepEqual(summary([passes, unknown]), [0, null, null]);
  assert.deepEqual(summary([]), [0, null, null]);
  assert.deepEqual(summary([line(1, 1), line(2, 1), line(3, 4), line(4, 4)]), [4, 2.5, 4]);

  const failed = evidencePr('PR_failed', 1, septemberMerge, { ci: counted(1, true) });
  const never = evidencePr('PR_never', 2, septemberMerge, { ci: counted(1, false) });
  const clean = evidencePr('PR_clean', 3, septemberMerge);
  const excluded = evidencePr('PR_excluded', 4, septemberMerge, { ci: { kind: 'nochecks' } });
  const ci = qualityCiRows([reviewRow([clean, failed, never, excluded]), reviewRow([failed])], window, allGranted, null);
  assert.deepEqual([ci.reason, ci.numerator, ci.denominator, ci.noChecks, ci.failedHeads], [null, 2, 3, 1, 2]);
  assert.ok(Math.abs(ci.cleanPercent - 33.33333333333333) < 1e-10);
  const unread = evidencePr('PR_unread', 5, septemberMerge, { ci: { kind: 'notread' } });
  for (const records of [[excluded], [failed, unread]]) {
    const blocked = qualityCiRows([reviewRow(records)], window, allGranted, null);
    assert.deepEqual([blocked.cleanPercent, blocked.failedHeads], [null, null]);
  }
});

test('CI excludes outside-window merges before assessing permissions', () => {
  const readAt = '2026-09-01T00:00:00Z';
  const outside = { kind: 'outsidewindow', readAt };
  const old = evidencePr('PR_old', 1, '2026-08-01T23:59:59Z', {
    repository: 'past/repo', ci: outside, reverts: [revertPr('PR_revert', 5, '2026-08-24T10:00:00Z')],
  });
  const future = evidencePr('PR_future', 2, '2026-09-01T00:00:01Z', { repository: 'future/repo', ci: outside });
  const edge = evidencePr('PR_edge', 3, '2026-08-02T00:00:00Z', { ci: counted(1, true) });
  const recent = evidencePr('PR_recent', 4, readAt);
  const rows = [reviewRow([old, edge, recent, future, unmergedPr]), reviewRow([edge])];
  const permissions = { checksMissing: ['past'], actionsMissing: [], statusesMissing: ['future'] };
  const full = { from: null, to: null };
  const selected = qualityCiRows(rows, full, permissions, null);
  assert.deepEqual(ciFigures(selected), [null, 1, 2, 50, 0, 0, 0]);
  assert.deepEqual(Array.from(selected.entries, entry => entry.record.id), ['PR_edge', 'PR_recent']);
  assert.deepEqual(ciFigures(qualityCiRows(rows, window, permissions, null)), [null, 0, 1, 0, 0, 0, 0]);
  for (const excluded of [[old], [future], [old, future]]) {
    const result = qualityCiRows([reviewRow(excluded)], full, { unreadable: 'forbidden' }, null);
    assert.equal(result.reason, 'outside-window');
    assert.equal(result.entries.length, 0);
  }
  assert.equal(qualityCiRows([reviewRow([old])], window, permissions, null).reason, 'no-merged-pull-requests');
  assert.equal(qualityCiRows([reviewRow([old, { ...recent, ci: null }])], full, allGranted, null).reason, 'unreadable-heads');
  const reverts = qualityRevertRows(rows, { from: new Date('2026-08-20T00:00:00Z'), to: new Date(readAt) });
  assert.deepEqual(Array.from(reverts.targets, target => [target.record.id, ids(target.reverts)]), [['PR_old', ['PR_revert']]]);
});

test('CI failures count failed and never-passed pull requests merged in the window and disclose exclusions', () => {
  const edgeFailed = evidencePr('PR_edge', 1, '2026-09-01T00:00:00.000Z', { ci: counted(1, true) });
  const firstTime = evidencePr('PR_first', 2, septemberMerge, { ci: counted(0, true) });
  const threeRed = evidencePr('PR_three', 3, '2026-09-30T23:59:59.999Z', { ci: counted(3, true) });
  const neverPassed = evidencePr('PR_never', 4, septemberMerge, { ci: counted(2, false) });
  const noChecks = evidencePr('PR_nochecks', 5, septemberMerge, { ci: { kind: 'nochecks' } });
  const running = evidencePr('PR_running', 6, septemberMerge, { ci: { kind: 'incomplete' } });
  const october = evidencePr('PR_october', 7, '2026-10-01T00:00:00.000Z', { ci: counted(1, true) });
  const august = evidencePr('PR_august', 8, '2026-08-31T23:59:59.999Z', { ci: { kind: 'unreadable' } });
  const rows = [reviewRow([edgeFailed, firstTime, threeRed, unmergedPr, october]), reviewRow([edgeFailed, neverPassed, noChecks, running, august])];
  const result = qualityCiRows(rows, window, allGranted, null);
  assert.deepEqual(ciFigures(result), [null, 3, 4, 75, 1, 1, 0]);
  assert.deepEqual(ids(Array.from(result.entries, entry => entry.record)), ['PR_edge', 'PR_first', 'PR_three', 'PR_never', 'PR_nochecks', 'PR_running']);
  assert.equal(result.fallback, false);
});

test('CI failures stay unavailable while any merged pull request in the window has no verdict of its own', () => {
  const failed = evidencePr('PR_failed', 1, septemberMerge, { ci: counted(1, true) });
  const clean = evidencePr('PR_clean', 2, septemberMerge, { ci: counted(0, true) });
  for (const ci of [{ kind: 'unreadable' }, { kind: 'capped' }, { kind: 'forcepushednoactions' }, { kind: 'forcepushedotherreporter' }, null]) {
    const result = qualityCiRows([reviewRow([failed, clean, evidencePr('PR_blocked', 3, septemberMerge, { ci })])], window, allGranted, null);
    assert.deepEqual(ciFigures(result), ['unreadable-heads', 1, 2, null, 0, 0, 1], JSON.stringify(ci));
    assert.equal(result.entries.length, 3);
  }
  const spent = evidencePr('PR_spent', 4, septemberMerge, { ci: { kind: 'budgetexhausted', reset } });
  const budget = qualityCiRows([reviewRow([failed, clean, spent])], window, allGranted, reset);
  assert.deepEqual([...ciFigures(budget), budget.budgetReset], ['budget-exhausted', 1, 2, null, 0, 0, 1, reset]);
  const both = qualityCiRows([reviewRow([failed, spent, evidencePr('PR_refused', 5, septemberMerge, { ci: { kind: 'unreadable' } })])], window, allGranted, reset);
  assert.deepEqual(ciFigures(both), ['unreadable-heads', 1, 1, null, 0, 0, 2]);
});

test('CI failures with nothing counted say whether check runs were missing or still running', () => {
  const noChecks = evidencePr('PR_nochecks', 1, septemberMerge, { ci: { kind: 'nochecks' } });
  const running = evidencePr('PR_running', 2, septemberMerge, { ci: { kind: 'incomplete' } });
  assert.deepEqual(ciFigures(qualityCiRows([reviewRow([noChecks])], window, allGranted, null)), ['no-check-runs', 0, 0, null, 1, 0, 0]);
  assert.deepEqual(ciFigures(qualityCiRows([reviewRow([noChecks, running])], window, allGranted, null)), ['incomplete-checks', 0, 0, null, 1, 1, 0]);
});

test('CI failures name only the accounts without Checks read whose pull requests merged in the window', () => {
  const merged = evidencePr('PR_merged', 1, septemberMerge, { ci: null });
  const elsewhere = evidencePr('PR_elsewhere', 2, '2026-08-10T12:00:00Z', { repository: 'other/repo', ci: null });
  const missing = qualityCiRows([reviewRow([merged, elsewhere])], window, { checksMissing: ['other', 'Team'], actionsMissing: ['other', 'Team'], statusesMissing: ['other', 'Team'] }, null);
  assert.deepEqual([missing.reason, Array.from(missing.logins)], ['checks-permission', ['Team']]);
  const granted = qualityCiRows([reviewRow([evidencePr('PR_ok', 3, septemberMerge, { ci: counted(1, true) }), elsewhere])], window, { checksMissing: ['other'], actionsMissing: ['other', 'TEAM'], statusesMissing: ['other'] }, null);
  assert.deepEqual(ciFigures(granted), [null, 1, 1, 100, 0, 0, 0]);
  assert.equal(granted.fallback, true);
  assert.equal(granted.entries[0].actionsMissing, true);
  assert.equal(qualityCiRows([reviewRow([merged])], window, { unreadable: 'forbidden' }, null).reason, 'unreadable-checks-permission');
  assert.equal(qualityCiRows([reviewRow([elsewhere])], window, { unreadable: 'forbidden' }, null).reason, 'no-merged-pull-requests');
});

test('CI failures name only the accounts without Commit statuses read whose pull requests merged in the window', () => {
  const merged = evidencePr('PR_merged', 1, septemberMerge, { ci: null });
  const elsewhere = evidencePr('PR_elsewhere', 2, '2026-08-10T12:00:00Z', { repository: 'other/repo', ci: null });
  const missing = qualityCiRows([reviewRow([merged, elsewhere])], window, { checksMissing: [], actionsMissing: [], statusesMissing: ['other', 'TEAM'] }, null);
  assert.deepEqual([missing.reason, Array.from(missing.logins), missing.entries.length], ['statuses-permission', ['TEAM'], 0]);
  // Checks read is named first: without it no evidence of either kind was read.
  const both = qualityCiRows([reviewRow([merged])], window, { checksMissing: ['team'], actionsMissing: [], statusesMissing: ['team'] }, null);
  assert.deepEqual([both.reason, Array.from(both.logins)], ['checks-permission', ['team']]);
  const granted = qualityCiRows([reviewRow([evidencePr('PR_ok', 3, septemberMerge, { ci: counted(0, true) }), elsewhere])], window, { checksMissing: [], actionsMissing: [], statusesMissing: ['other'] }, null);
  assert.deepEqual(ciFigures(granted), [null, 0, 1, 0, 0, 0, 0]);
});

test('CI failures read a permission list saved before commit statuses as a legacy source', () => {
  const merged = evidencePr('PR_merged', 1, septemberMerge, { ci: counted(1, true) });
  for (const permissions of [{ checksMissing: [], actionsMissing: [], statusesMissing: null }, { checksMissing: [], actionsMissing: [] }]) {
    const result = qualityCiRows([reviewRow([merged])], window, permissions, null);
    assert.deepEqual([result.reason, result.entries.length], ['legacy-ci', 0], JSON.stringify(permissions));
  }
  // A legacy list names no account, so reloading comes before any grant it would have named.
  assert.equal(qualityCiRows([reviewRow([merged])], window, { checksMissing: ['team'], actionsMissing: [], statusesMissing: null }, null).reason, 'legacy-ci');
  assert.equal(qualityCiRows([reviewRow([evidencePr('PR_elsewhere', 2, '2026-08-10T12:00:00Z', { ci: null })])], window, { checksMissing: [], actionsMissing: [], statusesMissing: null }, null).reason, 'no-merged-pull-requests');
  assert.equal(qualityCiRows([reviewRow([merged])], window, { unreadable: 'forbidden' }, null).reason, 'unreadable-checks-permission');
});

test('CI failures keep the inventory gates and refuse records read before CI evidence', () => {
  const merged = evidencePr('PR_merged', 1, septemberMerge);
  assert.equal(qualityCiRows([], window, undefined, null).reason, 'no-selected-issues');
  assert.equal(qualityCiRows([reviewRow([merged]), reviewRow(null, { closingPrsUnreadable: true })], window, allGranted, null).reason, 'unreadable-inventory');
  assert.equal(qualityCiRows([reviewRow([merged]), {}], window, undefined, null).reason, 'no-github-source');
  assert.equal(qualityCiRows([reviewRow([reviewPr('PR_legacy', 2, septemberMerge, { kind: 'missing' })])], window, undefined, null).reason, 'legacy-ci');
});

// new behaviour
test('Repeated or missing bug keys withhold the balance and keep the weekly events', () => {
  const bug = (key, day) => ({ ...row(key, null), type: 'Bug', status: 'Build', created: date(day) });
  const carried = key => ({ ...bug(key, 1), created: new Date('2026-08-10T12:00:00Z') });
  const read = bugs => {
    const { flow } = computeQualityFigures(bugs, window, {
      ...resolvers, ...returnedOptions, bugPredicate: bugOf, coverage: { firstMs: +window.from, cutoffMs: +window.to + 1 },
    });
    return {
      totals: [flow.openingStock, flow.closingStock, flow.peak],
      weeks: Array.from(flow.weeks, week => [week.openingStock, week.closingStock, week.opened.length]),
      opened: flow.opened.length,
      affected: flow.unidentified?.size,
    };
  };
  // September's five Monday weeks; every bug created in the window falls in the first.
  const unavailable = (opened, affected) => ({
    totals: [null, null, null], weeks: [[null, null, opened], [null, null, 0], [null, null, 0], [null, null, 0], [null, null, 0]], opened, affected,
  });
  const inWindow = keys => keys.map((key, i) => bug(key, i + 2));
  assert.deepEqual({
    repeated: read(inWindow(['B-1', 'B-1', 'B-2', 'B-3', 'B-4'])),
    blank: read(inWindow(['B-1', 'B-2', 'B-3', ''])),
    spaces: read(inWindow(['B-1', 'B-2', 'B-3', '   '])),
    padded: read(inWindow(['B-1', ' B-1 ', 'B-2', 'B-3'])),
    carriedIn: read([carried('B-1'), carried('B-1'), ...inWindow(['B-2', 'B-3', 'B-4'])]),
    control: read(inWindow(['B-1', 'B-2', 'B-3', 'B-4'])),
  }, {
    repeated: unavailable(5, 2),
    blank: unavailable(4, 1),
    spaces: unavailable(4, 1),
    padded: unavailable(4, 2),
    carriedIn: unavailable(3, 2),
    control: { totals: [0, 4, 4], weeks: [[0, 4, 4], [4, 4, 0], [4, 4, 0], [4, 4, 0], [4, 4, 0]], opened: 4, affected: 0 },
  });
});

// new behaviour
test('Cancelled bugs extend the bug flow reach to their Resolved date, bounded by the selected end and now', () => {
  const state = {
    rows: [], keylessRows: [], filters: {}, filterableCols: [{ key: 'project', multi: false }], dateRange: { from: null, to: null }, chartDateRanges: {},
    childSplitExclusion: 'none', excludeContainers: false, completionRule: 'statusCategory', abandonedRule: 'name', inputFormat: 'snapshot',
    statusCategoriesById: {}, statusCategoriesKeyedByName: false, inferredCategoryBaseline: {}, stageIndexOf: null, cohortMemo: null,
    githubRepository: null, githubProject: null,
  };
  const { page } = loadPage(pageSource([
    '02c-transition-flow', '02d-percentiles', '02e-completion-reopen', '02g-workflow-classification', '02h-normalized-issues', '04-csv-parsing',
    '04b-work-item-types', '05-filtering', '05b-throughput-pool', '06-metrics', '06a-metric-results', '13e-quality-cluster', '00-saved-github',
  ]), ['selectedBugFlow', 'Date'], { state });
  const now = Date.parse('2026-10-01T12:00:00Z');
  page.Date.now = () => now;
  const bug = (key, created, status, statusCategory, resolved = null, extra = {}) => ({
    key, type: 'Bug', project: 'A', created: date(created), status, statusCategory, resolved, labels: [], ...extra,
  });
  const open = (key, created) => bug(key, created, 'To Do', 'To Do');
  const cancelled = (key, created, resolved = date(9), extra = {}) => bug(key, created, 'Cancelled', 'Done', resolved, extra);
  const four = (resolved, extra) => [1, 2, 3, 4].map(n => cancelled(`C-${n}`, n, resolved, extra));
  const projectA = (extra = {}) => [
    bug('A-1', 1, 'Done', 'Done', date(3)), open('A-2', 2), open('A-3', 3), open('A-4', 4),
    cancelled('Z-1', 2, date(9), { project: 'Z', ...extra }),
  ];
  const throughSeptember = day => ({ from: new Date(2026, 8, 1), to: new Date(2026, 8, day, 23, 59, 59, 999) });
  const read = (rows, dateRange = { from: null, to: null }, filters = {}) => {
    Object.assign(state, { rows, dateRange, filters, cohortMemo: null });
    const flow = page.selectedBugFlow();
    return {
      balance: [flow.openingStock, flow.peak, flow.closingStock], otherExits: flow.otherExits.length, days: flow.days, pace: flow.pace,
    };
  };
  const figures = (balance, otherExits, days, pace) => ({ balance, otherExits, days, pace });
  // A clock that moves between readings, as a real one does. It stays in place, so only the last case may use it.
  const readAsClockTicks = rows => {
    let ms = now;
    page.Date.now = () => ms++;
    return read(rows);
  };
  const onlyA = { project: new Set(['A']) };
  assert.deepEqual({
    fourNoWindow: read(four()),
    fourToSixth: read(four(), throughSeptember(6)),
    fourToThirtieth: read(four(), throughSeptember(30)),
    fourResolvedInDecember: read(four(new Date('2026-12-01T12:00:00Z'))),
    fourWithUpdated: read(four(date(9), { updated: date(9) })),
    projectA: read(projectA(), undefined, onlyA),
    projectAWithUpdated: read(projectA({ updated: date(9) }), undefined, onlyA),
    projectAWithCancelledStory: read(projectA({ type: 'Story' }), undefined, onlyA),
    resolvedOnly: read(four(date(3), { created: null }), throughSeptember(30)),
    resolvedOnlyWithUpdated: read(four(date(3), { created: null, updated: date(3) }), throughSeptember(30)),
    fourResolvedAsClockTicks: readAsClockTicks(four(new Date(now), { updated: new Date('2026-12-01T12:00:00Z') })),
  }, {
    fourNoWindow: figures([0, 4, 0], 4, 8, 0),
    fourToSixth: figures([0, 4, 4], 0, 6, null),
    fourToThirtieth: figures([0, 4, 0], 4, 8, 0),
    fourResolvedInDecember: figures([0, 4, 4], 0, 30, 0),
    fourWithUpdated: figures([0, 4, 0], 4, 8, 0),
    projectA: figures([0, 3, 3], 0, 8, 0.875),
    projectAWithUpdated: figures([0, 3, 3], 0, 8, 0.875),
    projectAWithCancelledStory: figures([0, 3, 3], 0, 3, null),
    resolvedOnly: figures([null, null, null], 4, 2, null),
    resolvedOnlyWithUpdated: figures([null, null, null], 4, 2, null),
    fourResolvedAsClockTicks: figures([0, 4, 0], 4, 30, 0),
  });
});
