import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

const sources = PIECES.filter(name => [
  'script/02c-transition-flow.js', 'script/02d-percentiles.js', 'script/02e-completion-reopen.js',
  'script/02f-date-calculations.js', 'script/02g-workflow-classification.js', 'script/02h-normalized-issues.js',
].includes(name))
  .map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const mapping = vm.runInNewContext(`${sources}\n;({
  mapNormalizedIssueFields, mapSnapshotRows, mapTransitionRows, collectMultiValue,
})`);

function dependencies(overrides = {}) {
  return {
    parseJiraDate: () => null,
    collectMultiValue: () => [],
    computeLeadTime: () => {},
    githubIsBlockedLabel: label => label === 'blocked',
    githubTypeFromLabels: () => 'Task',
    githubLabelTypes: null,
    ...overrides,
  };
}

test('Normalized issue fields use explicit dependencies and preserve source identity', () => {
  const metadata = Object.freeze({ nodeId: 'node-1' });
  const source = Object.freeze({
    'Issue key': ' A-1 ', 'Issue Key': 'ignored', Key: 'also ignored', Summary: '<b>Title</b>',
    'Issue Type': 'Story', Type: 'ignored', Status: 'In Progress', 'Status Category': 'indeterminate',
    Resolution: 'Fixed', Priority: 'High', Assignee: 'Alex', Reporter: 'Sam',
    'Project key': 'A', 'Project name': 'ignored', Created: 'created', Resolved: 'resolved',
    Updated: 'updated', 'Status Category Changed': 'changed', 'Custom field (Flagged)': ' Impediment ',
    github: metadata,
  });
  const dates = [new Date('2025-01-01T00:00:00Z'), new Date('2025-01-04T00:00:00Z'),
    new Date('2025-01-05T00:00:00Z'), new Date('2025-01-03T00:00:00Z')];
  const calls = [];
  const labelMap = new Map([['bug', 'Bug']]);
  const deps = dependencies({
    parseJiraDate: value => { calls.push(value); return dates[calls.length - 1]; },
    collectMultiValue: (row, field) => {
      assert.equal(row, source);
      calls.push(field);
      return { Labels: ['bug'], Component: ['UI', 'API'], Sprint: ['Sprint 1'] }[field];
    },
    computeLeadTime: norm => {
      calls.push('lead');
      assert.equal(norm.created, dates[0]);
      assert.equal(norm.resolved, dates[1]);
      assert.equal(norm.leadTime, null);
      assert.equal(norm.leadTimeEndIsFallback, false);
      assert.equal(norm.flagged, false);
      norm.leadTime = 17;
      norm.leadTimeEndIsFallback = true;
    },
    githubIsBlockedLabel: label => { calls.push(`blocked:${label}`); return false; },
    githubTypeFromLabels: () => { assert.fail('Native type must take precedence'); },
    githubLabelTypes: labelMap,
  });
  const result = mapping.mapNormalizedIssueFields(source, 7, deps);
  assert.deepEqual({ ...result, labels: [...result.labels], components: [...result.components], sprints: [...result.sprints] }, {
    _idx: 7, key: ' A-1 ', parentKey: null, summary: '<b>Title</b>', type: 'Story', status: 'In Progress',
    statusCategory: 'indeterminate', resolution: 'Fixed', priority: 'High', assignee: 'Alex', reporter: 'Sam',
    project: 'A', created: dates[0], resolved: dates[1], updated: dates[2], statusCategoryChanged: dates[3],
    labels: ['bug'], components: ['UI', 'API'], sprints: ['Sprint 1'], leadTime: 17,
    leadTimeEndIsFallback: true, flagged: false, github: metadata,
  });
  assert.equal(result.github, metadata);
  assert.deepEqual(calls, ['created', 'resolved', 'updated', 'changed', 'Labels', 'Component', 'Sprint', 'lead', 'blocked:bug']);
  assert.equal(Object.hasOwn(result, '_raw'), false);
  assert.equal(Object.hasOwn(result, 'timeInStatus'), false);
  const empty = mapping.mapNormalizedIssueFields(Object.freeze({}), 0, dependencies());
  assert.deepEqual({ ...empty, labels: [...empty.labels], components: [...empty.components], sprints: [...empty.sprints] }, {
    _idx: 0, key: '', parentKey: null, summary: '', type: '', status: '', statusCategory: '', resolution: '', priority: '',
    assignee: '', reporter: '', project: '', created: null, resolved: null, updated: null, statusCategoryChanged: null,
    labels: [], components: [], sprints: [], leadTime: null, leadTimeEndIsFallback: false, flagged: false,
  });
  const fallback = mapping.mapNormalizedIssueFields(Object.freeze({ 'Issue Key': 'B-2', Type: 'Bug', 'Project name': 'Project', Flagged: 'impediment' }), 1, dependencies());
  assert.equal(fallback.key, 'B-2');
  assert.equal(fallback.type, 'Bug');
  assert.equal(fallback.project, 'Project');
  assert.equal(fallback.flagged, true);
  assert.equal(mapping.mapNormalizedIssueFields(Object.freeze({ Key: 'C-3' }), 2, dependencies()).key, 'C-3');
  for (const map of [labelMap, null]) {
    const github = mapping.mapNormalizedIssueFields(Object.freeze({ github: metadata }), 0, dependencies({
      collectMultiValue: (_row, field) => field === 'Labels' ? ['blocked', 'bug'] : [],
      githubTypeFromLabels: (labels, suppliedMap) => {
        assert.deepEqual([...labels], ['blocked', 'bug']);
        assert.equal(suppliedMap, map);
        return 'Bug';
      },
      githubLabelTypes: map,
    }));
    assert.equal(github.type, 'Bug');
    assert.equal(github.flagged, true);
    assert.equal(github.github, metadata);
  }
  for (const github of ['csv cell', null, undefined]) {
    const jira = mapping.mapNormalizedIssueFields(Object.freeze({ github, Flagged: 'impediment' }), 0, dependencies({
      githubIsBlockedLabel: () => assert.fail('CSV metadata must not enter the GitHub gate'),
      githubTypeFromLabels: () => assert.fail('CSV metadata must not enter the GitHub gate'),
    }));
    assert.equal(Object.hasOwn(jira, 'github'), false);
    assert.equal(jira.type, '');
    assert.equal(jira.flagged, true);
  }
});

