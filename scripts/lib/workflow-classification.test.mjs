import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

let workflow;
function loadWorkflow() {
  if (!workflow) {
    const sources = ['02f-date-calculations.js', '02g-workflow-classification.js', '03b-settings-restoration.js']
      .map(name => readFileSync(resolve('src/script', name), 'utf8')).join('\n');
    workflow = vm.runInNewContext(`${sources}\n;({ mapJiraStatusCategory, isCancelledStatusName,
      inferCategoryForStatus, categorizeStatusForFallback, inferStatusOrderFromTransitions,
      promoteCommittedTodos, deriveDefaultWorkflowDefinition, deriveStatusCategoriesFromStages, buildStageIndexOf,
      validateWorkflowDefinition })`);
  }
  return workflow;
}

test('Workflow classification preserves precedence and uncertainty', () => {
  const { mapJiraStatusCategory, isCancelledStatusName, inferCategoryForStatus, categorizeStatusForFallback } = loadWorkflow();
  // Literal inference-rung oracles include reserved IDs and absence.
  const cases = [
    ['Done', 'Cancelled', '1', 'abandoned', 'low', 'name', true],
    ['In Progress', 'Annulée', '5', 'abandoned', 'low', 'name', true],
    ['', 'Abgebrochen', null, 'abandoned', 'low', 'name', true],
    [' To Do ', 'Done', '5', 'todo', 'high', 'column', false],
    ['new', 'Whatever', null, 'todo', 'high', 'column', false],
    ['In Progress', 'Blocked', '6', 'active', 'high', 'column', false],
    ['indeterminate', 'Whatever', null, 'active', 'high', 'column', false],
    ['Done', 'Backlog', '1', 'done', 'high', 'column', false],
    ['complete', 'Whatever', null, 'done', 'high', 'column', false],
    ['', 'Done', '1', 'todo', 'medium', 'id', false],
    [null, '', 3, 'active', 'medium', 'id', false],
    ['unknown', '', '4', 'todo', 'medium', 'id', false],
    ['', '', '5', 'done', 'medium', 'id', false],
    [undefined, undefined, '6', 'done', 'medium', 'id', false],
    ['', 'Shipped', null, 'done', 'low', 'name', false],
    ['', 'Completed', null, 'done', 'medium', 'name', true],
    ['unknown', 'Ready for QA', null, 'wait', 'low', 'name', false],
    ['', 'In Review', null, 'active', 'medium', 'name', true],
    ['', 'Coding', null, 'active', 'low', 'name', false],
    ['', 'Backlog', null, 'todo', 'low', 'name', false],
    ['', 'Code Complete', null, 'active', 'none', 'degrade', true],
    ['', '', '10042', 'active', 'none', 'degrade', true],
    [null, null, undefined, 'active', 'none', 'degrade', true],
    ['', '', 'constructor', undefined, 'medium', 'id', false],
    ['', '', 'toString', undefined, 'medium', 'id', false],
    ['', '', '__proto__', undefined, 'medium', 'id', false],
  ];
  for (const [column, name, id, category, confidence, source, flag] of cases) {
    assert.deepEqual({ ...inferCategoryForStatus(column, name, id) }, { category, confidence, source, flag }, `${column}/${name}/${id}`);
  }
  const wrappers = [
    ['Done', 'Cancelled', 'abandoned'], ['', 'Annulée', 'abandoned'],
    ['To Do', 'Done', 'todo'], ['In Progress', 'Blocked', 'active'], ['Done', 'Backlog', 'done'],
    ['', 'Shipped', 'done'], ['', 'Completed', 'done'], ['', 'Waiting', 'wait'],
    ['', 'QA', 'active'], ['', 'Doing', 'active'], ['', 'To Do', 'todo'], [null, undefined, 'active'],
  ];
  for (const [column, name, category] of wrappers) assert.equal(categorizeStatusForFallback(column, name), category);
  for (const column of ['', 'unknown', null, undefined]) assert.equal(mapJiraStatusCategory(column), null);
  for (const name of ['canceled', 'cancelled', 'abandoned', 'annulee', 'cancelado', 'anulada', 'abgebrochen', 'storniert']) {
    assert.equal(isCancelledStatusName(name), true, name);
  }
  for (const name of ['discarded', 'rejected', "won't do", 'in progress']) assert.equal(isCancelledStatusName(name), false, name);
});

