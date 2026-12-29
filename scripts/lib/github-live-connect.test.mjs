import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource } from './page-source.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

// 01 holds the GitHub sources and the retry check, 01b the cancel flag a read checks and the failure decoder; 03 and 03c supply the dashboard's import context, 04b the type table.
const sources = pageSource([
  '00-saved-github', '00a-live-issue-mapping', '01-live-connect', '01b-live-board-load', '01e-usage-model', '02c-transition-flow',
  '02d-percentiles', '02f-date-calculations', '02g-workflow-classification', '02h-normalized-issues', '03-state', '03c-dataset-exchange',
  '04b-work-item-types',
]);
const { context, page: { githubCiUpdatesValid, githubRepositoryToSnapshot, githubRepositoriesToSnapshot, githubStoredSource, mapImportedIssueRows, dashboardIssueImportContext, liveFailureText, GITHUB_ERRORS } } = loadPage(
  sources, ['githubCiUpdatesValid', 'githubRepositoryToSnapshot', 'githubRepositoriesToSnapshot', 'githubStoredSource', 'mapImportedIssueRows', 'dashboardIssueImportContext', 'liveFailureText', 'GITHUB_ERRORS'],
  { window: {}, structuredClone },
);
// A name looked up when a test uses it, so a function the page does not hold yet fails that test alone.
const pageFunction = name => context[name];

const READ = JSON.parse(readFileSync(resolve('fixtures/github-repository-current.json'), 'utf8')).metricRead;
const ENGINEERING = JSON.parse(readFileSync(resolve('fixtures/github-engineering-flow.json'), 'utf8')).answer;

// Browser wiring: tests/github-project*.spec.ts and tests/github-repository-model.spec.ts.
test('only a GitHub row takes its type from its labels; a Jira row is unchanged', () => {
  const types = [
    mapImportedIssueRows([{ 'Issue Type': '', Labels: 'bug' }],
      { ...dashboardIssueImportContext(), inputFormat: 'snapshot' })[0].type,
    mapImportedIssueRows([{ 'Issue Type': '', Labels: 'bug', github: {} }],
      { ...dashboardIssueImportContext(), inputFormat: 'snapshot' })[0].type,
  ];
  assert.deepEqual(types, ['', 'Bug']);
});

// Browser wiring: tests/github-connect.spec.ts. The sentences are written out here, never read back from the page.
test('only a whole HTTP status from 100 to 599 is quoted in a failure sentence', () => {
  const quoted = status => `GitHub answered with an error (HTTP ${status}) instead of the data. Wait a few minutes and try again.`;
  const plain = 'GitHub answered with an error instead of the data. Wait a few minutes and try again.';
  const cases = [
    [{ status: 100 }, quoted(100)],
    [{ status: 599 }, quoted(599)],
    [{ status: 99 }, plain],
    [{ status: 600 }, plain],
    [{ status: 502.5 }, plain],
    [{ status: '502' }, plain],
    [{}, plain],
  ];
  for (const [fields, sentence] of cases) {
    const failure = { kind: 'http-status', ...fields };
    assert.equal(liveFailureText(GITHUB_ERRORS, failure), sentence, JSON.stringify(failure));
  }
});

test('a retry update list is refused for any update it could not carry', () => {
  const held = ['PR_82', 'PR_110'];
  const accepted = [{ id: 'PR_82', ci: { kind: 'nochecks' } }, { id: 'PR_110', ci: null }];
  const refused = [
    ['not a list', { id: 'PR_82', ci: null }],
    ['an id the Project does not hold', [{ id: 'PR_elsewhere', ci: null }]],
    ['an id as a number', [{ id: 82, ci: null }]],
    ['one id twice', [{ id: 'PR_82', ci: null }, { id: 'PR_82', ci: { kind: 'nochecks' } }]],
    ['an update with an extra key', [{ id: 'PR_82', ci: null, repository: 'x/y' }]],
    ['an update without its evidence', [{ id: 'PR_82' }]],
    ['an update that is not an object', ['PR_82']],
    ['evidence of an unknown kind', [{ id: 'PR_82', ci: { kind: 'green' } }]],
    ['a counted verdict with a text count', [{ id: 'PR_82', ci: { kind: 'counted', failedHeads: '1', green: true } }]],
    ['a counted verdict with no failed commit that never passed', [{ id: 'PR_82', ci: { kind: 'counted', failedHeads: 0, green: false } }]],
    ['a budget verdict with no reset', [{ id: 'PR_82', ci: { kind: 'budgetexhausted' } }]],
    ['a not-read verdict', [{ id: 'PR_82', ci: { kind: 'notread' } }]],
  ];
  const verdicts = {
    accepted: githubCiUpdatesValid(accepted, new Set(held)),
    refused: refused.map(([label, updates]) => [label, githubCiUpdatesValid(updates, new Set(held))]),
  };
  assert.equal(verdicts.accepted, true);
  for (const [label, verdict] of verdicts.refused) assert.equal(verdict, false, label);
});