test('Parent keys follow Jira column precedence without resolving the parent', () => {
  const cases = [
    ['explicit key beats numeric Parent and Epic aliases',
      { 'Parent key': ' OUTSIDE-9 ', Parent: '123', 'Custom field (Epic Link)': 'EPIC-7', 'Epic Link': 'EPIC-8' }, 'OUTSIDE-9'],
    ['explicit key beats key-valued Parent', { 'Parent key': 'OUTSIDE-9', Parent: 'OTHER-2' }, 'OUTSIDE-9'],
    ['key-valued Parent beats Epic aliases',
      { Parent: ' OUTSIDE-9 ', 'Custom field (Epic Link)': 'EPIC-7', 'Epic Link': 'EPIC-8' }, 'OUTSIDE-9'],
    ['custom Epic alias beats plain Epic alias', { 'Custom field (Epic Link)': ' EPIC-7 ', 'Epic Link': 'EPIC-8' }, 'EPIC-7'],
    ['custom Epic alias alone', { 'Custom field (Epic Link)': 'EPIC-7' }, 'EPIC-7'],
    ['plain Epic alias alone', { 'Epic Link': ' EPIC-7 ' }, 'EPIC-7'],
    ['missing columns', {}, null],
    ['blank columns', { 'Parent key': ' ', Parent: '\t', 'Custom field (Epic Link)': '', 'Epic Link': ' ' }, null],
    ['null columns', { 'Parent key': null, Parent: null, 'Custom field (Epic Link)': null, 'Epic Link': null }, null],
    ['blank and null candidates fall through', { 'Parent key': ' ', Parent: null, 'Custom field (Epic Link)': '', 'Epic Link': 'EPIC-7' }, 'EPIC-7'],
    ['numeric Parent alone', { Parent: ' 54869 ' }, null],
    ['numeric Parent falls through to Epic', { Parent: '54869', 'Custom field (Epic Link)': 'EPIC-7' }, 'EPIC-7'],
    ['Parent ID is not a key alias', { 'Parent ID': 'OUTSIDE-9' }, null],
    ['object explicit key is skipped', { 'Parent key': { key: 'WRONG-1' }, Parent: 'OUTSIDE-9' }, 'OUTSIDE-9'],
    ['array Parent is skipped', { Parent: ['WRONG-1'], 'Custom field (Epic Link)': 'EPIC-7' }, 'EPIC-7'],
    ['boolean custom Epic is skipped', { 'Custom field (Epic Link)': true, 'Epic Link': 'EPIC-7' }, 'EPIC-7'],
    ['non-text candidates are not coerced', { 'Parent key': false, Parent: 54869, 'Custom field (Epic Link)': {}, 'Epic Link': ['WRONG-1'] }, null],
    ['non-text final alias is skipped', { 'Epic Link': true }, null],
    ['other key strings remain opaque', { Parent: ' mixed_case/key ' }, 'mixed_case/key'],
  ];
  for (const [label, fields, expected] of cases) {
    const source = Object.freeze({ 'Issue key': 'CHILD-1', ...fields });
    const mapFields = (row, idx) => mapping.mapNormalizedIssueFields(row, idx, dependencies());
    assert.equal(mapFields(source, 0).parentKey, expected, label);
    const snapshot = mapping.mapSnapshotRows([source], mapFields);
    const transitions = mapping.mapTransitionRows([source], {
      mapIssueLevelFields: mapFields, parseJiraDate: () => null,
    });
    for (const rows of [snapshot, transitions]) {
      assert.equal(rows.length, 1, label);
      assert.equal(rows[0].key, 'CHILD-1', label);
      assert.equal(rows[0].parentKey, expected, label);
      assert.equal(rows[0]._raw, source, label);
    }
  }
});

