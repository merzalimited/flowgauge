// ============================================================================
// CSV PARSE-ERRORS ADVISORY
// ============================================================================
// PapaParse reports row-level problems in results.errors — a row with the wrong
// number of columns, an unterminated quote — but the ingest path historically read
// only results.data, so a truncated / column-shifted / spreadsheet-mangled CSV would
// parse a BROKEN row set and every metric (throughput, forecast, percentiles) would be
// computed over incomplete-or-shifted rows and shown as confident numbers. That is the
// exact silently-wrong-number this product exists never to produce.
//
// This is the honesty surface for that: when Papa reports a material count of the
// "didn't load cleanly" error codes, warn and say what to do. It does NOT change
// parsing — it surfaces what Papa already flagged. Format-agnostic (it's about the raw
// CSV, not snapshot-vs-transition). state.csvParseErrors is set in parseCSVFromText from
// results.errors, explicitly cleared on the live-pull and live-snapshot-restore paths (no
// Papa errors there), and preserved across a same-dataset re-normalize (a stage-editor
// edit) so the advisory doesn't vanish just because normalizeRows ran again.
//
// Codes flagged (a genuine structural problem): MissingQuotes, InvalidQuotes,
// TooManyFields, TooFewFields. Codes ignored as benign: UndetectableDelimiter (Papa
// falls back to a sane default) and trailing blank lines (already handled by
// skipEmptyLines). A well-formed Jira "all fields" export — even with its repeated
// headers and quoted multi-line cells — is RFC-4180 clean and produces none of the
// flagged codes, so this stays silent on real data (a false-positive-guard spec pins that).
const CSV_PARSE_ERROR = {
  FLAG_CODES: new Set(['MissingQuotes', 'InvalidQuotes', 'TooManyFields', 'TooFewFields']),
};

// Pure: given Papa's results.errors array, return { count, firstRow } when at least one
// flagged structural error is present, else null. firstRow is the earliest flagged error's
// row as a 1-based data row (Papa rows are 0-based), or null if Papa attached no row to any
// flagged error.
/** @param {readonly CsvParseError[]|null|undefined} errors */
function detectCsvParseErrors(errors) {
  const flagged = (errors || []).filter(e => e && CSV_PARSE_ERROR.FLAG_CODES.has(e.code));
  if (flagged.length === 0) return null;
  const rows = flagged.map(e => e.row).filter(r => typeof r === 'number');
  // reduce, not Math.min(...rows): Papa can attach an error to EVERY row, so a large
  // malformed file yields tens of thousands of entries — spreading them as call args
  // can hit the engine's argument-count limit.
  const firstRow = rows.length ? rows.reduce((min, r) => (r < min ? r : min), rows[0]) + 1 : null;
  return { count: flagged.length, firstRow };
}
