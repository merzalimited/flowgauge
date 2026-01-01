// Deterministic Jira date parsing and per-dataset slash-order calculation.
/**
 * @typedef {'mdy'|'dmy'} SlashDateOrder
 * @typedef {'none'|'mdy'|'dmy'|'ambiguous'|'conflicting'} SlashDateDetection
 * @typedef {readonly [year: number, monthIndex: number, day: number, hour: number, minute: number, second: number]} JiraDateParts
 */

// Month-abbreviation → 0-based index. English is the base; the localized keys
// are the DE/ES/IT/PT abbreviations a non-English Jira
// renders in the default dd/MMM/yy export, stored in DE-ACCENTED lowercase form
// (the lookup de-accents the captured token first, so "Mär" → "mar"). Verified
// COLLISION-FREE across EN/DE/ES/IT/PT — no de-accented key maps to two months —
// so a single flat table needs no per-locale detection. French dotted/long forms
// (janv., mars, déc.) are intentionally NOT here: variable-length + accented, they
// carry mis-map risk and are caught by the date-parse advisory instead.
/** @type {Readonly<Record<string, number>>} */
const MONTH_NAMES = {
  jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11,
  mai:4, okt:9, dez:11,                          // DE (mär→mar via de-accent)
  ene:0, abr:3, ago:7, dic:11,                   // ES
  gen:0, mag:4, giu:5, lug:6, set:8, ott:9,      // IT
  fev:1, out:9,                                  // PT
};

// Strip combining diacritics so a localized month token matches its ASCII key
// ("Mär" → "Mar", "Déc"-style accents → base). English tokens are pure ASCII, so
// this is identity on them — no change to existing English-export parsing.
/** @param {string} s @returns {string} */
function _deaccent(s) { return s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }

/** @param {number} hour @param {string|undefined} ampm @returns {number} */
function _applyAmPm(hour, ampm) {
  if (!ampm) return hour;
  const v = ampm.toUpperCase();
  if (v === 'PM' && hour < 12) return hour + 12;
  if (v === 'AM' && hour === 12) return 0;
  return hour;
}

// Decide the year from the RAW matched string (length must stay visible — coercing to a
// number first loses the 2-vs-3-vs-4-digit distinction). 2-digit → Jira's default
// dd/MMM/yy, expand +2000. 4-digit → already explicit. Any other length (a 3-digit token
// from a corrupt/truncated cell like "28/Oct/202") is not a valid year shape → null, so
// the caller returns DATE_OVERFLOW instead of silently keeping a year-0202 date.
/** @param {string} raw @returns {number|null} */
function _normYear(raw) {
  if (raw.length === 4) return +raw;
  if (raw.length === 2) return +raw + 2000;
  return null;
}

// A recognized shape with an invalid year must not reach native parsing.
const DATE_OVERFLOW = Symbol('date-overflow');

// Numeric slash date with an OPTIONAL time: "12/28/2025 14:30", "5/6/2025 9:00 AM",
// or date-only "28/10/2025". The two leading numeric fields are order-AMBIGUOUS
// (month/day vs day/month) — the order is resolved per-dataset by detectSlashDateOrder()
// and passed explicitly to the parser below. Shared by the detector and parser
// so they can't drift. Date-only cells MUST match too: otherwise the M/d-vs-d/M vote
// never counts their >12 evidence and the parser drops them to the unreliable native
// `new Date()` fallback (Invalid Date for day-first, silent US-misparse for ambiguous).
// Year is \d{2,4}: Jira's DEFAULT export year is 2-digit (dd/MMM/yy), so a numeric-slash
// instance can equally emit a 2-digit year ("13/6/25"). Requiring 4 digits dropped those
// to the unreliable native new Date() (no M/d⇄d/M vote, no day-first support); _normYear
// in the parser expands a 2-digit year the same way the month-name parsers do (and rejects
// a stray 3-digit token as corrupt — see _normYear).
const NUMERIC_SLASH_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i;