test('Workflow ranking preserves first visits without mutation', () => {
  const { inferStatusOrderFromTransitions } = loadWorkflow();
  // Unsorted rework timelines have first-visit paths A-B-C-D and A-C-B.
  const rows = Object.freeze([
    Object.freeze({ transitions: Object.freeze([
      Object.freeze({ at: 40, from: 'B', to: 'D' }),
      Object.freeze({ at: new Date(10), from: 'A', to: 'B' }),
      Object.freeze({ at: 30, from: 'C', to: 'B' }),
      Object.freeze({ at: 20, from: 'B', to: 'C' }),
    ]) }),
    Object.freeze({ transitions: Object.freeze([
      Object.freeze({ at: 20, from: 'C', to: 'B' }),
      Object.freeze({ at: 10, from: 'A', to: 'C' }),
    ]) }),
    Object.freeze({ transitions: Object.freeze([Object.freeze({ at: 0, from: null, to: '' })]) }),
  ]);
  assert.deepEqual(Object.entries(inferStatusOrderFromTransitions(rows)), [['A', 0], ['B', 1.5], ['C', 1.5], ['D', 3]]);
  assert.equal(rows[0].transitions[0].at, 40);
  for (const absent of [null, undefined, Object.freeze([]), Object.freeze([Object.freeze({}), Object.freeze({ transitions: null })])]) {
    assert.deepEqual(Object.entries(inferStatusOrderFromTransitions(absent)), []);
  }
  const hostile = Object.freeze([Object.freeze({ transitions: Object.freeze([
    Object.freeze({ at: 0, from: '__proto__', to: 'constructor' }),
    Object.freeze({ at: 1, from: 'constructor', to: 'toString' }),
  ]) })]);
  const ranks = inferStatusOrderFromTransitions(hostile);
  // The existing ordinary-object result cannot store __proto__ as a numeric own property.
  assert.equal(Object.hasOwn(ranks, '__proto__'), false);
  assert.deepEqual(Object.entries(ranks), [['constructor', 1], ['toString', 2]]);
});

test('Workflow promotion preserves commitment and own keys', () => {
  const { promoteCommittedTodos } = loadWorkflow();
  const categories = Object.freeze({ Before: 'todo', Work: 'active', Tie: 'todo', After: 'todo', Missing: 'todo', End: 'done' });
  const order = Object.freeze({ Before: 0, Work: 1, Tie: 1, After: 2, End: 3 });
  const result = promoteCommittedTodos(categories, order);
  assert.deepEqual({ ...result.categories }, { Before: 'todo', Work: 'active', Tie: 'todo', After: 'wait', Missing: 'todo', End: 'done' });
  assert.deepEqual([...result.promoted], ['After']);
  assert.notEqual(result.categories, categories);
  assert.equal(categories.After, 'todo');
  const waiting = Object.freeze({ Queue: 'wait', Later: 'todo' });
  assert.deepEqual({ ...promoteCommittedTodos(waiting, Object.freeze({ Queue: 2, Later: 3 })).categories }, { Queue: 'wait', Later: 'wait' });
  for (const absentOrder of [null, undefined, Object.freeze({})]) {
    const noOrder = promoteCommittedTodos(categories, absentOrder);
    assert.equal(noOrder.categories, categories);
    assert.deepEqual([...noOrder.promoted], []);
  }
  const uncommitted = Object.freeze({ Backlog: 'todo', End: 'done' });
  assert.equal(promoteCommittedTodos(uncommitted, Object.freeze({ Backlog: 0, End: 1 })).categories, uncommitted);
  const inherited = Object.freeze({ toString: 'active', Work: 'active', Later: 'todo', constructor: 'todo' });
  const inheritedResult = promoteCommittedTodos(inherited, Object.freeze({ Work: 1, Later: 2 }));
  assert.deepEqual([...inheritedResult.promoted], ['Later']);
  assert.equal(inheritedResult.categories.constructor, 'todo');
  const ownNames = Object.freeze({ Work: 'active', toString: 'todo', constructor: 'todo' });
  const ownResult = promoteCommittedTodos(ownNames, Object.freeze({ Work: 1, toString: 2, constructor: 3 }));
  assert.deepEqual([...ownResult.promoted], ['toString', 'constructor']);
  assert.deepEqual({ ...ownResult.categories }, { Work: 'active', toString: 'wait', constructor: 'wait' });
});

