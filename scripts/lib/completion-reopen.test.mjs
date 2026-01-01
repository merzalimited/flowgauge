import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const flowSource = readFileSync(resolve('src/script/02c-transition-flow.js'), 'utf8');
const completionSource = readFileSync(resolve('src/script/02e-completion-reopen.js'), 'utf8');
const { firstDoneEntryMs, countReopensFromDone } = vm.runInNewContext(
  `${flowSource}\n${completionSource}\n;({ firstDoneEntryMs, countReopensFromDone })`,
);

test('firstDoneEntryMs: reopen → FIRST Done entry, born-done → created, never/zero → null', () => {
  const D = (m, d) => Date.UTC(2025, m - 1, d);
  const catOf = (s) => (({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' })[s] || 'active');
  const reopen = [
    { at: D(1, 2), from: 'To Do', to: 'In Progress' },
    { at: D(1, 10), from: 'In Progress', to: 'Done' },     // FIRST Done entry
    { at: D(1, 12), from: 'Done', to: 'In Progress' },     // reopened
    { at: D(1, 15), from: 'In Progress', to: 'Done' },     // done again (LAST)
  ];
  const bornDone = [{ at: D(1, 5), from: 'Done', to: 'Done' }]; // first status already Done
  const neverDone = [{ at: D(1, 2), from: 'To Do', to: 'In Progress' }];
  const r = {
    reopen: firstDoneEntryMs(reopen, D(1, 1), catOf),
    bornDone: firstDoneEntryMs(bornDone, D(1, 1), catOf),
    zero: firstDoneEntryMs([], D(1, 1), catOf),
    neverDone: firstDoneEntryMs(neverDone, D(1, 1), catOf),
    first: D(1, 10), last: D(1, 15), created: D(1, 1),
  };
  assert.equal(r.reopen, r.first);    // first Done entry (Jan10), NOT the last (Jan15)
  assert.notEqual(r.reopen, r.last);
  assert.equal(r.bornDone, r.created); // born in Done → created
  assert.equal(r.zero, null);          // no timeline → don't fabricate
  assert.equal(r.neverDone, null);     // never reached Done
});

test('counts Done->non-Done reopens, excluding same-instant flips, laterals, abandoned, born-in-Done seed', () => {
  const D = (d) => Date.UTC(2025, 0, d);
  const catOf = (s) => (({
    'To Do': 'todo', 'In Progress': 'active', 'Done': 'done', 'Released': 'done', 'Cancelled': 'abandoned',
  })[s] || 'active');
  const C = (trs) => countReopensFromDone(trs.map(([from, to, d]) => ({ at: D(d), from, to })), catOf);
  const r = {
    clean: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5]]),
    once: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'In Progress', 8], ['In Progress', 'Done', 11]]),
    twice: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'In Progress', 8], ['In Progress', 'Done', 11], ['Done', 'In Progress', 14], ['In Progress', 'Done', 17]]),
    // same-instant Done->To Do->Done flip (bulk edit / migration) at one timestamp.
    controlSameInstant: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'To Do', 20], ['To Do', 'Done', 20]]),
    bornInDone: C([['Done', 'In Progress', 2], ['In Progress', 'Done', 5]]),
    doneToCancelled: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'Cancelled', 8]]),
    lateralDoneToDone: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'Released', 8]]),
    terminalReopen: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', 'In Progress', 8]]),
    // Done -> blank/untracked status (catOf null): not a confirmable reopen.
    doneToBlank: C([['To Do', 'In Progress', 2], ['In Progress', 'Done', 5], ['Done', '', 8]]),
    zero: C([]),
  };
  assert.equal(r.clean, 0);
  assert.equal(r.once, 1);
  assert.equal(r.twice, 2);                 // off-by-one / events-vs-items would fail here
  assert.equal(r.controlSameInstant, 0);    // dropping the same-instant guard → 1
  assert.equal(r.bornInDone, 1);            // missing the seenDone seed → 0
  assert.equal(r.doneToCancelled, 0);       // missing the abandoned guard → 1
  assert.equal(r.lateralDoneToDone, 0);     // Done->Done (Released) is not a reopen
  assert.equal(r.terminalReopen, 1);        // left Done and never returned (still open)
  assert.equal(r.doneToBlank, 0);           // dropping the toCat!=null guard → 1
  assert.equal(r.zero, 0);
});

test('completion and reopen contracts preserve timestamp forms, missing data and category resolution', () => {
  const D = day => Date.UTC(2025, 0, day);
  const categories = { 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' };
  const catOf = status => categories[status];
  for (const timestamp of [ms => ms, ms => new Date(ms), ms => new Date(ms).toISOString()]) {
    const transitions = Object.freeze([
      { at: timestamp(D(15)), from: 'In Progress', to: 'Done' },
      { at: timestamp(D(2)), from: 'To Do', to: 'In Progress' },
      { at: timestamp(D(12)), from: 'Done', to: 'In Progress' },
      { at: timestamp(D(10)), from: 'In Progress', to: 'Done' },
    ].map(transition => Object.freeze(transition)));
    assert.equal(firstDoneEntryMs(transitions, timestamp(D(1)), catOf), D(10));
    assert.equal(countReopensFromDone(transitions, catOf), 1);
  }

  const invalidTransitions = [null, undefined, 'invalid', new Date(NaN)]
    .map(at => ({ at, from: 'Done', to: 'In Progress' }));
  for (const transitions of [invalidTransitions, null, undefined]) {
    assert.equal(firstDoneEntryMs(transitions, D(1), catOf), null);
    assert.equal(countReopensFromDone(transitions, catOf), 0);
  }
  const bornDone = [{ at: D(2), from: 'Done', to: 'Done' }];
  for (const created of [null, undefined, 'invalid']) {
    assert.equal(firstDoneEntryMs(bornDone, created, catOf), null);
  }
  assert.equal(firstDoneEntryMs(bornDone, 0, catOf), 0);
  for (const at of [0, NaN, Infinity, -Infinity]) {
    assert.equal(firstDoneEntryMs([{ at, from: 'In Progress', to: 'Done' }], D(1), catOf), at);
  }

  for (const unknownCategory of [null, undefined]) {
    const resolveCategory = status => categories[status] ?? unknownCategory;
    for (const destination of [{}, { to: null }, { to: '' }, { to: '   ' }, { to: 'Unmapped' }]) {
      assert.equal(firstDoneEntryMs([{ at: D(2), from: 'In Progress', ...destination }], D(1), resolveCategory), null);
      assert.equal(countReopensFromDone([{ at: D(2), from: 'Done', ...destination }], resolveCategory), 0);
    }
  }
  assert.equal(firstDoneEntryMs(
    [{ at: D(10), from: 'In Progress', to: ' Done ' }],
    D(1),
    status => status === ' Done ' ? 'done' : null,
  ), D(10));
});
