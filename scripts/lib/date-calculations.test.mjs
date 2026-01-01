import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

process.env.TZ = 'Europe/London';

const source = readFileSync(resolve('src/script/02f-date-calculations.js'), 'utf8');
const { parseJiraDateParts, DATE_OVERFLOW, calculateSlashDateOrder, parseJiraDateWithOrder } = vm.runInNewContext(
  `${source}\n;({ parseJiraDateParts, DATE_OVERFLOW, calculateSlashDateOrder, parseJiraDateWithOrder })`,
);

// [year, monthIndex, day] or null, as the date-overflow browser cases read a parsed Date.
const ymd = (s, order = 'mdy') => {
  const d = parseJiraDateWithOrder(s, order);
  return d ? [d.getFullYear(), d.getMonth(), d.getDate()] : null;
};

test('Jira date parts preserve structured fields', () => {
  // Literal local components from the existing format, localization and slash-order browser cases.
  const cases = [
    ['28/Oct/21 9:47 AM', 'mdy', [2021, 9, 28, 9, 47, 0]],
    ['28/OCT/2021 14:30:15', 'mdy', [2021, 9, 28, 14, 30, 15]],
    ['Oct/28/21 12:10:33 PM', 'mdy', [2021, 9, 28, 12, 10, 33]],
    ['Oct/28/2021 12:10 AM', 'mdy', [2021, 9, 28, 0, 10, 0]],
    ['05/06/2025 9:00 PM', 'mdy', [2025, 4, 6, 21, 0, 0]],
    ['05/06/2025 9:00 PM', 'dmy', [2025, 5, 5, 21, 0, 0]],
    ['13/6/25', 'dmy', [2025, 5, 13, 0, 0, 0]],
    ['10/28/2025', 'mdy', [2025, 9, 28, 0, 0, 0]],
    ['2025-10-28 14:30:15', 'mdy', [2025, 9, 28, 14, 30, 15]],
    ['28-10-2025 14:30', 'mdy', [2025, 9, 28, 14, 30, 0]],
    ['2025-10-28', 'mdy', [2025, 9, 28, 0, 0, 0]],
    ['28/Oct/21', 'mdy', [2021, 9, 28, 0, 0, 0]],
    ['Oct/28/21', 'mdy', [2021, 9, 28, 0, 0, 0]],
    ['15/Mär/26', 'mdy', [2026, 2, 15, 0, 0, 0]],
    ['12/Dez/26', 'mdy', [2026, 11, 12, 0, 0, 0]],
    ['12/Ene/26', 'mdy', [2026, 0, 12, 0, 0, 0]],
    ['12/Giu/26', 'mdy', [2026, 5, 12, 0, 0, 0]],
    ['12/Fev/26', 'mdy', [2026, 1, 12, 0, 0, 0]],
  ];
  for (const [input, order, expected] of cases) {
    assert.deepEqual([...parseJiraDateParts(input, order)], expected, input);
  }
});

