// ============================================================================
// TIMEZONE-SHIFT ADVISORY
// ============================================================================
// Two classes of timestamp reach Flowgauge, and only one of them can silently
// move a calendar day:
//   - OFFSETLESS ("28/Oct/21 9:47 AM", "2025-10-28T10:00:00.000") — the six
//     component parsers in 02f-date-calculations.js pass naive LOCAL components
//     to _mkLocalDate in 02f-date-calculations.js; offsetless ISO-T uses native local parsing.
//     Every day-bucketing site floors with local setHours(0,0,0,0). Nothing can shift. This advisory must never fire on them.
//   - OFFSET-BEARING ISO ("2025-05-28T17:52:09.371+0300", or a trailing "Z") goes
//     through parseJiraDateWithOrder's browser-native parse, producing a true INSTANT that is then
//     re-read viewer-local for day bucketing. THAT can silently move calendar days
//     near a boundary. This advisory discloses exactly that, and only when it
//     actually happened — measured, not assumed.
//
// Scans EVERY cell of EVERY column, not a fixed list. Offset stamps reach us
// through Status Category Changed / Created / Resolved / Status Transition.date
// today, and the live-connect path (01-live-connect.js:206-225) maps raw REST
// ISO strings straight through, so a fixed column list would silently miss an
// input path we did not anticipate. The regex below is fully anchored, so a
// Summary or Labels cell can never match it.
const TZ_SHIFT_ISO_OFFSET_RE = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

// Pure: returns { shifted, offsetCells } when at least one offset-bearing cell's
// literal date prefix differs from the calendar day the viewer's browser buckets
// it into, else null. Deliberately never uses toISOString() for the comparison —
// that is the exact bug class this discloses, and the codebase avoids it for day
// bucketing everywhere else (see 20-helpers.js:20-22).
/** @param {readonly (RawIssueRow|null|undefined)[]|null|undefined} rawRows */
function detectTimezoneShift(rawRows) {
  const rows = rawRows || [];
  if (rows.length === 0) return null;
  let offsetCells = 0, shifted = 0;
  for (const row of rows) {
    if (!row) continue;
    for (const k in row) {
      const v = row[k];
      if (typeof v !== 'string') continue;
      // Trim first, matching parseJiraDateWithOrder's own normalisation (02f-date-calculations.js does
      // String(value).trim()). A padded cell (' 2025-05-28T23:30:00.000+0300') still moves the
      // app's day bucket, so a detector that skipped it would stay silent on exactly the
      // shift this exists to disclose — an under-fire the zero-over-fire trade never bought.
      const s = v.trim();
      const m = s.match(TZ_SHIFT_ISO_OFFSET_RE);
      if (!m) continue;
      const d = new Date(s);
      // The regex checks digit SHAPE, not ranges — "2025-13-45T99:99+0300" matches it but is
      // not a date. Skip BEFORE counting: the banner calls offsetCells "timestamps", so a
      // lookalike in the denominator would make true copy read as a false count.
      if (isNaN(d.getTime())) continue;
      offsetCells++;
      const y = d.getFullYear(), mo = d.getMonth() + 1, da = d.getDate();
      const local = `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
      if (local !== m[1]) shifted++;
    }
  }
  return shifted === 0 ? null : { shifted, offsetCells };
}