test('a Project CI retry cannot replace an outside-window exclusion', () => {
  const held = pageFunction('githubCiRetryIds')([{ github: { closingPrReviews: [
    { id: 'PR_82', mergedAt: '2026-08-15T10:00:00Z', ci: { kind: 'budgetexhausted', reset: '2026-09-01T01:00:00Z' } },
    { id: 'PR_110', mergedAt: '2026-08-01T23:59:59Z', ci: { kind: 'outsidewindow', readAt: '2026-09-01T00:00:00Z' } },
  ] } }]);
  const ci = { kind: 'counted', failedHeads: 0, green: true };
  const retry = { id: 'PR_82', ci };
  const excluded = { id: 'PR_110', ci };
  assert.equal(githubCiUpdatesValid([retry], held), true);
  assert.deepEqual({
    excluded: githubCiUpdatesValid([excluded], held),
    mixed: githubCiUpdatesValid([retry, excluded], held),
  }, { excluded: false, mixed: false }, 'a counted update for an outside-window merge must invalidate the whole retry');
});

// A repository read cut into its two stages, from the full read as the oracle: stage one holds each closing record
// with its legacy keys alone, the merged summary unread and no budget reset; the merged answer carries the rest.
const LEGACY_RECORD_KEYS = ['id', 'number', 'repository', 'mergedAt', 'review'];
function stagesOf(full) {
  const stageOne = structuredClone(full);
  stageOne.mergedPullRequests = { kind: 'notread' };
  stageOne.ciBudgetReset = null;
  const updates = new Map();
  for (const issue of stageOne.issues) {
    const reviews = issue.closingPrs?.reviews ?? [];
    reviews.forEach((record, i) => {
      if (!updates.has(record.id)) updates.set(record.id, { id: record.id, reverts: record.reverts, revertsCapped: record.revertsCapped, ci: record.ci });
      reviews[i] = Object.fromEntries(LEGACY_RECORD_KEYS.map(key => [key, record[key]]));
    });
  }
  const merged = {
    repositories: [{ repositoryId: full.repository.id, mergedPullRequests: full.mergedPullRequests, ciBudgetReset: full.ciBudgetReset }],
    qualityLimits: [], updates: [...updates.values()],
  };
  return { stageOne, merged };
}

// The fixture read with one unmerged closing record added, so the merged answer owes an update for a record that has nothing to revert.
const FULL = structuredClone(READ);
FULL.issues.find(issue => issue.id === 'I_REPOSITORY_2').closingPrs.reviews.push(
  { id: 'PR_504', number: 504, repository: 'octo-team/flow', mergedAt: null, review: { kind: 'missing' }, reverts: [], revertsCapped: false, ci: null });
// The same read as a second repository, for a combined read.
const renamedRead = read => JSON.parse(JSON.stringify(read).replaceAll('R_REPOSITORY', 'R_REPOSITORY_B')
  .replaceAll('I_REPOSITORY_', 'I_REPOSITORY_B_').replaceAll('PR_', 'PR_B').replaceAll('octo-team/flow', 'octo-team/flow-b'));
const FULL_B = renamedRead(FULL);

// What the page holds once the issues are in: the rows and the source. structuredClone gives host-realm copies deepEqual can compare.
const datasetOf = snapshot => {
  assert.equal(snapshot.outcome, 'ok', snapshot.reason);
  return { rawRows: snapshot.rawRows, columns: snapshot.columns, githubRepository: snapshot.githubRepository };
};
const SINGLE = { full: FULL, snapshot: read => githubRepositoryToSnapshot(read), stage: stagesOf(FULL) };
const COMBINED = {
  full: { reads: [FULL, FULL_B] }, snapshot: read => githubRepositoriesToSnapshot(read),
  stage: (([a, b]) => ({ stageOne: { reads: [a.stageOne, b.stageOne] },
    merged: { repositories: [...a.merged.repositories, ...b.merged.repositories], qualityLimits: [], updates: [...a.merged.updates, ...b.merged.updates] } }))([stagesOf(FULL), stagesOf(FULL_B)]),
};