test('Jira date parts distinguish rejection from native fallback', () => {
  for (const input of ['28/Oct/202', 'Oct/28/202', '13/6/202', '05/06/202 9:00 AM']) {
    assert.equal(parseJiraDateParts(input, 'dmy'), DATE_OVERFLOW, input);
  }
  // No-match leaves native interpretation to the wrapper, including ISO-T instants.
  for (const input of ['', ' ', 'broken', '28/Oct/', '2025/01/05', '12/janv./26', '12/mars/26', '12/déc./26',
    '2025-10-28T00:00:00.000Z', '2025-05-28T17:52:09.371+0300', '2025-10-28T10:00:00.000']) {
    assert.equal(parseJiraDateParts(input, 'mdy'), null, input);
  }
  // These are local components, not validated Dates. The parseJiraDateWithOrder tests below own rejection.
  const overflows = [
    ['02/31/2025', 'mdy', [2025, 1, 31, 0, 0, 0]],
    ['31/02/2025', 'dmy', [2025, 1, 31, 0, 0, 0]],
    ['31/Feb/25 10:00', 'mdy', [2025, 1, 31, 10, 0, 0]],
    ['Feb/31/25 10:00', 'mdy', [2025, 1, 31, 10, 0, 0]],
    ['2025-02-31 10:00', 'mdy', [2025, 1, 31, 10, 0, 0]],
    ['31-02-2025 10:00', 'mdy', [2025, 1, 31, 10, 0, 0]],
    ['2025-02-31', 'mdy', [2025, 1, 31, 0, 0, 0]],
    ['00/01/2025', 'mdy', [2025, -1, 1, 0, 0, 0]],
    ['13/06/2025', 'mdy', [2025, 12, 6, 0, 0, 0]],
    ['2025-10-28 25:61:62', 'mdy', [2025, 9, 28, 25, 61, 62]],
    ['28/Oct/0099', 'mdy', [99, 9, 28, 0, 0, 0]],
  ];
  for (const [input, order, expected] of overflows) {
    assert.deepEqual([...parseJiraDateParts(input, order)], expected, input);
  }
});

test('Slash date calculation preserves votes and override precedence', () => {
  const cases = [
    [['13/01/2025 09:00', '05/06/2025 09:00'], null, { order: 'dmy', detection: 'dmy' }],
    [['01/13/2025 09:00', '05/06/2025 09:00'], null, { order: 'mdy', detection: 'mdy' }],
    [['05/06/2025 09:00', '04/03/2025 09:00'], null, { order: 'mdy', detection: 'ambiguous' }],
    [['13/01/2025 09:00', '01/13/2025 09:00'], null, { order: 'mdy', detection: 'conflicting' }],
    [['2025-01-13T09:00:00Z', '15/Apr/26 09:00'], 'dmy', { order: 'mdy', detection: 'none' }],
    [['28/10/2025', '05/06/2025'], null, { order: 'dmy', detection: 'dmy' }],
    [['13/6/25'], null, { order: 'dmy', detection: 'dmy' }],
    [['6/13/25'], null, { order: 'mdy', detection: 'mdy' }],
    [['05/06/2025'], 'dmy', { order: 'dmy', detection: 'ambiguous' }],
    [['05/06/2025'], 'mdy', { order: 'mdy', detection: 'ambiguous' }],
    [['13/01/2025', '01/13/2025'], 'dmy', { order: 'dmy', detection: 'conflicting' }],
    [['13/01/2025', '01/13/2025'], 'mdy', { order: 'mdy', detection: 'conflicting' }],
    [['01/13/2025', '05/06/2025'], 'dmy', { order: 'mdy', detection: 'mdy' }],
    [['13/01/2025', '05/06/2025'], 'mdy', { order: 'dmy', detection: 'dmy' }],
    [['05/06/2025'], 'DMY', { order: 'mdy', detection: 'ambiguous' }],
    [['13/01/2025', '01/13/2025'], {}, { order: 'mdy', detection: 'conflicting' }],
    [[' 13/01/2025', '01/13/2025 '], 'dmy', { order: 'mdy', detection: 'none' }],
  ];
  for (const [values, override, expected] of cases) {
    const rows = Object.freeze(values.map(Created => Object.freeze({ Created })));
    assert.deepEqual({ ...calculateSlashDateOrder(rows, override) }, expected);
  }
  for (const rows of [null, undefined, Object.freeze([null, undefined, Object.freeze({ Created: 42, Updated: null })])]) {
    assert.deepEqual({ ...calculateSlashDateOrder(rows, 'dmy') }, { order: 'mdy', detection: 'none' });
  }
  const inherited = Object.freeze(Object.assign(Object.create(Object.freeze({ Updated: '13/01/2025' })), { Summary: 42 }));
  assert.deepEqual({ ...calculateSlashDateOrder(Object.freeze([inherited]), null) }, { order: 'dmy', detection: 'dmy' });
});

