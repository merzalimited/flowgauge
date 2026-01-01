// ============================================================================
// CHARSET / MOJIBAKE ADVISORY
// ============================================================================
// parseCSV reads the file with FileReader.readAsText(), which decodes as UTF-8.
// Jira's own export is ALWAYS UTF-8, so this never fires on a real Jira file —
// the edge is a legacy-Excel re-save to Windows-1252 / Latin-1. When that file is
// decoded as UTF-8, its accented bytes can't be mapped and become U+FFFD (the
// Unicode REPLACEMENT CHARACTER), so assignee / label / summary text shows as
// mojibake. There is NO metric impact (dates and numbers are ASCII) but the
// filter / detail VALUES are garbled — an honesty gap, not a crash or a blank
// chart. U+FFFD is the unambiguous decode-failure fingerprint: a correctly
// decoded file never contains it (the byte sequence that encodes U+FFFD itself
// round-trips as U+FFFD, which is the same signal), so detection is just a scan.
//
// This is the honesty half of the charset check (the input-honesty discipline: a misleading
// input gets a detector + advisory + test, never a silent narrowing). It changes
// NO parsing — it only surfaces that the text the user is filtering on is corrupt
// and points at the fix (re-export from Jira as UTF-8).
const CHARSET_ADVISORY = {
  // A lone stray replacement char (a one-off paste artefact) shouldn't shout; a
  // genuinely mis-decoded file trips this on the first accented word.
  MIN_REPLACEMENT_CHARS: 3,
};

// Pure: scan the raw cell strings for U+FFFD. Early-exits the moment the floor is
// reached, so a mis-decoded file is detected in O(first few cells); only a CLEAN
// file pays the full O(cells) pass (and only once per dataset — see the memo in
// defineAdvisory's memoAdvisory, 16z-advisory-registry.js). Non-string cells
// (PapaParse leaves numbers as strings, but be defensive) are skipped. Returns
// { count } at/above the floor, else null.
/** @param {readonly (RawIssueRow|null|undefined)[]|null|undefined} rawRows */
function detectCharsetMojibake(rawRows) {
  const rows = rawRows || [];
  if (rows.length === 0) return null;
  const floor = CHARSET_ADVISORY.MIN_REPLACEMENT_CHARS;
  let count = 0;
  for (const row of rows) {
    if (!row) continue;
    for (const k in row) {
      const v = row[k];
      if (typeof v !== 'string' || v.indexOf('\uFFFD') === -1) continue;
      for (let i = 0; i < v.length; i++) {
        if (v.charCodeAt(i) === 0xFFFD && ++count >= floor) return { count };
      }
    }
  }
  return null;
}
