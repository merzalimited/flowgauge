import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// The ambient timezone IS the detector's second input (alongside the raw cell string) and is exactly
// the quantity under measurement, so it is pinned here, never inherited from the runner.
process.env.TZ = 'Pacific/Auckland';

const source = readFileSync(resolve('src/script/16m-timezone-shift-advisory.js'), 'utf8');
const { detectTimezoneShift } = vm.runInNewContext(`${source}\n;({ detectTimezoneShift })`);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const run = (fn, ...args) => structuredClone(fn(...args));

describe('timezone-shift — pure detector (detectTimezoneShift)', () => {
  // Standing guard: the OFFSETLESS class is safe by construction (naive-local parse and
  // local-day bucketing everywhere), so it must NEVER fire, however close to a day boundary
  // the naive value sits.
  test('offsetless timestamps never fire, even near a day boundary', () => {
    const rows = [
      { created: '28/Oct/21 9:47 AM' },
      { created: '2025-10-28T10:00:00.000' },
      { created: '2025-10-28' },
      { created: '2025-10-28 10:00' },
      { created: '2025-10-28T23:59:00.000' },   // naive late-evening stamp — still offsetless, still safe
    ];
    const r = run(detectTimezoneShift, rows);
    assert.strictEqual(r, null);
  });

  test('offset-bearing timestamps that cross a day boundary fire with counts', () => {
    const rows = [
      // Auckland is well ahead of +0300, so a late-evening +0300 stamp lands on the next
      // calendar day locally — this is the shifting case.
      { created: '2025-05-28T23:30:00.000+0300', resolved: '2025-05-20T09:15:00.000+0300' },   // 1 shift, 1 no-shift
      { created: '2025-06-03T22:10:00.000+0300' },   // shift
    ];
    const r = run(detectTimezoneShift, rows);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.shifted, 2);
    assert.strictEqual(r.offsetCells, 3);
  });

  test('offset-bearing timestamps that do NOT cross stay silent (zero over-fire)', () => {
    // 2025-05-28T10:00:00.000+0300 is 2025-05-28T19:00 in Auckland — same calendar day.
    const rows = [{ created: '2025-05-28T10:00:00.000+0300' }];
    const r = run(detectTimezoneShift, rows);
    assert.strictEqual(r, null);
  });

  // The detector must normalise the cell the same way the ONE parse path
  // does (parseJiraDate → String(s).trim(), 04-csv-parsing.js:463). A padded cell IS parsed
  // and DOES move the app's day bucket, so staying silent on it would under-fire on exactly
  // the shift this advisory exists to disclose.
  test('a whitespace-padded offset cell still fires (matches parseJiraDate normalisation)', () => {
    const rows = [{ created: '  2025-05-28T23:30:00.000+0300 ' }];
    const r = run(detectTimezoneShift, rows);
    assert.deepStrictEqual(r, { shifted: 1, offsetCells: 1 });
  });

  // The regex checks digit SHAPE, not calendar ranges, so an impossible
  // lookalike matches it. It must not reach offsetCells — the banner calls that number
  // "timestamps", and counting a non-timestamp there makes the rendered copy false.
  test('a shape-matching but unparseable cell inflates neither count', () => {
    const rows = [{ good: '2025-05-28T23:30:00.000+0300', bogus: '2025-13-45T99:99+0300' }];
    const r = run(detectTimezoneShift, rows);
    assert.deepStrictEqual(r, { shifted: 1, offsetCells: 1 });   // NOT offsetCells: 2
  });
});
