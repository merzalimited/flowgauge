// ── MC result memo — appearance must re-render, never re-simulate ───────────
// Theme/CVD toggles go through refresh() → refreshMonteCarlo(), which would
// re-run both unseeded 10k-trial engines: the forecast would visibly recalculate
// (numbers jitter) when only the LOOK changed.
// Results are memoized per side, keyed on the ACTUAL simulation inputs: a
// content fingerprint of the SCALED daily pool (covers rows / filters / lens /
// forecast group / coverage reach AND the what-if pace, since getMCSimCounts
// applies the multiplier) plus the question params (days, or the scope range).
// Same inputs → the cached result object, no re-roll — which also pins the
// percentile readouts across unrelated UI interactions (a determinism bonus).
// Content-keyed rather than state.filtered-identity-keyed (the cohort memo's
// scheme) because applyFilters() rebuilds state.filtered on EVERY refresh —
// an identity key would never hit across refreshes.
// The ENGINES stay pure and uncached: specs seed Math.random and call them
// directly. window.__mcSimRuns counts true engine runs (test seam).
/** @type {Record<'howMany'|'sprint'|'when', {key:string, result:MCHowManyResult|MCWhenResult|null}|null>} */
const _mcResultMemo = { howMany: null, when: null, sprint: null };
// Reset on every new dataset (beginNewDataset): the content key already
// guarantees a miss, but without the reset the OLD dataset's two 10k-sample
// arrays stay pinned until the next simulation overwrites them.
function resetMCResultMemo() { _mcResultMemo.howMany = null; _mcResultMemo.when = null; _mcResultMemo.sprint = null; }
function mcSimPoolKey() {
  const c = getMCSimCounts();
  return c.length + ':' + c.join(',');
}
/**
 * @overload
 * @param {'howMany'|'sprint'} side
 * @param {string} key
 * @param {()=>MCHowManyResult|null} run
 * @returns {MCHowManyResult|null}
 */
/**
 * @overload
 * @param {'when'} side
 * @param {string} key
 * @param {()=>MCWhenResult|null} run
 * @returns {MCWhenResult|null}
 */
/**
 * @param {'howMany'|'sprint'|'when'} side
 * @param {string} key
 * @param {()=>MCHowManyResult|MCWhenResult|null} run
 * @returns {MCHowManyResult|MCWhenResult|null}
 */
function mcMemoizedSim(side, key, run) {
  const hit = _mcResultMemo[side];
  if (hit && hit.key === key) return hit.result;
  window.__mcSimRuns = (window.__mcSimRuns || 0) + 1;
  const result = run();
  _mcResultMemo[side] = { key, result };
  return result;
}

// Rounding must not claim a confidence threshold that the simulations did not reach.
/** @param {number} probability @param {boolean} missed */
function formatMCCompletionProbability(probability, missed) {
  let percent = Math.max(0, Math.min(100, Math.round(probability * 100)));
  if (missed) percent = Math.min(percent, 99);
  if (MC_MARKER_ORDER.some(threshold => threshold === percent) && probability < percent / 100) return `Under ${percent}%`;
  return `${percent}%`;
}

// The chance of finishing within `days`, shared by the target-date row and the calendar. Runaway sims count as not
// finished, so the total is ALL sims; otherwise a far deadline would read 100%.
/**
 * @param {Pick<MCWhenResult, 'samples'|'runawayFraction'>} when samples sorted ascending, as monteCarloWhen returns them
 * @param {number} days inclusive: today is day 1
 */
function mcChanceFinishedBy(when, days) {
  // Upper-bound binary search: the count of samples at or below `days`.
  let lo = 0, hi = when.samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (when.samples[mid] <= days) lo = mid + 1;
    else hi = mid;
  }
  const totalSims = when.samples.length / (1 - when.runawayFraction);
  const probability = lo / totalSims;
  return { probability, text: formatMCCompletionProbability(probability, lo < totalSims) };
}

/**
 * @param {boolean} disable
 * @param {()=>string} passPoolKey
 * @param {SafeHtml|string} whatifNote
 */
