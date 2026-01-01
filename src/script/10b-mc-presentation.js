// ============================================================================
// MC RESULT PRESENTATION
// ============================================================================
// Shared presentation grammar for the three Monte Carlo renderers in
// 19a-mc-results.js (how-many, when, sprint-commitment): answer-ladder
// rows, distribution-chart percentile markers, and the memo cache-key format.
// PRESENTATION-ONLY — the simulation engine (10-monte-carlo.js) and every
// number it produces are untouched by this module. Loads right after the
// engine (and after 06b-chart-theme.js's mcConfColor), before 19a consumes it.

const MC_LADDER_ORDER = /** @type {const} */ ([95, 85, 70, 50]);   // answer rows: safest rung first, top-down
const MC_MARKER_ORDER = /** @type {const} */ ([50, 70, 85, 95]);   // chart markers: low→high (byte-preserves current arrays)
/** @type {Readonly<Record<number,string>>} */
const MC_RISK_WORDS = { 95: 'safe bet', 85: 'likely', 70: 'stretch', 50: 'coin flip' };  // moved from 19

// Answer-ladder rows shared by how-many + when. result = {p50,p70,p85,p95};
// valueHtml(pct,val) returns the ONE part that differs per card — the .mc-result-value span.
/**
 * @template {number|null} T
 * @param {{p50:T,p70:T,p85:T,p95:T}} result
 * @param {(pct:number, val:T)=>SafeHtml} valueHtml
 */
function mcLadderRows(result, valueHtml) {
  return html`${MC_LADDER_ORDER.map(pct => {
    const word = MC_RISK_WORDS[pct];
    return html`<div class="mc-result-row p${pct}">${valueHtml(pct, result[/** @type {const} */ (`p${pct}`)])}<span class="mc-result-label">${word.charAt(0).toUpperCase() + word.slice(1)} · ${pct}% chance</span></div>`;
  })}`;
}

// Percentile-marker array both distribution charts feed to renderMCDistribution.
// Confidence colour via the mcConfColor seam. Null rungs (when-card censored tail)
// drop out; how-many percentiles are always finite so the filter is a no-op there —
// output byte-identical to both current inline arrays.
/**
 * @param {{p50:number|null,p70:number|null,p85:number|null,p95:number|null}} result
 * @returns {MCDistributionMarker[]}
 */
function mcDistributionMarkers(result) {
  return MC_MARKER_ORDER
    .map(pct => ({ pct, val: result[/** @type {const} */ (`p${pct}`)], color: mcConfColor(pct), label: `${pct}%` }))
    .filter(/** @returns {m is typeof m & {val: number}} */ m => m.val != null);
}

// OWNS the content-keyed memo cache-key format. poolKey is the scaled-pool
// fingerprint; the question segment carries each side's distinct inputs. '#' never occurs
// in poolKey (digits+commas) or params, so concatenation is collision-free. Reproduces
// the current strings byte-for-byte.
/**
 * @param {string} poolKey
 * @param {{kind:'howMany'|'sprint', days:number}|{kind:'when', scope:MCRange, splitRate:MCRange}} q
 */
function mcMemoKey(poolKey, q) {
  switch (q.kind) {
    case 'howMany': return poolKey + '#d' + q.days;
    case 'sprint':  return poolKey + '#sprint' + q.days;
    case 'when':    return poolKey + '#s' + q.scope.lo + '-' + q.scope.hi + '#sr' + q.splitRate.lo + '-' + q.splitRate.hi;
  }
}