test('a stage-one repository read pairs legacy records with an unread summary', () => {
  const { stageOne } = stagesOf(FULL);
  const staged = githubRepositoryToSnapshot(stageOne);
  const withEvidenceUnderUnread = structuredClone(stageOne);
  withEvidenceUnderUnread.issues.find(issue => issue.id === 'I_REPOSITORY_69').closingPrs.reviews[0] = FULL.issues.find(issue => issue.id === 'I_REPOSITORY_69').closingPrs.reviews[0];
  const legacyUnderRealSummary = { ...structuredClone(stageOne), mergedPullRequests: READ.mergedPullRequests };
  const unreadWithReason = { ...structuredClone(stageOne), mergedPullRequests: { kind: 'notread', reason: 'access' } };
  const mixedCombined = structuredClone(COMBINED.stage.stageOne);
  mixedCombined.reads[1] = FULL_B;
  const storedRefusal = snapshot => githubStoredSource(structuredClone({ ...datasetOf(snapshot), githubProject: null, liveBoardConfig: null })).refusal;
  const result = {
    staged: [staged.outcome, structuredClone(staged.githubRepository?.mergedPullRequests), staged.githubRepository?.ciBudgetReset],
    stagedRecordKeys: [...new Set(staged.rawRows.flatMap(row => row.github.closingPrReviews ?? []).flatMap(record => Object.keys(record)))],
    refused: [withEvidenceUnderUnread, legacyUnderRealSummary, unreadWithReason].map(read => githubRepositoryToSnapshot(read).outcome),
    combined: [githubRepositoriesToSnapshot(COMBINED.stage.stageOne).outcome, githubRepositoriesToSnapshot(mixedCombined).outcome],
    stored: storedRefusal(staged),
  };
  assert.deepEqual(result.staged, ['ok', { kind: 'notread' }, null]);
  assert.deepEqual(result.stagedRecordKeys, LEGACY_RECORD_KEYS);
  assert.deepEqual(result.refused, ['invalid', 'invalid', 'invalid']);
  assert.deepEqual(result.combined, ['ok', 'invalid']);
  assert.equal(result.stored, '');
  // A stored copy that mixes the shapes is refused too: put a record with evidence under the unread summary.
  const mixedStored = datasetOf(staged);
  mixedStored.rawRows.find(row => row.github.closingPrReviews?.length).github.closingPrReviews[0] = structuredClone(FULL.issues[0].closingPrs.reviews[0]);
  assert.notEqual(githubStoredSource(structuredClone({ ...mixedStored, githubProject: null, liveBoardConfig: null })).refusal, '');
});

test('outside-window CI evidence is valid only on an excluded merged record', () => {
  const old = '2026-08-01T23:59:59Z';
  const readAt = '2026-09-01T00:00:00Z';
  const marker = { kind: 'outsidewindow', readAt };
  const cases = [
    [old, marker, true],
    ['2026-09-01T00:00:01Z', marker, true],
    ['2026-08-02T00:00:00Z', marker, false],
    ['2026-08-15T10:00:00Z', marker, false],
    [readAt, marker, false],
    [null, marker, false],
    [old, { kind: 'outsidewindow' }, false],
    [old, { ...marker, readAt: 'tomorrow' }, false],
    [old, { ...marker, readAt: '2026-09-31T00:00:00Z' }, false],
    [old, { ...marker, failedHeads: 0 }, false],
    [old, { kind: 'counted', failedHeads: 1, green: true }, true],
  ];
  const observed = cases.map(([mergedAt, ci]) => {
    const read = structuredClone(FULL);
    const links = read.issues.find(issue => issue.id === 'I_REPOSITORY_2').closingPrs;
    links.mergedAt = links.reviews[0].mergedAt = mergedAt;
    // Build the stored copy before inserting the evidence so live validation cannot hide a storage error.
    const saved = structuredClone(datasetOf(githubRepositoryToSnapshot(read)));
    saved.rawRows.find(row => row.github.issueId === 'I_REPOSITORY_2').github.closingPrReviews[0].ci = ci;
    links.reviews[0].ci = ci;
    const { stageOne, merged } = stagesOf(read);
    const staged = pageFunction('githubRepositoryMergedAnswerFrom')(merged, datasetOf(githubRepositoryToSnapshot(stageOne)));
    return [
      githubRepositoryToSnapshot(read).outcome === 'ok',
      staged !== null,
      githubStoredSource({ ...saved, githubProject: null, liveBoardConfig: null }).refusal === '',
    ];
  });
  assert.deepEqual(observed, cases.map(([, , valid]) => [valid, valid, valid]));
  const held = new Set(['PR_504']);
  assert.equal(githubCiUpdatesValid([{ id: 'PR_504', ci: marker }], held), false);
  assert.equal(githubCiUpdatesValid([{ id: 'PR_504', ci: { kind: 'nochecks' } }], held), true);
});