function renderMCHowMany(disable, passPoolKey, whatifNote) {
  const hmEl = document.getElementById('mcHowMany');
  // The date is the card's only input now — it IS the question, and it drives the
  // forecast horizon (calendar days to the deadline, inclusive). Default to 28 days
  // out when empty so the card always shows a forecast.
  const hmInput = /** @type {HTMLInputElement|null} */ (document.getElementById('mcHowManyDate'));
  if (!disable && hmInput && !hmInput.value) {
    const def = startOfDay(new Date()); def.setDate(def.getDate() + 28);
    hmInput.value = localDateInputValue(def);
  }
  const hmDateStr = (hmInput && hmInput.value) || '';
  // Local start-of-day day count. No wall-clock instant, so "passed" is
  // timezone-stable and the boundary can't flip near midnight.
  let days = null, hmDays = null, dateLabel = '';
  if (hmDateStr) {
    days = inclusiveDaysUntil(hmDateStr);   // the ONE inclusive end-of-day rule (§5.2)
    hmDays = days - 1;                      // calendar days to the deadline (label + past check)
    dateLabel = fmtFullDate(new Date(hmDateStr + 'T00:00:00'));
  }
  // Past and beyond-horizon dates fall to the explanatory else-branch below — a
  // > MC_HORIZON_DAYS horizon has no when-side mirror and would cost days × 10k
  // sims of draws on the main thread for an answer nobody can act on.
  // days and hmDays are assigned together; the days-null short circuit excludes null hmDays.
  const howMany = (disable || days == null || /** @type {number} */ (hmDays) < 0 || days > MC_HORIZON_DAYS)
    ? null : mcMemoizedSim('howMany', mcMemoKey(passPoolKey(), { kind: 'howMany', days }), () => monteCarloHowMany(days));
  if (hmEl && howMany) {
    // A quiet caption names the deadline (the question); the four rows below ARE
    // the answer (how many items, at each confidence \u2014 the canon 50/70/85/95
    // ladder). The horizon is day-exact, so no rounding disclaimer is needed.
    // Number-first: the count IS "N or more" (the "+" rides inside .mc-num), with
    // the plain-language risk word + the raw % as the supporting read beside it.
    // Measured result rows say "chance" — only the sprint commitment (a promise,
    // see renderMCSprintCommitment) says "confidence".
    setHtml(hmEl, html`${whatifNote}<div class="mc-bydate-caption">how many you'll finish by <strong>${dateLabel}</strong></div>${mcLadderRows(howMany, (pct, val) => html`<span class="mc-result-value"><span class="mc-num">${val}+</span> <span class="mc-result-unit">items</span></span>`)}`);
    renderMCDistribution('mcHowManyChart', howMany.samples, mcDistributionMarkers(howMany), 'Items completed', 'Simulations', `by ${dateLabel} \u00b7 ${howMany.samples.length.toLocaleString()} replays of your history`, 'left');
  } else if (hmEl) {
    setHtml(hmEl, (hmDateStr && hmDays != null && hmDays < 0)
      ? html`<div class="mc-bydate-caption mc-bydate-past">${dateLabel} has already passed \u2014 pick a future date.</div>`
      : (days != null && days > MC_HORIZON_DAYS)
        ? html`<div class="mc-bydate-caption mc-bydate-past">${dateLabel} is beyond the ~2.7-year forecast horizon \u2014 pick a nearer date.</div>`
        : html`<div class="mc-result-row">\u2014</div>`);
    collapseChart('mcHowManyChart', document.getElementById('mcHowManyChart'));
  }
}

// Sprint-commitment strip: reuses monteCarloHowMany UNCHANGED at a user-chosen
// sprint-length horizon (state.mcSprintWeeks * 7 calendar days) and surfaces its
// p85 (85%-confidence LOW tail — the engine's existing confidence inversion, see
// monteCarloHowMany) as "plan around N items". Never shows a number when the
// sample-size gate disables MC. The #mcSprintLength select lives INSIDE the
// strip's static markup (11-rendering.js) and must survive disable/no-forecast —
// only #mcSprintBody's contents and the strip's display toggle, never innerHTML.
/**
 * @param {boolean} disable
 * @param {()=>string} passPoolKey
 * @param {SafeHtml|string} [whatifNote]
 */
