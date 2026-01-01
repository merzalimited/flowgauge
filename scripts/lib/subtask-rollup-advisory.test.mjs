import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// Pieces in the build's concatenation order: 04b supplies the sub-task names the detector reads.
const source = ['04b-work-item-types', '16l-subtask-rollup-advisory']
  .map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { detectSubtaskRollup } = vm.runInNewContext(`${source}\n;({ detectSubtaskRollup })`);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const run = (fn, ...args) => structuredClone(fn(...args));

// SUB-TASK / PARENT ROLLUP ADVISORY, the PURE detector over raw rows.
// (browser wiring: tests/subtask-rollup-advisory.spec.ts)
describe('subtask-rollup — pure detector (detectSubtaskRollup)', () => {
  test('a renamed sub-task type (child of a Story) fires via parent-of-type → D2', () => {
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'STORY-1', 'Issue id': '1', 'Issue Type': 'Story' },
      { 'Issue key': 'QA-1', 'Issue id': '2', 'Issue Type': 'QA Step', 'Parent': '1', 'Parent key': 'STORY-1' },
    ], { excludeOn: true, isSnapshot: true });
    assert.notEqual(r, null);
    assert.equal(r.d2Renamed, 1);
    assert.ok(r.d2Types.includes('QA Step'));
    assert.equal(r.namedSubtasks, 0);
  });

  test('Parent-PRESENCE alone is NOT a sub-task: a Story under an Epic → null (no false positive)', () => {
    // The load-bearing correctness check — since Jira's unified-Parent rollout EVERY
    // non-top issue carries a Parent, so a Parent-presence detector would mislabel
    // Stories/Epics/Bugs. Only a parent that is a Story/Task/Bug means sub-task.
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'EPIC-1', 'Issue id': '1', 'Issue Type': 'Epic' },
      { 'Issue key': 'STORY-1', 'Issue id': '2', 'Issue Type': 'Story', 'Parent': '1', 'Parent key': 'EPIC-1' },
    ], { excludeOn: true, isSnapshot: true });
    assert.equal(r, null);
  });

  test('named sub-tasks with the default exclusion ON → null (correct default, stays silent)', () => {
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'STORY-1', 'Issue id': '1', 'Issue Type': 'Story' },
      { 'Issue key': 'SUB-1', 'Issue id': '2', 'Issue Type': 'Sub-task', 'Parent': '1', 'Parent key': 'STORY-1' },
    ], { excludeOn: true, isSnapshot: true });
    assert.equal(r, null);
  });

  test('the SAME named sub-tasks with the exclusion OFF → fires (inflation)', () => {
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'STORY-1', 'Issue id': '1', 'Issue Type': 'Story' },
      { 'Issue key': 'SUB-1', 'Issue id': '2', 'Issue Type': 'Sub-task', 'Parent': '1', 'Parent key': 'STORY-1' },
    ], { excludeOn: false, isSnapshot: true });
    assert.notEqual(r, null);
    assert.equal(r.namedSubtasks, 1);
    assert.equal(r.excludeOn, false);
  });

  test('a plain TASK with the exclusion OFF → null (a Task is a counted work item, not a sub-task)', () => {
    // Mutation: giving the Jira Task the level `child-split` puts it in the named set
    // → namedSubtasks 1 → a gap → not null → red.
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'STORY-1', 'Issue id': '1', 'Issue Type': 'Story' },
      { 'Issue key': 'TASK-1', 'Issue id': '2', 'Issue Type': 'Task' },
    ], { excludeOn: false, isSnapshot: true });
    assert.equal(r, null);
  });

  test('a plain TASK with the default exclusion ON → null (correct default, stays silent)', () => {
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'STORY-1', 'Issue id': '1', 'Issue Type': 'Story' },
      { 'Issue key': 'TASK-1', 'Issue id': '2', 'Issue Type': 'Task' },
    ], { excludeOn: true, isSnapshot: true });
    assert.equal(r, null);
  });

  test('parent resolves by Parent key when Issue id is absent', () => {
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'STORY-1', 'Issue Type': 'Story' },
      { 'Issue key': 'QA-1', 'Issue Type': 'QA Step', 'Parent key': 'STORY-1' },
    ], { excludeOn: true, isSnapshot: true });
    assert.notEqual(r, null);
    assert.equal(r.d2Renamed, 1);
  });

  test('a parent outside the export is handled gracefully → null (not flagged)', () => {
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'QA-1', 'Issue id': '2', 'Issue Type': 'QA Step', 'Parent': '999', 'Parent key': 'GONE-1' },
    ], { excludeOn: true, isSnapshot: true });
    assert.equal(r, null);
  });

  test('NOT the snapshot format → null even with a renamed sub-task and parent keys', () => {
    const r = run(detectSubtaskRollup, [
      { 'Issue key': 'STORY-1', 'Issue id': '1', 'Issue Type': 'Story' },
      { 'Issue key': 'QA-1', 'Issue id': '2', 'Issue Type': 'QA Step', 'Parent': '1', 'Parent key': 'STORY-1' },
    ], { excludeOn: true, isSnapshot: false });
    assert.equal(r, null);
  });

  test('empty / null input → null', () => {
    assert.equal(run(detectSubtaskRollup, [], { excludeOn: true, isSnapshot: true }), null);
    assert.equal(run(detectSubtaskRollup, null, { excludeOn: true, isSnapshot: true }), null);
  });
});