test('a stored repository whose budget-exhausted verdict has no CI budget reset is refused', () => {
  const reset = '2026-08-21T11:00:00Z';
  const single = datasetOf(githubRepositoryToSnapshot(FULL));
  const combined = datasetOf(githubRepositoriesToSnapshot({ reads: [FULL, FULL_B] }));
  const mergedId = single.rawRows.flatMap(row => row.github.closingPrReviews ?? []).find(record => record.mergedAt !== null)?.id;
  assert.ok(mergedId, 'the fixture holds a merged stored record');
  // A pull request closing several issues carries the same verdict on every stored record of it.
  const withBudgetVerdict = (dataset, memberReset, sourceReset) => {
    const value = structuredClone(dataset);
    const records = value.rawRows.flatMap(row => row.github.closingPrReviews ?? []).filter(record => record.id === mergedId);
    assert.ok(records.length > 0, 'the dataset holds a stored record of the merged pull request');
    for (const record of records) record.ci = { kind: 'budgetexhausted', reset };
    if (value.githubRepository.kind === 'repositories') {
      value.githubRepository.repositories[0].ciBudgetReset = memberReset;
      value.githubRepository.ciBudgetReset = sourceReset;
    } else {
      value.githubRepository.ciBudgetReset = memberReset;
    }
    return value;
  };
  const cases = [
    { label: 'unchanged single', value: single, refused: false },
    { label: 'unchanged combined', value: combined, refused: false },
    { label: 'single budget verdict with no source reset', value: withBudgetVerdict(single, null, null), refused: true },
    { label: 'single budget verdict with the source reset', value: withBudgetVerdict(single, reset, reset), refused: false },
    { label: 'combined budget verdict with no member or combined reset', value: withBudgetVerdict(combined, null, null), refused: true },
    { label: 'combined budget verdict with the member and combined reset', value: withBudgetVerdict(combined, reset, reset), refused: false },
  ];
  const results = cases.map(({ label, value }) => {
    const out = githubStoredSource(structuredClone({ ...value, githubProject: null, liveBoardConfig: null }));
    return { label, refused: out.repository === null, cause: out.refusal.trim().length > 0 };
  });
  assert.deepEqual(results, cases.map(({ label, refused }) => ({ label, refused, cause: refused })));
});

test('a merged answer applies whole or not at all', () => {
  const mergedAnswerFrom = pageFunction('githubRepositoryMergedAnswerFrom');
  const applyMergedAnswer = pageFunction('githubApplyMergedAnswer');
  const limit = repositoryId => [{ repositoryId, reason: 'request-cap', stages: ['merged-pulls'], reset: null, retryAfterSeconds: null }];
  for (const [name, { full, snapshot, stage }] of Object.entries({ single: SINGLE, combined: COMBINED })) {
    const dataset = datasetOf(snapshot(stage.stageOne));
    const before = JSON.stringify(dataset);
    // Each corruption sits at the end of its list where it can, so a check that assigned as it went would already have changed the source.
    const refusals = {
      'a member missing': answer => { answer.repositories.pop(); },
      'a member twice': answer => { answer.repositories.push(structuredClone(answer.repositories[0])); },
      'a member nobody selected': answer => { answer.repositories.at(-1).repositoryId = 'R_ELSEWHERE'; },
      'a member still unread': answer => { answer.repositories.at(-1).mergedPullRequests = { kind: 'notread' }; },
      'a member with an unreadable reset': answer => { answer.repositories.at(-1).ciBudgetReset = 'tomorrow'; },
      'an extra key on the answer': answer => { answer.extra = true; },
      'an extra key on an update': answer => { answer.updates.at(-1).extra = true; },
      'a missing key on the answer': answer => { delete answer.qualityLimits; },
      'an update id twice': answer => { answer.updates.push(structuredClone(answer.updates[0])); },
      'an update for a record nobody holds': answer => { answer.updates.push({ id: 'PR_ELSEWHERE', reverts: [], revertsCapped: false, ci: null }); },
      'a held record without its update': answer => { answer.updates.pop(); },
      'a last update that is invalid': answer => { answer.updates.at(-1).ci = { kind: 'counted', failedHeads: 0, green: false }; },
      'a verdict on an unmerged record': answer => { answer.updates.find(update => update.id.endsWith('504')).ci = { kind: 'nochecks' }; },
      'limits that name no member': answer => { answer.qualityLimits = limit('R_ELSEWHERE'); },
    };
    if (name === 'combined') {
      refusals['limits the summaries do not bear out'] = answer => { answer.qualityLimits = limit(answer.repositories[1].repositoryId); };
    }
    for (const [label, corrupt] of Object.entries(refusals)) {
      const answer = structuredClone(stage.merged);
      corrupt(answer);
      assert.equal(mergedAnswerFrom(answer, dataset), null, `${name}: ${label}`);
      assert.equal(JSON.stringify(dataset), before, `${name}: ${label} left the source changed`);
    }
    const checked = mergedAnswerFrom(structuredClone(stage.merged), dataset);
    assert.notEqual(checked, null, `${name}: the whole answer`);
    assert.equal(JSON.stringify(dataset), before, `${name}: checking changes nothing`);
    applyMergedAnswer(checked);
    assert.deepEqual(structuredClone(dataset), structuredClone(datasetOf(snapshot(full))), `${name}: stage one plus the merged answer is the full read`);
  }
});