test('Workflow definition preserves category rank and detection order', () => {
  const { deriveDefaultWorkflowDefinition } = loadWorkflow();
  const categories = Object.freeze({ ActiveLater: 'active', End: 'done', ActiveTieA: 'active', Backlog: 'todo',
    ActiveTieB: 'active', ActiveEarly: 'active', Queue: 'wait', Waste: 'abandoned', Mystery: 'custom', Missing: undefined, Override: 'active' });
  const detected = Object.freeze([
    Object.freeze({ id: 'End', name: 'Delivered' }), Object.freeze({ id: 'ActiveLater' }),
    Object.freeze({ id: 'ActiveTieB', name: 'Tie B' }), Object.freeze({ id: 'ActiveTieA', name: 'Tie A' }),
    Object.freeze({ id: 'ActiveEarly', name: 'First name' }), Object.freeze({ id: 'ActiveEarly', name: 'Ignored duplicate' }),
    Object.freeze({ id: 'Mystery', name: null }), Object.freeze({ id: 'Missing', name: '' }),
  ]);
  const rank = Object.freeze({ Backlog: 99, End: -1, ActiveEarly: 0, ActiveTieA: 1, ActiveTieB: 1, ActiveLater: 2 });
  const definition = deriveDefaultWorkflowDefinition(categories, detected, rank);
  const stages = Array.from(definition.stages, s => [s.id, s.name, s.category, [...s.statuses]]);
  assert.deepEqual(stages, [
    ['stage_Backlog', 'Backlog', 'todo', ['Backlog']],
    ['stage_ActiveEarly', 'First name', 'active', ['ActiveEarly']],
    ['stage_ActiveTieB', 'Tie B', 'active', ['ActiveTieB']],
    ['stage_ActiveTieA', 'Tie A', 'active', ['ActiveTieA']],
    ['stage_ActiveLater', 'ActiveLater', 'active', ['ActiveLater']],
    ['stage_Override', 'Override', 'active', ['Override']],
    ['stage_Queue', 'Queue', 'wait', ['Queue']],
    ['stage_End', 'Delivered', 'done', ['End']],
    ['stage_Waste', 'Waste', 'abandoned', ['Waste']],
    ['stage_Mystery', 'Mystery', 'custom', ['Mystery']],
    ['stage_Missing', 'Missing', undefined, ['Missing']],
  ]);
  assert.equal(definition.commitmentStageIndex, 1);
  assert.equal(definition.doneStageIndex, 7);
  assert.equal(categories.ActiveLater, 'active');
  const todoOnly = deriveDefaultWorkflowDefinition(Object.freeze({ '42': 'todo' }), Object.freeze([Object.freeze({ id: 42, name: undefined })]));
  assert.deepEqual(Array.from(todoOnly.stages, s => [s.name, ...s.statuses]), [['42', '42']]);
  assert.equal(todoOnly.commitmentStageIndex, 1);
  assert.equal(todoOnly.doneStageIndex, 1);
  for (const absent of [null, undefined]) {
    const empty = deriveDefaultWorkflowDefinition(Object.freeze({}), absent, absent);
    assert.equal(empty.stages.length, 0);
    assert.equal(empty.commitmentStageIndex, 0);
    assert.equal(empty.doneStageIndex, 0);
  }
  // Same conflicting detection/rank arrangement as prototype-named-status-seed.spec.ts.
  const prototypeDefinition = deriveDefaultWorkflowDefinition(
    Object.freeze({ 'Code Review': 'active', toString: 'active', 'In Development': 'active', Done: 'done' }),
    Object.freeze(['Code Review', 'toString', 'In Development', 'Done'].map(id => Object.freeze({ id, name: id }))),
    Object.freeze({ 'In Development': 0, 'Code Review': 1, Done: 2 }),
  );
  assert.deepEqual(Array.from(prototypeDefinition.stages, s => s.name), ['In Development', 'Code Review', 'toString', 'Done']);
});