test('Snapshot mapping preserves keys raw rows and stored status values', () => {
  const first = {
    Key: ' A-1 ', Summary: '<script>untrusted</script>',
    'Custom field ([CHART] Time in Status)': '1_*:*_1_*:*_10_*|*_1_*:*_2_*:*_20_*|*_negative_*:*_1_*:*_-7_*|*_huge_*:*_1_*:*_' + '9'.repeat(400) +
      '_*|*_bad_*:*_1_*:*_NaN_*|*_short_*:*_2_*|*_extra_*:*_1_*:*_3_*:*_4_*|*___proto___*:*_1_*:*_30_*|*_constructor_*:*_1_*:*_40_*|*_toString_*:*_1_*:*_50',
  };
  const second = Object.freeze({ 'Issue key': 'B-2', 'Custom field ([CHART] Time in Status)': '  ' });
  const third = Object.freeze({ Key: 'C-3' });
  const raw = Object.freeze([first, second, third]);
  const calls = [];
  const rows = mapping.mapSnapshotRows(raw, (src, idx) => {
    calls.push([src, idx]);
    return mapping.mapNormalizedIssueFields(src, idx, dependencies());
  });
  assert.deepEqual(Array.from(rows, row => [row.key, row._idx]), [[' A-1 ', 0], ['B-2', 1], ['C-3', 2]]);
  assert.equal(rows[0].summary, '<script>untrusted</script>');
  assert.equal(rows[0]._raw, first);
  assert.equal(rows[1]._raw, second);
  assert.equal(rows[2]._raw, third);
  assert.deepEqual(calls, [[first, 0], [second, 1], [third, 2]]);
  assert.deepEqual(Object.entries(rows[0].timeInStatus), [
    ['1', 20], ['negative', -7], ['huge', Infinity], ['constructor', 40], ['toString', 50],
  ]);
  assert.equal(Object.hasOwn(rows[0].timeInStatus, '__proto__'), false);
  assert.equal(Object.hasOwn(rows[0].timeInStatus, 'bad'), false);
  assert.equal(Object.hasOwn(rows[0].timeInStatus, 'short'), false);
  assert.equal(Object.hasOwn(rows[0].timeInStatus, 'extra'), false);
  for (const row of rows) {
    assert.equal(Object.hasOwn(row, 'transitions'), false);
    assert.equal(Object.hasOwn(row, 'invalidTransitionRows'), false);
  }
  assert.deepEqual(Object.entries(rows[1].timeInStatus), []);
  assert.deepEqual(Object.entries(rows[2].timeInStatus), []);
  assert.equal(first.Key, ' A-1 ');
  assert.deepEqual([...mapping.mapSnapshotRows(Object.freeze([]), () => assert.fail('No empty-input callback'))], []);
});