test('an engineering answer binds every repository or none', () => {
  const bindEngineeringFlow = pageFunction('githubBindEngineeringFlow');
  const entries = () => [structuredClone(ENGINEERING[0]), { ...structuredClone(ENGINEERING[0]), repositoryId: 'R_REPOSITORY_B' }];
  const attempt = list => {
    const source = githubRepositoriesToSnapshot({ reads: [FULL, FULL_B] }).githubRepository;
    return { sentence: bindEngineeringFlow(source.repositories, list, 'repository'), bound: structuredClone(source.repositories.map(member => Object.hasOwn(member, 'engineeringFlow'))), source };
  };
  const changesSentence = 'GitHub’s pull request and deployment evidence has fields other than the ones a GitHub read writes. Load the repository again.';
  const differentLead = 'GitHub returned pull request and deployment evidence for different repositories from the selected repositories.';

  const whole = attempt(entries());
  assert.deepEqual([whole.sentence, whole.bound], ['', [true, true]]);
  assert.deepEqual(structuredClone(whole.source.repositories.map(member => member.engineeringFlow.readAt)), [ENGINEERING[0].readAt, ENGINEERING[0].readAt]);
  const reversed = attempt(entries().reverse());
  assert.deepEqual([reversed.sentence, reversed.bound], ['', [true, true]], 'entries bind by repository, not by position');

  const lastWithoutChanges = entries();
  delete lastWithoutChanges[1].changes;
  const firstWithoutChanges = entries();
  delete firstWithoutChanges[0].changes;
  const refused = {
    'the last entry invalid': [lastWithoutChanges, changesSentence],
    'the first entry invalid': [firstWithoutChanges, changesSentence],
    'an entry missing': [entries().slice(0, 1), null],
    'an entry for a repository nobody selected': [[entries()[0], { ...entries()[1], repositoryId: 'R_ELSEWHERE' }], null],
    'an entry twice': [[entries()[0], entries()[0]], null],
    'no list': [null, null],
  };
  for (const [label, [list, sentence]] of Object.entries(refused)) {
    const result = attempt(list);
    if (sentence) assert.equal(result.sentence, sentence, label);
    else assert.ok(result.sentence.startsWith(differentLead) && result.sentence.endsWith(' Load the repository again.'), `${label}: ${result.sentence}`);
    assert.equal(result.sentence.includes('current dataset'), false, `${label}: the dataset is already shown`);
    assert.deepEqual(result.bound, [false, false], `${label}: none bound`);
  }
});