function renderMCSprintCommitment(disable, passPoolKey, whatifNote = '') {
  const el = document.getElementById('mcSprintCommitment');
  if (!el) return;
  const weeks = state.mcSprintWeeks || 2;
  const sprintDays = weeks * 7;
  const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById('mcSprintLength'));
  if (sel) sel.value = String(weeks);
  if (disable) {
    el.style.display = 'none';
    return;
  }
  const f = mcMemoizedSim('sprint', mcMemoKey(passPoolKey(), { kind: 'sprint', days: sprintDays }), () => monteCarloHowMany(sprintDays));
  if (!f) {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  const body = document.getElementById('mcSprintBody');
  // Provenance clause: names how much of the team's own delivery history the
  // 85%-confidence figure is drawn from, so a brushed sampling window (which
  // honestly shrinks the pool) is disclosed right beside the commitment number.
  const historyWeeks = Math.max(1, Math.round(getMCForecastCounts().length / 7));
  if (body) setHtml(body, html`${whatifNote}<div class="mc-sprint-headline">Plan around <span class="mc-num">${f.p85}</span> item${f.p85 === 1 ? '' : 's'} this iteration</div><div class="mc-sprint-sub">85% confidence you'll finish at least this many · based on ${plural(historyWeeks, 'week')} of your own delivery history</div>`);
}

/**
 * @param {boolean} disable
 * @param {MCRange|null} scope
 * @param {string} scopeLabel
 * @param {()=>string} passPoolKey
 * @param {SafeHtml|string} whatifNote
 */