test('Transition mapping preserves grouping ordering and malformed history', () => {
  const first = { Key: ' A-1 ', Summary: 'First metadata',
    'Status Transition.date': 'later', 'Status Transition.from': ' Work ', 'Status Transition.to': ' Done ',
    'Status Transition.authorDisplayName': ' Alex ' };
  const empty = Object.freeze({ 'Issue key': ' B-2 ', Summary: 'No history',
    'Status Transition.date': ' ', 'Status Transition.from': '', 'Status Transition.to': ' ' });
  const earlier = { 'Issue Key': 'A-1', Summary: 'Ignored metadata',
    'Status Transition.date': 'earlier', 'Status Transition.from': 'To Do', 'Status Transition.to': 'Work',
    'Status Transition.authorDisplayName': ' Sam ' };
  const tied = Object.freeze({ Key: ' A-1', 'Status Transition.date': 'earlier',
    'Status Transition.from': '', 'Status Transition.to': ' Review ' });
  const raw = Object.freeze([
    first, empty, earlier, Object.freeze({ Key: '  ', 'Status Transition.date': 'later', 'Status Transition.to': 'Done' }),
    tied,
    Object.freeze({ Key: 'A-1', 'Status Transition.date': 'unparseable', 'Status Transition.from': 'Work', 'Status Transition.to': 'Done' }),
    Object.freeze({ Key: 'A-1', 'Status Transition.date': 'later', 'Status Transition.from': ' ', 'Status Transition.to': '' }),
    Object.freeze({ Key: 'A-1', 'Status Transition.date': '', 'Status Transition.from': 'Work' }),
    Object.freeze({ Key: 'A-1', 'Status Transition.date': ' ', 'Status Transition.from': ' ', 'Status Transition.to': ' ' }),
  ]);
  const parseJiraDate = value => value === 'earlier' ? new Date(10) : value === 'later' ? new Date(20) : null;
  const calls = [];
  const rows = mapping.mapTransitionRows(raw, {
    mapIssueLevelFields: (src, idx) => {
      calls.push([src, idx]);
      return mapping.mapNormalizedIssueFields(src, idx, dependencies({ parseJiraDate }));
    },
    parseJiraDate,
  });
  assert.deepEqual(Array.from(rows, row => [row.key, row._idx, row.summary]), [
    ['A-1', 0, 'First metadata'], ['B-2', 1, 'No history'],
  ]);
  assert.deepEqual(calls, [[first, 0], [empty, 1]]);
  assert.equal(rows[0]._raw, first);
  assert.equal(rows[1]._raw, empty);
  assert.deepEqual(Array.from(rows[0].transitions, transition => ({ ...transition })), [
    { at: 10, from: 'To Do', to: 'Work', author: 'Sam' },
    { at: 10, from: '', to: 'Review', author: '' },
    { at: 20, from: 'Work', to: 'Done', author: 'Alex' },
  ]);
  assert.equal(rows[0].invalidTransitionRows, 3);
  assert.equal(rows[1].invalidTransitionRows, 0);
  assert.deepEqual([...rows[1].transitions], []);
  for (const row of rows) assert.deepEqual(Object.entries(row.timeInStatus), []);
  assert.equal(first.Key, ' A-1 ');
  assert.equal(first['Status Transition.date'], 'later');
  assert.equal(earlier.Summary, 'Ignored metadata');
  assert.deepEqual([...mapping.mapTransitionRows(Object.freeze([]), {
    mapIssueLevelFields: () => assert.fail('No empty-input callback'), parseJiraDate,
  })], []);
});


