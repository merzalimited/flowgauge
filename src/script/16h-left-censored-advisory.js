// ============================================================================
// LEFT-CENSORED / TRUNCATED-HISTORY ADVISORY
// ============================================================================
// The export-staleness advisory covers an export's AGE; this covers a SHORT / windowed export (e.g. only the
// last 90 days of transitions). An item that was already in flight before the
// earliest captured date has no recorded start, so its first transition begins
// past the To Do stage. Measuring lead / cycle from that window edge instead of
// the real start biases those metrics DOWN (left-truncation + survivorship), and
// understates WIP / aging. This is the statistical-canon honesty caveat (Vacanti
// representivity); ActionableAgile surfaces dataset date-range context similarly.
//
// TRANSITION IMPORTS ONLY: a snapshot / [CHART] import has no timeline, so the
// first-`from` signal doesn't exist there and truncation is undetectable. The
// detector changes NO metric; it only flags the shape.
//
// Signal: an issue is left-censored when its FIRST recorded transition starts
// `from` a COMMITTED category (active / wait / done). An empty `from` is the
// creation / initial event (NOT censored), and skipping it also avoids the
// statusCategoriesById[''] || 'active' default that would otherwise miscount every
// normal creation row as committed. The wrapper passes a resolver that returns
// undefined for unknown statuses, so only KNOWN committed categories count
// (conservative -> fewer false positives). A MIN_FRAC gate tolerates the odd item
// genuinely created straight into In Progress. Pure detector -> unit-testable.
const LEFT_CENSORED = {
  MIN_FRAC: 0.15,   // >=15% of issues already past To Do when the history begins -> truncated
};

// The committed (post-To-Do) categories. An issue whose first transition starts
// from one of these was already underway before the captured history began.
/** @type {ReadonlySet<unknown>} */
const _LEFT_CENSORED_COMMITTED = new Set(['active', 'wait', 'done']);

// Pure: given transition rows and a status-name -> category resolver, return
// { frac, censored, total } when a material share of issues' first transition
// starts from a committed category, else null. total counts only issues WITH a
// timeline (>=1 transition).
/** @param {readonly NormalizedIssue[]|null|undefined} rows @param {(name: string) => unknown} catOf */
function detectLeftCensored(rows, catOf) {
  const rs = rows || [];
  let total = 0, censored = 0;
  for (const r of rs) {
    const trs = r.transitions;
    if (!trs || trs.length === 0) continue;
    total++;
    const from = trs[0].from;
    if (from && _LEFT_CENSORED_COMMITTED.has(catOf(from))) censored++;
  }
  if (total === 0) return null;
  const frac = censored / total;
  if (frac < LEFT_CENSORED.MIN_FRAC) return null;
  return { frac, censored, total };
}