test('a live engineering answer without change evidence is refused', () => {
  const bindEngineeringFlow = pageFunction('githubBindEngineeringFlow');
  const withoutChanges = structuredClone(ENGINEERING);
  delete withoutChanges[0].changes;
  const withoutDeployments = structuredClone(ENGINEERING);
  delete withoutDeployments[0].changes.productionDeployments;
  const source = () => githubRepositoryToSnapshot(structuredClone(READ)).githubRepository;
  const admittedSource = source();
  const result = {
    refusal: bindEngineeringFlow([source()], withoutChanges, 'repository'),
    withoutDeployments: bindEngineeringFlow([source()], withoutDeployments, 'repository'),
    admitted: bindEngineeringFlow([admittedSource], structuredClone(ENGINEERING), 'repository'),
  };
  assert.equal(result.refusal, 'GitHub’s pull request and deployment evidence has fields other than the ones a GitHub read writes. Load the repository again.');
  assert.equal(result.withoutDeployments, 'GitHub’s pull request and deployment evidence has fields other than the ones a deployment read writes. Load the repository again.');
  assert.equal(result.admitted, '');
  assert.equal(Object.hasOwn(admittedSource, 'engineeringFlow'), true);
});

test('a failed engineering read records change evidence as unavailable', () => {
  const engineeringFlowUnread = pageFunction('githubEngineeringFlowUnread');
  const bindEngineeringFlow = pageFunction('githubBindEngineeringFlow');
  const source = githubRepositoryToSnapshot(structuredClone(READ)).githubRepository;
  const seenAt = '2026-09-02T12:00:00Z';
  const unavailable = { reviews: { status: 'unavailable', reason: 'read-failed', reset: null },
    changes: { status: 'unavailable', reason: 'read-failed', reset: null, deploymentsMissing: [] } };
  const entries = structuredClone(engineeringFlowUnread([source], seenAt));
  assert.deepEqual(entries, [{ repositoryId: READ.repository.id, readAt: READ.readAt, ...unavailable }]);
  assert.equal(bindEngineeringFlow([source], entries, 'repository'), '');

  // A Project's repository carries no read time of its own, so the failure is dated when it was seen.
  const projectMember = { id: 'R_a', nameWithOwner: 'flowgauge-labs/flow-metrics-dashboard' };
  const projectEntries = structuredClone(engineeringFlowUnread([projectMember], seenAt));
  assert.deepEqual(projectEntries, [{ repositoryId: 'R_a', readAt: seenAt, ...unavailable }]);
  assert.equal(bindEngineeringFlow([projectMember], projectEntries, 'Project'), '');
});

// Rust names a dropped connection `unreachable`; the page keeps no reason for it and records it as a failed read.
test('an unreachable engineering read binds as a failed read', () => {
  const bindEngineeringFlow = pageFunction('githubBindEngineeringFlow');
  const source = githubRepositoryToSnapshot(structuredClone(READ)).githubRepository;
  const entries = [{ repositoryId: READ.repository.id, readAt: READ.readAt,
    reviews: { status: 'unavailable', reason: 'unreachable', reset: null },
    changes: { status: 'unavailable', reason: 'unreachable', reset: null, deploymentsMissing: [] } }];
  assert.equal(bindEngineeringFlow([source], entries, 'repository'), '');
  assert.deepEqual(structuredClone(source.engineeringFlow), { readAt: READ.readAt,
    reviews: { status: 'unavailable', reason: 'read-failed', reset: null },
    changes: { status: 'unavailable', reason: 'read-failed', reset: null, deploymentsMissing: [] } });
});

test('an estimate answer that is not whole reads as cannot estimate', () => {
  const estimateFrom = pageFunction('githubRepositoryEstimateFrom');
  const whole = () => ({ issues: 40, mergedPullRequests: 20, repositories: 1, probeRequests: 3, stageOneRequests: 3, fits: true, big: false,
    firstSeconds: { low: 3, high: 8 }, seconds: { low: 9, high: 179 },
    core: { low: 4, high: 205, remaining: 5000, reset: 1893456000 }, graphql: { low: 3, high: 26, remaining: 5000, reset: 1893456000 } });
  const changed = change => { const answer = whole(); change(answer); return answer; };
  const refused = [
    ['null', null],
    ['an array', []],
    ['a missing field', changed(a => { delete a.probeRequests; })],
    ['an extra field', changed(a => { a.note = 'x'; })],
    ['a negative count', changed(a => { a.issues = -1; })],
    ['a negative allowance', changed(a => { a.core.remaining = -1; })],
    ['a low above its high', changed(a => { a.seconds = { low: 179, high: 9 }; })],
    ['a fraction', changed(a => { a.graphql.high = 26.5; })],
    ['a count past the safe integers', changed(a => { a.mergedPullRequests = 2 ** 53; })],
    ['a numeric string', changed(a => { a.stageOneRequests = '3'; })],
    ['a verdict that is not a boolean', changed(a => { a.big = 'no'; })],
    ['another number of repositories', changed(a => { a.repositories = 2; })],
  ];
  const verdicts = {
    accepted: estimateFrom(whole(), 1),
    refused: refused.map(([label, answer]) => [label, estimateFrom(answer, 1)]),
  };
  assert.deepEqual(structuredClone(verdicts.accepted), whole());
  for (const [label, verdict] of verdicts.refused) assert.equal(verdict, null, label);
});