// The browser page defaults state.slashDateOrder to 'mdy'.
test('valid same-shape dates still parse (the guard is not over-eager)', () => {
  assert.deepStrictEqual(ymd('02/28/2025'), [2025, 1, 28]);
  assert.deepStrictEqual(ymd('2025-02-28 10:00'), [2025, 1, 28]);
  assert.deepStrictEqual(ymd('28-02-2025 10:00'), [2025, 1, 28]);
  assert.deepStrictEqual(ymd('28/Feb/25'), [2025, 1, 28]);
  assert.deepStrictEqual(ymd('2025-02-28'), [2025, 1, 28]);
});

test('a genuinely UNSTRUCTURED numeric format still reaches the native fallback', () => {
  // "2025/01/05" (yyyy/MM/dd slash) is not a shape any structured parser owns, so it must
  // still fall through to native — the overflow sentinel must NOT swallow every numeric date.
  assert.deepStrictEqual(ymd('2025/01/05'), [2025, 0, 5]);
});

test('2-digit-year numeric slash parses with the dataset M/d⇄d/M order', () => {
  assert.deepStrictEqual(ymd('6/13/25', 'mdy'), [2025, 5, 13]);   // US month-first
  assert.deepStrictEqual(ymd('5/6/25', 'mdy'), [2025, 4, 6]);     // ambiguous → honours order
  assert.deepStrictEqual(ymd('5/6/25', 'dmy'), [2025, 5, 5]);
});

test('parseJiraDate handles multiple Jira date formats', () => {
  const samples = {
    // 24-hour variant of the default format
    jira24h: '28/Oct/21 14:30',
    // With seconds
    jiraWithSeconds: '28/Oct/21 9:47:15 AM',
    // US-style alternate
    usStyle: 'Oct/28/21 9:47 AM',
    // ISO-like with space
    isoSpace: '2021-10-28 14:30',
    // EU dashed
    euDashed: '28-10-2021 14:30',
    // Full ISO 8601 with Z
    isoZ: '2021-10-28T14:30:00Z',
    // Empty / null
    empty: '',
    garbage: 'not a date',
  };
  const parsed = {};
  for (const [k, v] of Object.entries(samples)) {
    const d = parseJiraDateWithOrder(v, 'mdy');
    parsed[k] = d ? d.toISOString() : null;
  }

  // All valid formats should parse to a Date. We don't pin exact ISO strings
  // because local-tz construction shifts them — just confirm they parsed and
  // landed on the same calendar day where applicable.
  assert.notStrictEqual(parsed.jira24h, null);
  assert.notStrictEqual(parsed.jiraWithSeconds, null);
  assert.notStrictEqual(parsed.usStyle, null);
  assert.notStrictEqual(parsed.isoSpace, null);
  assert.notStrictEqual(parsed.euDashed, null);
  assert.strictEqual(parsed.isoZ, '2021-10-28T14:30:00.000Z');
  assert.strictEqual(parsed.empty, null);
  assert.strictEqual(parsed.garbage, null);

  // Year fragment sanity: all the 2021-Oct samples should be in October 2021.
  for (const k of ['jira24h', 'jiraWithSeconds', 'usStyle', 'isoSpace', 'euDashed', 'isoZ']) {
    assert.match(parsed[k], /2021-10-2[78]/);  // dst / tz can shift across midnight in either direction
  }
});

