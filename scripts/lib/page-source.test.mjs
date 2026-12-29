import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageSource, loadPage } from './page-source.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

// The helpers every page-logic test loads through: a silent gap here would let those tests pass
// against source or data that never loaded. Errors and arrays from the page belong to another
// realm, so errors are matched on their text and arrays are copied out before comparing.
const header = 'Summary,Issue key,Issue Type,Status,Status Category,Created,Resolved';

test('an unknown piece name throws and names it', () => {
  assert.throws(() => pageSource(['02d-percentiles', 'no-such-piece']), /no-such-piece/);
});

test('a source that throws while loading reaches the caller', () => {
  assert.throws(() => loadPage("throw new Error('broken while loading');", []), /broken while loading/);
});

test('a requested name the source does not define throws', () => {
  assert.throws(() => loadPage(pageSource(['02d-percentiles']), ['percentile', 'noSuchFunction']), /noSuchFunction/);
});

test("a refused upload throws the page's own message", () => {
  assert.throws(() => loadUploadedPage(`${header}\n`, 'header-only.csv'), /No issues found in this file/);
});

test("an accepted upload returns the page's parsed state", () => {
  const csv = [
    header,
    'Finished item,DEMO-1,Task,Done,Done,01/Sep/26 9:00 AM,04/Sep/26 9:00 PM',
    'Open item,DEMO-2,Task,In Progress,In Progress,02/Sep/26 9:00 AM,',
  ].join('\n');
  const { state } = loadUploadedPage(csv, 'two-issues.csv');

  assert.deepEqual(Array.from(state.rows, row => row.key), ['DEMO-1', 'DEMO-2']);
  // 1 Sep 09:00 to 4 Sep 09:00 is 3 days, then 12 hours more to 21:00: 3.5 days.
  assert.equal(state.rows[0].leadTime, 3.5);
});
