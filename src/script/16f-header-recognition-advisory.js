// ============================================================================
// HEADER-RECOGNITION ADVISORY
// ============================================================================
// Every issue-level field is resolved by exact, case-sensitive ENGLISH header
// strings (mapNormalizedIssueFields). A non-English export (German Vorgangstyp /
// Statuskategorie / Erstellt, French, Spanish...) matches almost nothing, so
// type / category / dates come back empty and the dashboard renders a near-empty
// picture with no signal that the cause is unrecognised column names. The only
// existing "wrong file" guard is the 0-row check, and a localized export HAS rows.
//
// This is the "no silent empty charts" honesty gate (the localization epic's first
// slice): when nearly every row has no recognised Created / Status Category /
// Issue Type, surface a warning that names the likely cause and the fix. It does
// NOT change parsing or routing (detectInputFormat is untouched); it only warns.
// Full per-locale header aliasing is a deferred, separate effort.
//
// Signal design (the load-bearing part):
//   * Created is the ANCHOR. It is present on EVERY real Jira export, and its
//     header localizes (Erstellt / Cree / Creado), so an unrecognised export has
//     no Created while a valid English transition export (which legitimately lacks
//     Issue Type) still HAS Created and is therefore NOT flagged.
//   * Pairing Created with Status Category + Issue Type separates this (headers
//     unmatched) from the date-parse case (headers matched, date VALUES in a non-English month
//     format): there Status Category and Issue Type still populate from
//     their matched headers, so the row is not counted here.
//   * Status is deliberately NOT in the signal: German Jira keeps the header
//     "Status" verbatim, so it would populate even on an otherwise-unrecognised
//     export and mask the problem.
// Pure detector -> unit-testable; the false-positive guard test asserts it stays
// silent on every real English fixture (snapshot, no-TiS, transitions).
const HEADER_RECOGNITION = {
  MIN_FRAC: 0.9,   // >=90% of rows with no recognised Created/Status-Category/Issue-Type
};

// Pure: given normalized rows, return { frac, unrecognised, total } when the
// unrecognised-header signature covers at least MIN_FRAC of rows, else null.
/** @param {readonly NormalizedIssue[]|null|undefined} rows */
function detectUnrecognisedHeaders(rows) {
  const rs = rows || [];
  const total = rs.length;
  if (total === 0) return null;
  let unrecognised = 0;
  for (const r of rs) {
    if (!r.created && !r.statusCategory && !r.type) unrecognised++;
  }
  const frac = unrecognised / total;
  if (frac < HEADER_RECOGNITION.MIN_FRAC) return null;
  return { frac, unrecognised, total };
}
