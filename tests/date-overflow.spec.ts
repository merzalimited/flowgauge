import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// DATE OVERFLOW & 2-DIGIT-YEAR PARSING.
//
// Date-parsing honesty boundaries: components in 02f-date-calculations.js, Dates in 04-csv-parsing.js:
//   1. Overflow rollover — the numeric-slash / ISO-space / EU-dashed / month-name parsers
//      built `new Date(y, mon, day, …)`, which SILENTLY normalises an overflowing day
//      ("02/31/2025" → 3 Mar) into a plausible WRONG date instead of dropping it. The fix
//      round-trips the y/m/d back out (_mkLocalDate) AND returns that result directly,
//      including null, so the last-ditch native `new Date(s)` fallback can't re-roll
//      the same string back to 3 Mar (V8 happily normalises "02/31/2025").
//   2. 2-digit-year numeric slash — NUMERIC_SLASH_DATE_RE required a 4-digit year, so
//      "13/6/25" matched no structured parser (no M/d⇄d/M vote, no day-first support) and
//      fell to the unreliable native parse. The year group is now \d{2,4} + _twoDigitYear.
//   3. Date-only month-name — the dd/MMM and MMM/dd parsers REQUIRED a time component, so a
//      date-only "28/Oct/21" fell to native. The time is now optional.
//   4. 3-digit-year token — the year group is \d{2,4}, but _twoDigitYear(+m[3]) only
//      re-mapped values < 100; a 3-digit token like "28/Oct/202" (a truncated/corrupt cell)
//      passed straight through as literal year 202 and round-tripped cleanly through
//      _mkLocalDate, so parseJiraDate returned a real year-0202 Date instead of dropping it —
//      a silent ~666,000-day lead time. _normYear now decides on the RAW matched string's
//      length (2 → +2000, 4 → as-is, anything else → null → DATE_OVERFLOW).
//
// Mutation guards (each must turn a green assertion red if reverted):
//   * Let failed local construction continue to native fallback → overflow cases re-roll
//     to 3 Mar, so the overflow → null assertions (scripts/lib/date-calculations.test.mjs) fail.
//   * Revert NUMERIC_SLASH_DATE_RE year to \d{4} → "13/6/25" goes null/native, failing the
//     2-digit-year assertions.
//   * Re-require the time component in the month-name parsers → "28/Oct/21" goes null/native.
//   * Revert _normYear to _twoDigitYear (numeric-only, no length check) → the 3-digit-year row
//     survives with a ~666,000-day lead time instead of being dropped.

test.describe('Date overflow → honest null (no silent rollover)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('a 3-digit-year Created cell ("28/Oct/202") drops the row, not a ~666,000-day lead time', async ({ page }) => {
    const csv = [
      'Summary,Issue key,Issue id,Issue Type,Status,Project key,Project name,Priority,Resolution,Assignee,Reporter,Created,Updated,Resolved,Labels,Status Category,Status Category Changed,Custom field (Story Points)',
      'Item Good,TEST-1,1,Story,Done,TEST,Test Project,Medium,Done,Person 1,Person 1,01/Jan/25 9:00 AM,05/Jan/25 9:00 AM,05/Jan/25 9:00 AM,,Done,05/Jan/25 9:00 AM,',
      // Created is a truncated/corrupt cell: a 3-digit year token, not Jira's 2- or 4-digit shape.
      'Item Bad,TEST-2,2,Story,Done,TEST,Test Project,Medium,Done,Person 1,Person 1,28/Oct/202,05/Nov/25 9:00 AM,05/Nov/25 9:00 AM,,Done,05/Nov/25 9:00 AM,',
    ].join('\n');
    await page.locator('#fileInput').setInputFiles({
      name: 'three-digit-year.csv', mimeType: 'text/csv', buffer: Buffer.from(csv),
    });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const r = await page.evaluate(() => {
      const bad = state.filtered.find((row: any) => row.key === 'TEST-2');
      const keys = getLeadTimeSeries(state.filtered).series.map((s) => s.row.key);
      return { badCreated: bad ? bad.created : 'MISSING_ROW', keys };
    });

    // The corrupt token must not parse to a Date at all.
    expect(r.badCreated).toBeNull();
    // Control: the pipeline genuinely parsed the good row (not a vacuous zero-row upload).
    expect(r.keys).toContain('TEST-1');
    // The defect: reverting the fix lets "28/Oct/202" survive as literal year 202, so
    // TEST-2 would show up here with a ~666,000-day lead time instead of being dropped.
    expect(r.keys).not.toContain('TEST-2');
  });
});

// ── [15] Date-only ISO parses at LOCAL midnight, not UTC ──────────────────────
// "2025-10-28" with no time fell through to new Date(s), which per ECMA-262 treats a
// date-only ISO string as UTC midnight — rolling the calendar day back one west of UTC.
test.describe('[15] date-only ISO anchors at local midnight', () => {
  test.use({ timezoneId: 'America/Los_Angeles', locale: 'en-US' }); // UTC-7/8

  test('parseJiraDate("2025-10-28") keeps day 28 (not 27 via UTC midnight)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    const r = await page.evaluate(() => {
      const d = parseJiraDate('2025-10-28')!;
      // An offset-bearing ISO must STILL be treated as its instant (regression guard).
      const inst = parseJiraDate('2025-10-28T00:00:00.000Z')!;
      return { y: d.getFullYear(), mo: d.getMonth(), day: d.getDate(), h: d.getHours(), instOk: !isNaN(inst.getTime()) };
    });
    // Buggy UTC-midnight parse → Oct 27, 17:00 PDT.
    expect(r).toEqual({ y: 2025, mo: 9, day: 28, h: 0, instOk: true });
  });
});