test('Workflow projections preserve keys and last assignment', () => {
  const { deriveStatusCategoriesFromStages, buildStageIndexOf } = loadWorkflow();
  const definition = Object.freeze({ stages: Object.freeze([
    Object.freeze({ category: 'wait', statuses: Object.freeze(['B', 'A', '__proto__', 'constructor', 'toString', 42]) }),
    Object.freeze({ category: 'custom', statuses: Object.freeze(['A', 'C']) }),
    Object.freeze({ category: undefined, statuses: Object.freeze(['Missing']) }),
    Object.freeze({ category: 'done', statuses: Object.freeze(['B', '42']) }),
  ]) });
  const categories = deriveStatusCategoriesFromStages(definition);
  assert.equal(Object.getPrototypeOf(categories), null);
  assert.deepEqual(Object.entries(categories), [
    ['42', 'done'], ['B', 'done'], ['A', 'custom'], ['__proto__', 'wait'], ['constructor', 'wait'], ['toString', 'wait'], ['C', 'custom'], ['Missing', undefined],
  ]);
  const directSymbol = Symbol('direct');
  const coercedSymbol = Symbol('coerced');
  const objectKey = Object.freeze({ [Symbol.toPrimitive]: () => coercedSymbol });
  const symbolCategories = deriveStatusCategoriesFromStages(Object.freeze({ stages: Object.freeze([
    Object.freeze({ category: 'wait', statuses: Object.freeze([directSymbol, objectKey]) }),
    Object.freeze({ category: 'done', statuses: Object.freeze([directSymbol, objectKey]) }),
  ]) }));
  assert.deepEqual(Object.getOwnPropertySymbols(symbolCategories), [directSymbol, coercedSymbol]);
  assert.deepEqual(Object.keys(symbolCategories), []);
  assert.equal(symbolCategories[directSymbol], 'done');
  assert.equal(symbolCategories[coercedSymbol], 'done');
  const indexOf = buildStageIndexOf(definition);
  for (const [key, expected] of [['B', 3], ['A', 1], ['__proto__', 0], ['constructor', 0], ['toString', 0], [42, 3], ['42', 3], ['C', 1], ['Missing', 2], ['unknown', null]]) {
    assert.equal(indexOf(key), expected, String(key));
  }
  assert.equal(definition.stages[0].statuses[0], 'B');
  for (const absent of [null, undefined, Object.freeze({}), Object.freeze({ stages: null }), Object.freeze({ stages: Object.freeze([]) })]) {
    assert.deepEqual(Object.entries(deriveStatusCategoriesFromStages(absent)), []);
    assert.equal(buildStageIndexOf(absent)('constructor'), null);
  }
});


test('rung 4 — wait is inferable from a NAME on a snapshot (the headline fix)', () => {
  const { inferCategoryForStatus } = loadWorkflow();
  for (const name of ['Blocked', 'On Hold', 'Waiting', 'Pending']) {
    const result = inferCategoryForStatus('', name, null);
    assert.equal(result.category, 'wait', `${name} → wait`);
    assert.equal(result.confidence, 'low');
    assert.equal(result.flag, false);
    assert.equal(result.source, 'name');
  }
});

test('rung 4 — ambiguous names resolve at MEDIUM with a flag (never silently bucketed)', () => {
  const { inferCategoryForStatus } = loadWorkflow();
  for (const [name, category] of [['QA', 'active'], ['Deployed', 'done']]) {
    const result = inferCategoryForStatus('', name, null);
    assert.equal(result.category, category, name);
    assert.equal(result.confidence, 'medium', name);
    assert.equal(result.flag, true, name);
  }
});

test('rung 4 — unambiguous ACTIVE names (In Progress/Doing/WIP) are active with NO flag', () => {
  const { inferCategoryForStatus } = loadWorkflow();
  for (const name of ['In Progress', 'In Development', 'Doing', 'WIP']) {
    const result = inferCategoryForStatus('', name, null);
    assert.equal(result.category, 'active', `${name} → active`);
    assert.equal(result.confidence, 'low', `${name} confidence`);
    assert.equal(result.flag, false, `${name} not flagged`);
    assert.equal(result.source, 'name');
  }
});

