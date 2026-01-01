import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// 05 supplies isBug, which reads the type table.
const source = ['04b-work-item-types', '05-filtering'].map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { workItemTypeLevel, WORK_ITEM_TYPES, isBug } = vm.runInNewContext(`${source}\n;({ workItemTypeLevel, WORK_ITEM_TYPES, isBug })`);

test('a type name is placed at the level its own source gives it and an unlisted name at none', () => {
  // The same name sits at a different level in another source, so a lookup keyed by name alone fails here.
  assert.equal(workItemTypeLevel('github', 'Feature'), 'work-item');
  assert.equal(workItemTypeLevel('azure-devops-agile', 'Feature'), 'parent');
  assert.equal(workItemTypeLevel('jira', 'Task'), 'work-item');
  assert.equal(workItemTypeLevel('azure-devops-agile', 'Task'), 'child-split');
  assert.equal(workItemTypeLevel('jira', '  sub-task  '), 'child-split');
  assert.equal(workItemTypeLevel('azure-devops-basic', 'Issue'), 'work-item');
  assert.equal(workItemTypeLevel('azure-devops-agile', 'Issue'), 'unknown');
  assert.equal(workItemTypeLevel('gitlab', 'Task'), 'unknown');
  assert.equal(workItemTypeLevel('jira', 'constructor'), null);
  assert.equal(workItemTypeLevel('github', 'Sub-task'), null);

  assert.deepEqual(Object.keys(WORK_ITEM_TYPES), [
    'jira', 'github', 'azure-devops-basic', 'azure-devops-agile', 'azure-devops-scrum', 'azure-devops-cmmi',
    'linear', 'gitlab', 'shortcut',
  ]);
  for (const [sourceKey, rows] of Object.entries(WORK_ITEM_TYPES)) {
    const names = rows.map(row => row.name.toLowerCase());
    assert.equal(new Set(names).size, names.length, `${sourceKey} lists a name twice`);
  }
});

// The bug figures count a type by its name alone, whichever tool the row came from: GitHub lists
// no Incident type, yet a GitHub row typed Incident still counts as a bug.
test('the bug rule counts Bug, Defect and Incident on a Jira row and a GitHub row alike and no other type', () => {
  const bugOn = type => ({ typeOnly: isBug({ type }), withGithub: isBug({ type, github: {} }) });
  const each = names => Object.fromEntries(names.map(name => [name, bugOn(name)]));
  const observed = {
    jiraLevels: ['Bug', 'Defect', 'Incident'].map(name => workItemTypeLevel('jira', name)),
    githubIncident: workItemTypeLevel('github', 'Incident'),
    bugs: each(['Bug', 'bug', 'BUG', 'Defect', 'defect', 'DEFECT', 'Incident', 'incident', 'INCIDENT']),
    others: each(['Task', 'Story', 'Epic', 'Feature', 'Sub-task', 'Problem', '']),
  };

  const counted = { typeOnly: true, withGithub: true };
  const notCounted = { typeOnly: false, withGithub: false };
  assert.deepEqual(observed, {
    jiraLevels: ['defect', 'defect', 'defect'],
    githubIncident: null,
    bugs: {
      Bug: counted, bug: counted, BUG: counted,
      Defect: counted, defect: counted, DEFECT: counted,
      Incident: counted, incident: counted, INCIDENT: counted,
    },
    others: {
      Task: notCounted, Story: notCounted, Epic: notCounted, Feature: notCounted,
      'Sub-task': notCounted, Problem: notCounted, '': notCounted,
    },
  });
});