test('Connected import paths preserve production dependency behavior', () => {
  const connected = vm.runInNewContext(`${sources}\n;({
    githubIssueLabelConfig, githubLabelTypeOfWithConfig, githubTypeFromLabelsWithConfig,
    issueMappingDependencies, mapImportedIssueRows, parseJiraDateWithOrder,
    computeFlowFromTransitions, getCompletionDate, getCompletionDateOrUpdated, computeLeadTime,
    effectiveStatusCategoryWithConfig,
  })`);
  const defaults = new Map([['bug', 'Bug'], ['enhancement', 'Feature'], ['task', 'Task']]);
  const legacy = new Map([['feature', 'Feature'], ['enhancement', 'Feature']]);
  const github = connected.githubIssueLabelConfig(null, null, defaults, legacy);
  const context = { inputFormat: 'snapshot', slashDateOrder: 'mdy', github };
  const metadata = Object.freeze({ nodeId: 'node-1' });
  const first = Object.freeze({ Key: ' A-1 ', Summary: 'First', Created: '2025-01-01',
    Resolved: '2025-01-09', Updated: '2025-01-12', 'Status Category Changed': '2025-01-08',
    Status: 'Done', 'Status Category': 'Done', Labels: ' bug ', Labels_1: 'type:docs',
    Labels_2: 'blocked', Labels_3: ' ', Labels_name: 'ignored', Component: ' UI ', Component_1: 'API',
    Sprint: 'Sprint 1', 'Sprint Name': 'ignored', github: metadata,
    'Custom field ([CHART] Time in Status)': 'negative_*:*_1_*:*_-7_*|*_huge_*:*_1_*:*_' + '9'.repeat(400),
    'Status Transition.date': '2025-01-05', 'Status Transition.from': 'Work', 'Status Transition.to': 'Done',
  });
  const empty = Object.freeze({ Key: ' B-2 ', Created: '31/Feb/25', Resolved: '2025-01-09',
    Labels: '', github: 'CSV cell', Flagged: 'impediment',
    'Status Transition.date': ' ', 'Status Transition.from': ' ', 'Status Transition.to': '' });
  const earlier = Object.freeze({ Key: 'A-1', Summary: 'Ignored',
    'Status Transition.date': '2025-01-03', 'Status Transition.from': 'To Do', 'Status Transition.to': 'Work' });
  const tied = Object.freeze({ Key: 'A-1', 'Status Transition.date': '2025-01-03',
    'Status Transition.from': '', 'Status Transition.to': 'Review' });
  const malformed = Object.freeze({ Key: 'A-1', 'Status Transition.date': 'not a date',
    'Status Transition.from': 'Work', 'Status Transition.to': 'Done' });
  const raw = Object.freeze([first, empty, earlier, tied, malformed]);
  const snapshot = connected.mapImportedIssueRows(raw, context);
  const transitions = connected.mapImportedIssueRows(raw, { ...context, inputFormat: 'transitions' });
  assert.deepEqual(Array.from(snapshot, r => r.key), [' A-1 ', ' B-2 ', 'A-1', 'A-1', 'A-1']);
  assert.deepEqual(Array.from(transitions, r => [r.key, r._idx]), [['A-1', 0], ['B-2', 1]]);
  for (const rows of [snapshot, transitions]) {
    assert.equal(rows[0]._raw, first);
    assert.equal(rows[0].github, metadata);
    assert.equal(rows[0].summary, 'First');
    assert.equal(rows[0].type, 'Docs');
    assert.equal(rows[0].flagged, true);
    assert.deepEqual([...rows[0].labels], ['bug', 'type:docs', 'blocked']);
    assert.deepEqual([...rows[0].components], ['UI', 'API']);
    assert.deepEqual([...rows[0].sprints], ['Sprint 1']);
    assert.equal(rows[0].created.getTime(), new Date(2025, 0, 1).getTime());
    assert.equal(rows[0].leadTime, 8);
    assert.equal(rows[0].leadTimeEndIsFallback, false);
    assert.equal(rows[1]._raw, empty);
    assert.equal(rows[1].created, null);
    assert.equal(rows[1].leadTime, null);
    assert.equal(rows[1].leadTimeEndIsFallback, false);
    assert.equal(Object.hasOwn(rows[1], 'github'), false);
    assert.equal(rows[1].flagged, true);
  }
  assert.deepEqual(Object.entries(snapshot[0].timeInStatus), [['negative', -7], ['huge', Infinity]]);
  assert.equal(transitions[0].invalidTransitionRows, 1);
  assert.equal(transitions[1].invalidTransitionRows, 0);
  assert.deepEqual([...transitions[1].transitions], []);
  assert.deepEqual(Array.from(transitions[0].transitions, t => [t.at, t.from, t.to]), [
    [new Date(2025, 0, 3).getTime(), 'To Do', 'Work'],
    [new Date(2025, 0, 3).getTime(), '', 'Review'], [new Date(2025, 0, 5).getTime(), 'Work', 'Done'],
  ]);
  const row = transitions[0];
  row.flow = connected.computeFlowFromTransitions(row.transitions, {
    created: row.created, end: new Date(2025, 0, 5), now: new Date(2025, 0, 12),
    currentStatus: row.status, catOf: status => status === 'To Do' ? 'todo' : status === 'Done' ? 'done' : 'active',
  });
  assert.equal(row.flow.completedMs, new Date(2025, 0, 5).getTime());
  assert.equal(connected.getCompletionDate(row).getTime(), new Date(2025, 0, 5).getTime());
  connected.computeLeadTime(row);
  assert.equal(row.leadTime, 4);
  assert.equal(row.leadTimeEndIsFallback, false);
  row.flow.completedMs = null;
  assert.equal(connected.getCompletionDate(row).getTime(), new Date(2025, 0, 9).getTime());
  row.resolved = null;
  assert.equal(connected.getCompletionDate(row).getTime(), new Date(2025, 0, 8).getTime());
  const fallback = connected.mapImportedIssueRows([{
    Created: '2025-01-01', 'Status Category Changed': '2025-01-04', Updated: '2025-01-07',
  }], context)[0];
  assert.equal(fallback.leadTime, 3);
  assert.equal(fallback.leadTimeEndIsFallback, true);
  fallback.resolved = new Date(2025, 0, 2);
  assert.equal(connected.getCompletionDate(fallback).getTime(), new Date(2025, 0, 2).getTime());
  fallback.resolved = null;
  assert.equal(connected.getCompletionDateOrUpdated(fallback).getTime(), new Date(2025, 0, 4).getTime());
  fallback.statusCategoryChanged = null;
  assert.equal(connected.getCompletionDate(fallback), null);
  assert.equal(connected.getCompletionDateOrUpdated(fallback).getTime(), new Date(2025, 0, 7).getTime());
  fallback.updated = null;
  assert.equal(connected.getCompletionDateOrUpdated(fallback), null);
  assert.equal(connected.parseJiraDateWithOrder('1/6/2025', 'mdy').getMonth(), 0);
  assert.equal(connected.parseJiraDateWithOrder('1/6/2025', 'dmy').getMonth(), 5);
  for (const value of [null, false, 0, ' ', '2025-02-31', '28/Oct/202', 'not a date']) {
    assert.equal(connected.parseJiraDateWithOrder(value, 'mdy'), null);
  }
  assert.equal(connected.parseJiraDateWithOrder('2025-01-02T03:00:00Z', 'dmy').toISOString(), '2025-01-02T03:00:00.000Z');
  const mapped = connected.githubIssueLabelConfig(null, new Map([['bug', ''], ['type:docs', '(NoNe)']]), defaults, legacy);
  assert.equal(connected.githubTypeFromLabelsWithConfig(['bug', 'type:docs'], mapped), '');
  assert.equal(connected.githubTypeFromLabelsWithConfig(['type:docs', 'kind/cleanup'], github), '');
  assert.equal(connected.githubLabelTypeOfWithConfig('__proto__', github), '');
  const old = connected.githubIssueLabelConfig({ legacyLabelDefaults: 'yes', explicitLabelPrecedence: false }, null, defaults, legacy);
  assert.equal(old.defaults, legacy);
  assert.equal(connected.githubTypeFromLabelsWithConfig(['enhancement', 'kind/cleanup'], old), '');
  assert.equal(connected.mapImportedIssueRows([{ github: metadata, Type: 'Native', Labels: 'bug' }], context)[0].type, 'Native');
  const category = connected.effectiveStatusCategoryWithConfig;
  const config = { inputFormat: 'snapshot', statusCategoriesById: { Done: 'wait' },
    statusCategoriesKeyedByName: true, inferredCategoryBaseline: { Done: 'done' } };
  assert.equal(category(snapshot[0], config), 'wait');
  assert.equal(category({ status: 'Done', statusCategory: 'Done' }, { ...config, inferredCategoryBaseline: { Done: 'wait' } }), 'done');
  assert.equal(category({ status: 'Done', statusCategory: '' }, { ...config, inputFormat: 'transitions' }), 'wait');
  for (const status of ['constructor', '__proto__', 'toString']) {
    assert.equal(category({ status, statusCategory: '', github: metadata }, { ...config, statusCategoriesById: {} }), null);
    assert.equal(category({ status, statusCategory: 'Done' }, { ...config, statusCategoriesById: {} }), 'done');
  }
});