// ── Moved from the browser specs ─────────────────────────────────────────────
// (browser halves: tests/live-connect.spec.ts, tests/github-repository-availability.spec.ts,
// tests/live-offline-pull.spec.ts and tests/board-copies.spec.ts)
const pageNames = (names, page = context) => loadPage('', names, page).page;
const evaluate = (body, input) => structuredClone(body(structuredClone(input)));

const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();

// Two issues: TEAM-1 (resolved, blocked Jan10–Jan13 = 3d) and TEAM-2 (WIP, currently flagged).
const CANNED = {
  partial: false,
  errors: [],
  issues: [
    {
      key: 'TEAM-1',
      fields: { summary: 'Build it', issuetype: 'Story', status: 'Done', statusCategory: 'Done', priority: 'High', assignee: 'Ann', reporter: 'Bob', project: 'TEAM', labels: ['backend', 'api'], created: D(1, 1), resolutiondate: D(1, 20), flagged: false },
      changelog: { histories: [
        { created: D(1, 5), author: { displayName: 'Ann' }, items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: D(1, 10), author: { displayName: 'Ann' }, items: [{ field: 'Flagged', fieldId: 'customfield_10021', toString: 'Impediment' }] },
        { created: D(1, 13), author: { displayName: 'Ann' }, items: [{ field: 'Flagged', fieldId: 'customfield_10021', toString: '' }] },
        { created: D(1, 20), author: { displayName: 'Bob' }, items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] },
    },
    {
      key: 'TEAM-2',
      fields: { summary: 'Stuck', issuetype: 'Story', status: 'In Progress', statusCategory: 'In Progress', created: D(1, 2), flagged: true },
      changelog: { histories: [
        { created: D(1, 3), author: { displayName: 'Ann' }, items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: D(1, 6), author: { displayName: 'Ann' }, items: [{ field: 'Flagged', fieldId: 'customfield_10021', toString: 'Impediment' }] },
      ] },
    },
  ],
};

// existing behaviour
test('Jira parent shapes refuse malformed fresh loads and refreshes: calculation', () => {
  const { JIRA_SOURCE } = pageNames(['JIRA_SOURCE'], loadUploadedPage(null));
  const refusal = 'Could not load Jira data: an issue or text field has an unsupported format. Try loading again.';
  const valid = structuredClone(CANNED);
  valid.issues[0].fields.parent = { key: 'OUTSIDE-9' };
  const matrix = evaluate(({ valid, refusal }) => {
    const request = { project: 'TEAM', boardShape: null, boardLabel: null };
    const local = { causeTagsKey: null, causeTags: { tags: {}, readIssue: null } }; // no stored read for the board
    const cases = [
      ...[undefined, null, {}, { key: undefined }, { key: null }, { key: '' }, { key: 'OUTSIDE-9' }]
        .map(parent => ({ parent, accepted: true })),
      ...[0, 42, false, true, '', 'OUTSIDE-9', [], [{ key: 'OUTSIDE-9' }]]
        .map(parent => ({ parent, accepted: false })),
      ...[0, 42, false, true, [], { unexpected: 'value' }]
        .map(key => ({ parent: { key }, accepted: false })),
    ];
    return cases.map(({ parent, accepted }, index) => {
      const input = structuredClone(valid);
      if (parent === undefined) delete input.issues[0].fields.parent;
      else input.issues[0].fields.parent = parent;
      const mapped = JIRA_SOURCE.map(input, request, false, local);
      return { index, expected: accepted ? 'dataset' : refusal, actual: mapped.dataset ? 'dataset' : mapped.refusal };
    });
  }, { valid, refusal });
  assert.equal(matrix.length, 21);
  // Every case runs before any mismatch is reported.
  assert.deepEqual(matrix.filter(result => result.actual !== result.expected), []);
});

// existing behaviour
test('fresh Jira text validation refuses malformed pulls without replacing the current dataset: calculation', () => {
  const { JIRA_SOURCE, commitDataset } = pageNames(['JIRA_SOURCE', 'commitDataset'], loadUploadedPage(null));
  const refusal = 'Could not load Jira data: an issue or text field has an unsupported format. Try loading again.';
  // A dataset on screen first, loaded through the same mapping: a refusal then says that it is unchanged.
  const loaded = JIRA_SOURCE.map(structuredClone(CANNED), { project: 'TEAM', boardShape: null, boardLabel: null }, false,
    { causeTagsKey: null, causeTags: { tags: {}, readIssue: null } });
  assert.equal(commitDataset({ ...loaded.dataset, fresh: true }).ok, true);
  // The fresh-connect boundary mirrors the restore rule: absent, null and string text values only, including empty strings.
  const matrix = evaluate(({ valid, refusal }) => {
    const request = { project: 'TEAM', boardShape: null, boardLabel: null };
    const local = { causeTagsKey: null, causeTags: { tags: {}, readIssue: null } }; // no stored read for the board
    const results = [];
    const check = (name, input, accepted) => {
      const mapped = JIRA_SOURCE.map(input, request, false, local);
      results.push({ name, expected: accepted ? 'dataset' : refusal + ' Your current dataset is unchanged.',
        actual: mapped.dataset ? 'dataset' : mapped.refusal });
    };
    for (const field of ['key', 'summary', 'issuetype', 'status', 'statusCategory', 'resolution', 'priority', 'assignee', 'reporter', 'project']) {
      for (const value of [42, 0, true, false, [], {}]) {
        const input = structuredClone(valid);
        const cells = field === 'key' ? input.issues[0] : input.issues[0].fields;
        cells[field] = value;
        check(`${field}: ${JSON.stringify(value)}`, input, false);
      }
      for (const value of [null, undefined, '', 'Supported text']) {
        const input = structuredClone(valid);
        const cells = field === 'key' ? input.issues[0] : input.issues[0].fields;
        if (value === undefined) delete cells[field];
        else cells[field] = value;
        check(`${field}: ${String(value)}`, input, true);
      }
    }
    for (const issue of [null, undefined, [], 42, true, 'issue']) {
      check(`issue container: ${String(issue)}`, { ...valid, issues: [issue] }, false);
    }
    for (const fields of [[], 42, true, 'fields']) {
      const input = structuredClone(valid);
      input.issues[0].fields = fields;
      check(`fields container: ${String(fields)}`, input, false);
    }
    for (const fields of [null, undefined, {}]) {
      const input = structuredClone(valid);
      if (fields === undefined) delete input.issues[0].fields;
      else input.issues[0].fields = fields;
      check(`fields container: ${String(fields)}`, input, true);
    }
    for (const issues of [42, true, 'issues', {}]) {
      check(`issues container: ${String(issues)}`, { ...valid, issues }, false);
    }
    return results;
  }, { valid: CANNED, refusal });
  assert.equal(matrix.length, 117);
  for (const result of matrix) assert.equal(result.actual, result.expected, result.name);
});

// existing behaviour
test('a corrupt not-read verdict is refused: calculation', () => {
  const githubCiValid = pageFunction('githubCiValid');
  assert.deepEqual({
    withoutFlag: githubCiValid({ kind: 'notread' }),
    withFlag: githubCiValid({ kind: 'notread' }, true),
    extraField: githubCiValid({ kind: 'notread', x: 1 }, true),
  }, { withoutFlag: false, withFlag: true, extraField: false });
});

// existing behaviour
test('a restart with no connection shows the saved GitHub Project with the offline note and its login: calculation', () => {
  const liveLatestSavedPull = pageFunction('liveLatestSavedPull');
  // Of two saved copies the later one is chosen, though it comes second.
  const record = { pulledAt: '2026-09-01T09:00:00.000Z' };
  const later = { ...record, pulledAt: new Date(Date.parse(record.pulledAt) + 60_000).toISOString() };
  assert.deepEqual(liveLatestSavedPull([record, later]), later);
});

// existing behaviour
test("a second Jira board, Project or repository keeps the first one's saved copy: calculation", () => {
  const { GITHUB_REPOSITORY_SOURCE } = pageNames(['GITHUB_REPOSITORY_SOURCE']);
  // One selection is one copy whatever order its repositories were chosen in.
  assert.deepEqual([[202, 101], [101, 202]].map(order =>
    GITHUB_REPOSITORY_SOURCE.savedPull.identity({ repositories: order.map(installationId => ({ installationId, repositoryId: 'R_REPOSITORY' })) })),
    ['101:R_REPOSITORY,202:R_REPOSITORY', '101:R_REPOSITORY,202:R_REPOSITORY']);
});