// Parser table — order matters, more specific patterns first.
/** @type {readonly ((s: string, order: SlashDateOrder) => JiraDateParts|typeof DATE_OVERFLOW|null)[]} */
const JIRA_DATE_PARSERS = [
  // Default Jira: dd/MMM/yy [h:mm[:ss] [a]]   "28/Oct/21 9:47 AM", "28/OCT/21 14:30",
  // and DATE-ONLY "28/Oct/21" (the time is optional \u2014 a date-only month-name cell must
  // not fall through to the unreliable native new Date()).
  s => {
    const m = s.match(/^(\d{1,2})\/([A-Za-z\u00c0-\u00ff]{3})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
    if (!m) return null;
    const mon = MONTH_NAMES[_deaccent(m[2]).toLowerCase()];
    if (mon == null) return null;
    const yr = _normYear(m[3]);
    if (yr == null) return DATE_OVERFLOW;
    return [yr, mon, +m[1],
      m[4] ? _applyAmPm(+m[4], m[7]) : 0, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0];
  },
  // US-style alternate: MMM/dd/yy [h:mm[:ss] [a]] (time optional, same as above)
  s => {
    const m = s.match(/^([A-Za-z\u00c0-\u00ff]{3})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
    if (!m) return null;
    const mon = MONTH_NAMES[_deaccent(m[1]).toLowerCase()];
    if (mon == null) return null;
    const yr = _normYear(m[3]);
    if (yr == null) return DATE_OVERFLOW;
    return [yr, mon, +m[2],
      m[4] ? _applyAmPm(+m[4], m[7]) : 0, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0];
  },
  // Numeric slash: M/d/yyyy (US) OR d/M/yyyy (day-first/EU), with an OPTIONAL h:mm[:ss] [a].
  // "12/28/2025 12:10:33", "5/6/2025 9:00 AM", "28/10/2025" (date-only). The "Jira Cloud
  // for Sheets" Status-Transition export is always US month-first (Google Sheets US locale —
  // `docs/SPEC-jira-data-capture.md` §3; `docs/ARCHITECTURE.md`), but a manually-uploaded snapshot from a
  // day-first-configured Jira is month-LAST. Per-cell this is undecidable, so the
  // field order is resolved per-dataset by detectSlashDateOrder() (defaults to
  // 'mdy', the connector locale) and passed explicitly as order.
  (s, order) => {
    const m = s.match(NUMERIC_SLASH_DATE_RE);
    if (!m) return null;
    const dayFirst = order === 'dmy';
    const mon = (dayFirst ? +m[2] : +m[1]) - 1;
    const day = dayFirst ? +m[1] : +m[2];
    // Time groups are optional (date-only cells like "28/10/2025") — absent ⇒ local midnight.
    const yr = _normYear(m[3]);
    if (yr == null) return DATE_OVERFLOW;
    return [yr, mon, day,
      m[4] ? _applyAmPm(+m[4], m[7]) : 0, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0];
  },
  // ISO-like with space: yyyy-MM-dd HH:mm[:ss]   (_mkLocalDate rejects "2025-02-31 10:00")
  s => {
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    return [+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0];
  },
  // EU dashed: dd-MM-yyyy HH:mm[:ss]   (_mkLocalDate rejects "31-02-2025 10:00")
  s => {
    const m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    return [+m[3], +m[2] - 1, +m[1], +m[4], +m[5], m[6] ? +m[6] : 0];
  },
  // Date-only ISO: "2025-10-28" (no time). Falling through to new Date(s) would parse this
  // as UTC midnight (ECMA-262 §21.4.1.18: a date-only ISO string is interpreted as UTC),
  // rolling the calendar day BACK one for any viewer west of UTC and mis-bucketing
  // throughput / Monte Carlo / the scatter x-axis. Build from local components so it anchors
  // at LOCAL midnight — matching every other parser here and the date-only numeric-slash branch.
  s => {
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return [+m[1], +m[2] - 1, +m[3], 0, 0, 0];
  },
];

// Components are unvalidated: parseJiraDateWithOrder owns local Date round-trip rejection.
/**
 * @param {string} s
 * @param {SlashDateOrder} order
 * @returns {JiraDateParts|typeof DATE_OVERFLOW|null}
 */
function parseJiraDateParts(s, order) {
  for (const parser of JIRA_DATE_PARSERS) {
    const parts = parser(s, order);
    if (parts !== null) return parts;
  }
  return null;
}

// Scan every enumerable cell without trimming; only guessed orders accept an override.
/**
 * @param {readonly (Readonly<Record<string, unknown>>|null|undefined)[]|null|undefined} rawRows
 * @param {unknown} override
 * @returns {{order: SlashDateOrder, detection: SlashDateDetection}}
 */
function calculateSlashDateOrder(rawRows, override) {
  let dayFirst = 0, monthFirst = 0, seen = 0;
  for (const row of (rawRows || [])) {
    if (!row) continue;
    for (const key in row) {
      const v = row[key];
      if (typeof v !== 'string') continue;
      const m = v.match(NUMERIC_SLASH_DATE_RE);
      if (!m) continue;
      seen++;
      if (+m[1] > 12) dayFirst++;     // first field can't be a month → day-first
      if (+m[2] > 12) monthFirst++;   // second field can't be a month → month-first
    }
  }
  /** @type {SlashDateDetection} */
  let detection;
  if (seen === 0) detection = 'none';
  else if (dayFirst > 0 && monthFirst === 0) detection = 'dmy';
  else if (monthFirst > 0 && dayFirst === 0) detection = 'mdy';
  else if (dayFirst > 0 && monthFirst > 0) detection = 'conflicting'; // inconsistent export
  else detection = 'ambiguous';       // numeric-slash dates exist but every field ≤12
  // When the order was GUESSED (numeric dates exist but no >12 value decided it, or
  // both orders are evidenced), honour the user's explicit toggle (override)
  // if set — this is what makes the missing-data-banner toggle RE-PARSE the dataset. A
  // clear 'dmy'/'mdy' detection ignores the override: a >12 value already proved the order,
  // and flipping it would misparse those rows (day>12 → unparseable). 'none' has no slash
  // dates to flip. Default stays 'mdy' (the connector locale / legacy snapshot parse).
  const guessed = detection === 'ambiguous' || detection === 'conflicting';
  const order = (guessed && (override === 'mdy' || override === 'dmy'))
    ? override
    : (detection === 'dmy' ? 'dmy' : 'mdy');
  return { order, detection };
}

// Construct a LOCAL-time Date from explicit components, but REJECT (return null) any
// out-of-range day/month that JS would silently roll over — "02/31/2025" must fail,
// not become 3 Mar. JS's Date constructor normalises overflow (new Date(2025,1,31) →
// 3 Mar), so a parser that trusts it turns a corrupt or M/d⇄d/M-misdetected cell into a
// plausible WRONG date instead of a drop. Round-trip the y/m/d back out: if the
// constructed date's parts don't match the inputs, the input overflowed → null (the
// caller drops it silently). The date-parse advisory (16i) counts this drop only for the
// month-NAME shape it fingerprints ("31/Feb/26" — recognised token, impossible day); a
// numeric-slash overflow like "02/31/2025" above is a different, misdetected-cell case
// that localization detector doesn't own. Hour/min/sec are NOT
// range-checked here — the regexes bound them and an out-of-range time doesn't shift the
// calendar day we bucket on. Year is the already-normalised 4-digit value (callers pass
// _normYear(...) first), so the round-trip compares like-for-like.
/** @param {number} y @param {number} mon @param {number} day @param {number} h @param {number} mi @param {number} s @returns {Date|null} */
function _mkLocalDate(y, mon, day, h, mi, s) {
  const d = new Date(y, mon, day, h, mi, s);
  if (d.getFullYear() !== y || d.getMonth() !== mon || d.getDate() !== day) return null;
  return d;
}

// Jira's per-instance date formats produce local components; ISO-T and unsupported
// shapes retain browser-native parsing. A recognized but invalid local date is terminal.
/** @param {unknown} value @param {SlashDateOrder} order @returns {Date|null} */
function parseJiraDateWithOrder(value, order) {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;
  const parts = parseJiraDateParts(s, order);
  if (parts === DATE_OVERFLOW) return null;
  if (parts !== null) return _mkLocalDate(...parts);
  // Browser-native parsing is reliable for ISO-T (with or without Z / offset / ms).
  // Other unmatched shapes may vary across browsers; retain this last-ditch fallback.
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