test('computeLeadTime: completion before Created gives no Lead Time, never a negative one', () => {
  const lead = vm.runInNewContext(`${sources}\n;({
    githubIssueLabelConfig, mapImportedIssueRows, computeLeadTime,
  })`);
  const github = lead.githubIssueLabelConfig(null, null, new Map(), new Map());
  const context = { inputFormat: 'snapshot', slashDateOrder: 'mdy', github };
  const build = raw => lead.mapImportedIssueRows([raw], context)[0];

  // (a) Resolved five days before Created.
  const resolvedBefore = build({ Created: '2025-01-10', Resolved: '2025-01-05' });
  lead.computeLeadTime(resolvedBefore);
  assert.equal(resolvedBefore.leadTime, null);
  assert.equal(resolvedBefore.leadTimeEndIsFallback, false);

  // (b) No Resolved: the Status Category Changed date is the only completion source, and it is earlier.
  const changedBefore = build({ Created: '2025-01-10', 'Status Category Changed': '2025-01-05' });
  lead.computeLeadTime(changedBefore);
  assert.equal(changedBefore.leadTime, null);
  assert.equal(changedBefore.leadTimeEndIsFallback, false);

  // (c) The status history completes the item before Created.
  const flowBefore = build({ Created: '2025-01-10' });
  flowBefore.flow = { completedMs: new Date(2025, 0, 5).getTime() };
  lead.computeLeadTime(flowBefore);
  assert.equal(flowBefore.leadTime, null);
  assert.equal(flowBefore.leadTimeEndIsFallback, false);

  // (d) The same instant is a Lead Time of zero, not unavailable.
  const sameInstant = build({ Created: '2025-01-10', Resolved: '2025-01-10' });
  lead.computeLeadTime(sameInstant);
  assert.equal(sameInstant.leadTime, 0);
});