test('rung 4 — unambiguous todo/done names categorise at LOW with no flag', () => {
  const { inferCategoryForStatus } = loadWorkflow();
  for (const [name, category] of [['To Do', 'todo'], ['Done', 'done'], ['Closed', 'done']]) {
    const result = inferCategoryForStatus('', name, null);
    assert.equal(result.category, category, name);
    assert.equal(result.confidence, 'low', name);
    assert.equal(result.flag, false, name);
  }
});

test('categorizeStatusForFallback preserves cancellation-name scope and populated-column precedence', () => {
  const { categorizeStatusForFallback } = loadWorkflow();
  assert.equal(categorizeStatusForFallback('', 'Canceled'), 'abandoned');
  assert.equal(categorizeStatusForFallback('', 'Abandoned by PO'), 'abandoned');
  assert.equal(categorizeStatusForFallback('', 'Rejected'), 'active');
  assert.equal(categorizeStatusForFallback('Done', "Won't Do"), 'done');
  // Embedded or suffixed cancellation names must stay aligned with the fixed cancellation union.
  assert.equal(categorizeStatusForFallback('Done', 'Cancelled - duplicate'), 'done');
  assert.equal(categorizeStatusForFallback('', 'Pending Cancellation'), 'active');
});

test('validateWorkflowDefinition enforces an exact partition of the detected set', () => {
  const { validateWorkflowDefinition } = loadWorkflow();
  const def = {
    stages: [
      { id: 'stage_A', name: 'A', category: 'todo', statuses: ['A'] },
      { id: 'stage_B', name: 'B', category: 'active', statuses: ['B'] },
      { id: 'stage_C', name: 'C', category: 'active', statuses: ['C'] },
      { id: 'stage_D', name: 'D', category: 'done', statuses: ['D'] },
    ],
    commitmentStageIndex: 1,
    doneStageIndex: 3,
  };
  const dup = JSON.parse(JSON.stringify(def)); dup.stages[1].statuses.push('A'); // A in two stages
  const badCat = JSON.parse(JSON.stringify(def)); badCat.stages[0].category = 'nope';
  const v = {
    ok: validateWorkflowDefinition(def, ['A', 'B', 'C', 'D']),
    missing: validateWorkflowDefinition(def, ['A', 'B', 'C']),       // D unaccounted
    extra: validateWorkflowDefinition(def, ['A', 'B', 'C', 'D', 'E']), // E not present
    dup: validateWorkflowDefinition(dup, ['A', 'B', 'C', 'D']),
    badCat: validateWorkflowDefinition(badCat, ['A', 'B', 'C', 'D']),
  };
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.missing, false);
  assert.strictEqual(v.extra, false);
  assert.strictEqual(v.dup, false);
  assert.strictEqual(v.badCat, false);
});

// Browser cases kept as the one test per function: tests/localization.spec.ts and tests/predictability-metrics.spec.ts.
test('pure isCancelledStatusName: localized tokens true, English non-cancelled false', () => {
  const { isCancelledStatusName } = loadWorkflow();
  const out = {
    // localized cancelled (lowercased input, as the caller passes)
    annule: isCancelledStatusName('annulé'),
    annullato: isCancelledStatusName('annullato'),
    anulado: isCancelledStatusName('anulado'),
    // must NOT fire on ordinary statuses
    done: isCancelledStatusName('done'),
    inReview: isCancelledStatusName('in review'),
  };
  assert.deepEqual(out, {
    annule: true, annullato: true, anulado: true,
    done: false, inReview: false,
  });
});

test('blank Status Category falls through to name-pattern heuristic', () => {
  const { categorizeStatusForFallback: f } = loadWorkflow();
  const cases = {
    doneBlank: f('', 'Done'),
    closedBlank: f('', 'Closed'),
    inDevBlank: f('', 'In Dev'),                  // unknown name → 'active'
    randomBlank: f('', 'CodeReview'),               // unknown name → 'active'
  };
  assert.equal(cases.doneBlank, 'done');
  assert.equal(cases.closedBlank, 'done');
  assert.equal(cases.inDevBlank, 'active');
  assert.equal(cases.randomBlank, 'active');
});
