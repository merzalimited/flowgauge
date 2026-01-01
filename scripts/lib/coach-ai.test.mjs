import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

process.env.TZ = 'Europe/London';

// 05a supplies formatScopeDate, which writes the dates of a finding the figure check reads.
const source = ['05a-chart-date-controls', '07c-coach-ai'].map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { aiUngroundedFigures, aiSourceText, aiItemKeys, formatScopeDate } = vm.runInNewContext(
  `${source}\n;({ aiUngroundedFigures, aiSourceText, aiItemKeys, formatScopeDate })`,
);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const figures = (...args) => structuredClone(aiUngroundedFigures(...args));

// (browser wiring: tests/coach-ai.spec.ts)
describe('guard — every figure in an answer is checked against what the model was given', () => {
  test('a figure absent from every source is returned; rounded quotes, signed results, item keys, dates and small counts are not', () => {
    const out = figures(
      'Bugs take 12.3 days at the 85th percentile, about 40% longer than the 8.8 days for stories, so 26.8 days shorter. PROJ-412 and PROJ-398 were created on 2026-08-15, the 15th; three findings fired and 2,500 items is wrong.',
      ['{"days":12.34,"percentile":85}', '{"days":8.8}', '{"op":"subtract","a":8,"b":34.8,"result":-26.8}', '{"items":[{"key":"PROJ-412","created":"2026-08-15"},{"key":"PROJ-398"}]}'],
      new Set(),
    );
    assert.deepEqual(out, ['40', '15', '2,500']);
  });

  test('an item key of the loaded board is not a figure, while a look-alike key, a bare number and a figure beside the key still are', () => {
    const out = figures(
      'PROJ-1901 has waited 47.5 days, longer than ABC-2222 or acme/app#412. Calling it 1,901 items is wrong, and so are #412 and 3050.',
      ['{"days":12.3}'],
      new Set(['proj-1901', 'acme/app#412', '3050', '']),
    );
    assert.deepEqual(out, ['47.5', '2222', '1,901', '412', '3050']);
  });

  test('a board key that is only part of a longer token is not skipped, and one wrapped in punctuation is', () => {
    const out = figures(
      'PROJ-1901.5 days, PROJ-2002,250 items, PROJ-3003x, PROJ-6006-extended, other/acme/app#412 and acme/app#513/77 are not keys; **PROJ-4004**, (acme/app#614) and proj-5005. are.',
      [],
      new Set(['proj-1901', 'proj-2002', 'proj-3003', 'acme/app#412', 'acme/app#513', 'proj-4004', 'acme/app#614', 'proj-5005', 'proj-6006']),
    );
    assert.deepEqual(out, ['1901.5', '2002,250', '3003', '6006', '412', '513', '77']);
  });

  test('the number inside a key or a date Flowgauge supplied does not ground the same number standing alone', () => {
    const out = figures(
      'PROJ-1901 has waited 47.5 days since 2026-08-15, and acme/app#412 and PROJ-2002 wait too; 12 younger items are not listed. Calling it 1901 items, #412, PROJ-2002-related, 2026 or the 15th is wrong, and so is 2026-09-30.',
      ['key\nPROJ-1901\nageDays\n47.5\ncreated\n2026-08-15', 'key\nacme/app#412\nkey\nPROJ-2002\nkey\n(12 younger items not listed)'],
      new Set(['proj-1901', 'acme/app#412', 'proj-2002']),
    );
    assert.deepEqual(out, ['1901', '412', '2002', '2026', '15', '2026-09-30']);
    // Every month as a finding writes it: the day is not a figure, and the same date quoted back passes.
    const months = Array.from({ length: 12 }, (_, m) => {
      const from = formatScopeDate(new Date(2026, m, 15));
      const to = formatScopeDate(new Date(2026, m, 20));
      return figures(`Since ${to}, 15 items.`, [`Blocked episodes that touched ${from} to ${to} cost 120 days.`], new Set());
    });
    assert.deepEqual(months, Array.from({ length: 12 }, () => ['15']));
  });

  test('a supplied date that runs on into a decimal or a thousands group is not a name, and one followed by sentence punctuation still is', () => {
    const out = [
      figures('It took 2026-08-15.5 days.', ['created\n2026-08-15'], new Set()),
      figures('It took 2026-08-15,500 days.', ['created\n2026-08-15'], new Set()),
      figures('It ran 15 Aug 26.5 days.', ['from\n15 Aug 26'], new Set()),
      figures('It shipped on 2026-08-15. Then, from 2026-08-15, work slowed.', ['created\n2026-08-15'], new Set()),
      figures('It took 2026-08-15.5 days.', ['took\n2026-08-15.5'], new Set()),
    ];
    assert.deepEqual(out, [['2026', '15.5'], ['2026', '15,500'], ['15', '26.5'], [], []]);
  });

  test('a supplied value is read as its property names, strings and numbers, one per line', () => {
    const out = [
      aiSourceText({ key: 'PROJ-1901', note: 'line one\nPROJ-12 "quoted"', confidence: { p50: 4, p85: null }, labels: ['a', 12.5], blocked: true }),
      aiSourceText([]), aiSourceText({}), aiSourceText(null), aiSourceText(undefined), aiSourceText('plain'),
    ];
    assert.deepEqual(out, ['key\nPROJ-1901\nnote\nline one\nPROJ-12 "quoted"\nconfidence\np50\n4\np85\nnull\nlabels\na\n12.5\nblocked\ntrue', '', '', 'null', 'undefined', 'plain']);
  });

  test('a board key written with a non-standard hyphen is recognised as that key, and one written with a dash is not', () => {
    const out = figures(
      'PROJ‐1901, PROJ‑2002, PROJ﹣3003 and PROJ－4004 are late; PROJ–5005 and PROJ—6006 are not keys.',
      [],
      new Set(['proj-1901', 'proj-2002', 'proj-3003', 'proj-4004', 'proj-5005', 'proj-6006']),
    );
    assert.deepEqual(out, ['5005', '6006']);
  });

  test('a row key that is not text is converted before the board lookup, and the key still matches', () => {
    // aiItemKeys keeps its browser test in the spec.
    const keys = aiItemKeys([{ key: { toString: () => ' Proj-77 ' } }, { key: 1901 }, { key: null }, {}]);
    assert.deepEqual({ keys: [...keys], figures: figures('PROJ-77 is late.', [], keys) }, { keys: ['proj-77', '1901', ''], figures: [] });
  });

  test('a part of a grouped number in a source does not ground a different figure, and the whole number grounds either way it is written', () => {
    const out = figures(
      'The backlog holds 1,061 items, or 1061, of which 61 are late.',
      ['Recorded 1,061 items in the backlog.'],
      new Set(),
    );
    assert.deepEqual(out, ['61']);
  });
});