// collectMultiValue anchors to the base header and
// PapaParse's numeric duplicate suffix only.
const collected = (row, baseName) => structuredClone(mapping.collectMultiValue(row, baseName));

test('a distinct space-prefixed column does NOT bleed into the dimension', () => {
  // `Sprint Name` is a SEPARATE column; only `Sprint` + its numeric dupes belong.
  const r = collected({ Sprint: 'S1', 'Sprint Name': 'Board A', Sprint_1: 'S2' }, 'Sprint');
  assert.deepStrictEqual(r, ['S1', 'S2']);     // revert the fix ⇒ 'Board A' bleeds in ⇒ red
  assert.ok(!r.includes('Board A'));
});

test('PapaParse numeric duplicate suffixes are still recovered', () => {
  // Guards against over-correction: the legit `_N` recovery must survive.
  assert.deepStrictEqual(collected({ Labels: 'a', Labels_1: 'b', Labels_2: 'c' }, 'Labels'), ['a', 'b', 'c']);
});

test('a non-numeric underscore suffix is NOT folded in', () => {
  assert.deepStrictEqual(collected({ Component: 'x', Component_foo: 'y' }, 'Component'), ['x']);
});

test('a column that merely shares the prefix (no separator) is not matched', () => {
  // `Sprints` shares the first six letters but is a distinct header — the anchor
  // requires either an exact match or a `_<digits>` suffix, so it's excluded.
  assert.deepStrictEqual(collected({ Sprint: 'S1', Sprints: 'other', SprintField: 'nope' }, 'Sprint'), ['S1']);
});

test('empty / whitespace cells are skipped (unchanged behaviour)', () => {
  assert.deepStrictEqual(collected({ Labels: 'a', Labels_1: '', Labels_2: '  ', Labels_3: 'd' }, 'Labels'), ['a', 'd']);
});