function renderMCWhen(disable, scope, scopeLabel, passPoolKey, whatifNote) {
  const wEl = document.getElementById('mcWhen');
  // Split-rate disclosure: WHEN-only (it inflates the when backlog per sim, not the
  // pool), so unlike the pace note it is prepended to the when block ALONE and never
  // touches the basis histogram subtitle (the basis is unscaled history; split is a
  // scope scenario, not a pace one).
  const splitRate = mcSplitRate();
  const splitArmed = !(splitRate.lo === 1 && splitRate.hi === 1);
  // Armed ⇒ lo ≠ hi always (the presets are {1,1}/{1,2}/{1,3}), so "lo-hi" is the
  // only display form needed.
  const splitNote = splitArmed
    ? html`<div class="mc-whatif-note">what-if: scope may split ×${splitRate.lo}-${splitRate.hi} as items are worked</div>`
    : '';

  const when = (disable || !scope)
    ? null : mcMemoizedSim('when', mcMemoKey(passPoolKey(), { kind: 'when', scope, splitRate }), () => monteCarloWhen(scope));
  if (wEl && when) {
    // The scope-null guard makes when null, so a truthy when implies a non-null scope.
    // A null percentile means that confidence level lands among the runaway sims
    // (target not reached within the horizon) \u2014 say so instead of printing a
    // misleading number.
    // Teams commit on a date, not a day count \u2014 show the committable calendar date
    // alongside the day figure, mirroring the SLE/scatter phrasing. Calendar walk
    // from local start-of-day (setDate), not now + N ms: stable across the day and
    // across DST, matching the how-many card's day math. "Within N days" counts
    // today as day 1, so the committable date is today + (N \u2212 1).
    const todayStart = startOfDay(new Date());
    /** @param {number} days */
    const fmtByDate = (days) => {
      const d = new Date(todayStart); d.setDate(d.getDate() + days - 1);
      return fmtFullDate(d);
    };
    // Number-first, mirroring the how-many card's rows: pct alone derives both
    // the row's class and its risk-word label via mcLadderRows; whenValueHtml
    // supplies only the .mc-result-value span that differs per pct.
    /** @param {number} pct @param {number|null} val */
    const whenValueHtml = (pct, val) => val == null
      ? html`<span class="mc-result-value mc-result-unreachable">won\u2019t finish within the forecast horizon</span>`
      : html`<span class="mc-result-value"><span class="mc-num">${val}</span> <span class="mc-result-unit">day${val === 1 ? '' : 's'} \u00b7 by ${fmtByDate(val)}</span></span>`;
    // Optional target-date probability — the deadline-risk question ("what's the
    // chance we finish N items by <date>?"). Reuses the SAME simulated distribution.
    const targetStr = (/** @type {HTMLInputElement|null} */ (document.getElementById('mcTargetDate')))?.value || '';
    const dateMarkers = [];
    /** @type {SafeHtml|string} */
    let byDateRow = '';
    if (targetStr) {
      const targetStart = new Date(targetStr + 'T00:00:00');
      // The ONE inclusive end-of-day deadline rule, shared with the how-many card.
      const targetDays = inclusiveDaysUntil(targetStr);
      const dateLabel = fmtFullDate(targetStart);
      if (targetDays <= 0) {
        byDateRow = html`<div class="mc-result-row mc-bydate"><span class="mc-result-label">By ${dateLabel}</span><span class="mc-result-value mc-result-unreachable">that date has already passed</span></div>`;
      } else if (targetDays > MC_HORIZON_DAYS) {
        // Beyond the simulated horizon, runaway sims are censored, not misses —
        // 1 − runawayFraction would read as an exact point probability for a date
        // the sim can't actually see. Refuse, mirroring the how-many card's
        // beyond-horizon branch above.
        byDateRow = html`<div class="mc-result-row mc-bydate"><span class="mc-result-label">By ${dateLabel}</span><span class="mc-result-value mc-result-unreachable">beyond the ~2.7-year forecast horizon — pick a nearer date</span></div>`;
      } else {
        const { probability, text: probabilityText } = mcChanceFinishedBy(when, targetDays);
        const [conf, confIcon, confWord] = probability >= 0.85 ? ['p-high', icon('check', 'sm'), 'Steady']
          : probability >= 0.50 ? ['p-mid', icon('warning', 'sm'), 'Watch'] : ['p-low', icon('exclamation', 'sm'), 'Act'];
        byDateRow = html`<div class="mc-result-row mc-bydate ${conf}"><span class="mc-result-label"><span class="mc-bydate-mark">${confIcon}${confWord}</span>By ${dateLabel}</span><span class="mc-result-value"><span class="mc-num">${probabilityText}</span> chance to finish ${scopeLabel} item${(/** @type {MCRange} */ (scope)).hi === 1 ? '' : 's'}</span></div>`;
        // Mark the deadline on the distribution if it falls within the plotted range.
        // samples are sorted ascending (monteCarloWhen sorts before returning), so
        // the last element IS the max — Math.max.apply over 10k args risked a
        // RangeError if sims ever grew.
        const maxSample = when.samples[when.samples.length - 1];
        // Neutral marker takes the theme's text colour — a hardcoded
        // #e6edf3 (dark-theme text) would be near-invisible on the light canvas.
        if (targetDays <= maxSample) dateMarkers.push({ val: targetDays, color: chartTheme.text, label: 'your date' });
      }
    }
    // Quiet caption naming the question — mirrors the how-many side's
    // "how many you'll finish by <date>", and keeps the two cards' result
    // ladders row-for-row symmetric (the subgrid aligns the blocks; this
    // aligns the rows INSIDE them).
    setHtml(wEl, html`${whatifNote}${splitNote}<div class="mc-bydate-caption">when you'll finish <strong>${scopeLabel} item${(/** @type {MCRange} */ (scope)).hi === 1 ? '' : 's'}</strong></div>${byDateRow}${mcLadderRows(when, whenValueHtml)}`);
    const whenMarkers = mcDistributionMarkers(when);
    const runawayPct = Math.round(when.runawayFraction * 100);
    const runawayNote = when.runawayFraction > 0
      ? ` \u00b7 ${runawayPct < 1 ? '<1' : runawayPct}% of simulations didn\u2019t finish within the horizon`
      : '';
    renderMCDistribution('mcWhenChart', when.samples, whenMarkers.concat(dateMarkers),
      'Days to complete', 'Simulations',
      `${scopeLabel}-item delivery \u00b7 ${when.samples.length.toLocaleString()} replays of your history${runawayNote}`, 'right');
    renderMCCalendar(when);
  } else if (wEl) {
    // No silent empties (house rule): an unparseable scope gets the input hint;
    // a VALID scope whose forecast came back null (more than half remain
    // unfinished at the cap) says so out loud; only the guard-disabled state keeps
    // the quiet placeholder, because the guard banner above explains it.
    setHtml(wEl, (!disable && !scope)
      ? html`<div class="mc-result-row"><span class="mc-result-value mc-scope-hint">enter a number of items \u2014 or a range like 100-150 when scope might grow</span></div>`
      : (!disable && scope)
        ? html`<div class="mc-result-row"><span class="mc-result-value mc-scope-hint">more than half the simulations can\u2019t finish ${scopeLabel} item${scope.hi === 1 ? '' : 's'} within the ~2.7-year forecast horizon at this pace \u2014 try a smaller scope${splitArmed ? ' or split rate' : ''}, or a what-if pace above 1.</span></div>`
        : html`<div class="mc-result-row">\u2014</div>`);
    collapseChart('mcWhenChart', document.getElementById('mcWhenChart'));
    renderMCCalendar(null);
  }
}