test('parseJiraDate handles DATE-ONLY numeric-slash cells (no time) at local midnight, honouring order', () => {
  const parse = (s, order) => {
    const d = parseJiraDateWithOrder(s, order);
    return d ? { mo: d.getMonth(), day: d.getDate(), y: d.getFullYear(), h: d.getHours(), mi: d.getMinutes() } : null;
  };
  // Before the regex made the time optional, every one of these matched no structured
  // parser and fell to native new Date(): '28/10/2025' → Invalid (null), '05/06/2025'
  // → May 6 regardless of order. Reverting the regex turns dmy/ambig red.
  assert.deepStrictEqual(parse('28/10/2025', 'dmy'), { mo: 9, day: 28, y: 2025, h: 0, mi: 0 });   // 28 Oct, midnight
  assert.deepStrictEqual(parse('10/28/2025', 'mdy'), { mo: 9, day: 28, y: 2025, h: 0, mi: 0 });   // Oct 28, midnight
  assert.deepStrictEqual(parse('05/06/2025', 'dmy'), { mo: 5, day: 5, y: 2025, h: 0, mi: 0 });    // 5 Jun (day-first)
  assert.strictEqual(parse('28/10/2025', 'mdy'), null);                                           // 28 as month → null
});

test('M/d/yyyy connector dates parse month-first (direct parser unit test)', () => {
  const fmt = (s) => {
    const x = parseJiraDateWithOrder(s, 'mdy');
    return x ? { y: x.getFullYear(), mo: x.getMonth(), d: x.getDate(), h: x.getHours(), mi: x.getMinutes(), s: x.getSeconds() } : null;
  };
  // Month-first: "1/2" is Jan 2 (month index 0), NOT Feb 1. Swapping m[1]/m[2]
  // in the parser yields month index 1 and fails these — that field-order is what
  // this pins (plus seconds + AM). Parser EXISTENCE is covered end-to-end by
  // the 1/11/2025 fixture date (Chromium's native Date fallback also reads these
  // US strings, so deletion wouldn't surface here — the e2e cycle value catches it).
  assert.deepStrictEqual(fmt('12/28/2025 12:10:33'), { y: 2025, mo: 11, d: 28, h: 12, mi: 10, s: 33 });
  assert.deepStrictEqual(fmt('1/2/2025 9:00 AM'), { y: 2025, mo: 0, d: 2, h: 9, mi: 0, s: 0 });
});

// Covers the cases of tests/date-overflow.spec.ts and the parseJiraDate cases of tests/localization.spec.ts.
test('overflowing day across every structured shape → null', () => {
  assert.equal(ymd('02/31/2025'), null);            // numeric slash (US)
  assert.equal(ymd('31/02/2025', 'dmy'), null);     // numeric slash (day-first)
  assert.equal(ymd('2025-02-31 10:00'), null);      // ISO-space
  assert.equal(ymd('31-02-2025 10:00'), null);      // EU dashed
  assert.equal(ymd('31/Feb/25 10:00'), null);       // dd/MMM
  assert.equal(ymd('Feb/31/25 10:00'), null);       // MMM/dd
  assert.equal(ymd('2025-02-31'), null);            // date-only ISO
  assert.equal(ymd('00/01/2025'), null);            // month 0 (underflow)
  assert.equal(ymd('13/06/2025'), null);            // month 13 (overflow, M/d order)
});

test('English month names are unchanged (de-accent is identity on ASCII)', () => {
  assert.deepEqual(ymd('01/Jan/25 00:00'), [2025, 0, 1]);
});

test('additional localized month abbreviations parse', () => {
  assert.deepEqual(ymd('15/mag/25 14:00'), [2025, 4, 15]);   // IT May
  assert.deepEqual(ymd('01/out/23 08:00'), [2023, 9, 1]);    // PT October
  assert.deepEqual(ymd('12/mai/26 10:00'), [2026, 4, 12]);   // DE/FR May (3-letter, collision-free)
});
// NOTE: French dotted/long forms (janv., mars, sept.) are NOT in the 3-letter table, so the
// STRUCTURED parsers reject them — but parseJiraDate's last-ditch native new Date() fallback
// leniently parses some to an arbitrary (wrong) date, so we can't assert null end-to-end here.
// That lenient fallback is exactly why the date-parse advisory keys on the MONTH_NAMES table rather
// than parseJiraDate's null — see the date-parse advisory tests in advisory-detectors.test.mjs.
