// ============================================================================
// DATE-PARSE ADVISORY
// ============================================================================
// Jira renders the dd/MMM/yy month abbreviation in the instance language, so a
// FR/DE/ES/IT/PT board's default export carries localized month names. The parser
// recognises the collision-free DE/ES/IT/PT 3-letter abbreviations directly
// (MONTH_NAMES + _deaccent in 02f-date-calculations), but French dotted/long forms
// (janv., mars, déc.) and anything exotic still parse to null and silently drop
// every affected date out of throughput / forecast / aging.
//
// This is the honesty half of the localized-date handling: when a material share of
// month-NAME-shaped date cells couldn't be read, warn and name the likely cause +
// the fix. It does NOT change parsing — it only surfaces what parseJiraDate already
// dropped. Numeric (12/05/2025) and ISO dates parse regardless of locale, so they
// are excluded from the signal — only the dd/<name>/yy form is the fingerprint.
//
// Relationship to header-recognition: when the headers ARE localized too, the
// date column isn't even located (row.created is null), header-recognition owns the whole "we
// couldn't read this" story, and this advisory is suppressed. So it fires on the
// residual case — recognised English headers, but localized/unsupported date VALUES.
const DATE_PARSE = {
  MIN_ABS: 3,        // need >=3 unreadable month-name dates (one typo shouldn't shout)
  MIN_FRAC: 0.5,     // fire when >=50% of the month-name-shaped cells failed, OR...
  MIN_ABS_LOUD: 25,  // ...when a large ABSOLUTE number failed even if it's a minority. Without
                     // this, a mostly-English board with a sizeable localized MINORITY (e.g. 30
                     // French cells out of 200, 15%) stays silent though 30 items silently drop
                     // out of every date view. A big absolute drop is worth a caveat regardless.
};
// The English date columns parseJiraDateWithOrder is run on (mapNormalizedIssueFields). When the
// headers are localized these are absent from state.columns → no signal (header-recognition's job).
const DATE_PARSE_COLS = ['Created', 'Resolved', 'Updated', 'Status Category Changed'];
// A month-NAME slash date: "12/Mär/26", "12/janv./26" — first field numeric, middle
// field captured. End is unanchored: a time ("12/Mär/26 10:00") may follow.
const MONTH_NAME_DATE_RE = /^\d{1,2}\/([^/]{2,12})\/\d{2,4}/;

// Pure: scan the RAW cells of the recognised date columns for the month-NAME slash form
// whose month token the parser table can't read. We test the TOKEN against MONTH_NAMES
// directly rather than parseJiraDate's null, because parseJiraDate's last-ditch native
// `new Date()` fallback leniently "parses" a French "12/janv./26" to an arbitrary WRONG
// date — so a null check would silently miss exactly the localized exports this warns
// about. Returns { failed, shaped, frac } when the signature is material, else null.
/** @param {readonly RawIssueRow[]|null|undefined} rawRows @param {readonly string[]|null|undefined} columns */
function detectUnparseableDates(rawRows, columns) {
  const rows = rawRows || [];
  if (rows.length === 0) return null;
  const cols = (columns || []).filter(c => DATE_PARSE_COLS.includes(c));
  if (cols.length === 0) return null;   // no recognised date column (localized headers → header-recognition)
  let shaped = 0, failed = 0;
  for (const r of rows) {
    for (const c of cols) {
      const cell = r[c];
      if (cell == null) continue;
      const s = String(cell).trim();
      const m = s.match(MONTH_NAME_DATE_RE);
      if (!m || /^\d/.test(m[1])) continue;   // no match, or a NUMERIC month (12/05/2025) — locale-invariant
      shaped++;
      // The structured month-name parser accepts only a 3-letter token present in
      // MONTH_NAMES; anything else (French "janv.", "mars", an exotic name) is unreadable.
      const tok = _deaccent(m[1]).toLowerCase();
      if (MONTH_NAMES[tok] == null) failed++;
      // a RECOGNISED month token can still be unparseable — an impossible day
      // ("31/Feb/26") makes parseJiraDate return null (failed local round-trip), dropping the row
      // out of every metric with no advisory. Re-run the real parser only for the
      // valid-token minority (cheap, once per load) so that class is counted too.
      else if (parseJiraDate(s) == null) failed++;
    }
  }
  // `failed` is only counted among `shaped` cells, so failed <= shaped always: the
  // failed floor already implies the shaped floor (failed >= MIN_ABS => shaped >= MIN_ABS),
  // and it guarantees shaped > 0 for the fraction below. No separate `shaped` check needed.
  if (failed < DATE_PARSE.MIN_ABS) return null;
  const frac = failed / shaped;
  // Fire on a high fraction OR a high absolute count — a real minority of unreadable dates
  // (below the 50% fraction gate but well above MIN_ABS_LOUD) shouldn't stay silent.
  if (frac < DATE_PARSE.MIN_FRAC && failed < DATE_PARSE.MIN_ABS_LOUD) return null;
  return { failed, shaped, frac };
}
