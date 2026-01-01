/** @param {Event} e */
function onMCWhatifInput(e) {
  const target = /** @type {HTMLInputElement} */ (e.target);
  trackEvent('forecast_engaged');
  const v = parseFloat(target.value);
  state.mcThroughputScale = isFinite(v) ? Math.min(3, Math.max(0.1, Math.round(v * 10) / 10)) : 1;
  target.classList.toggle('whatif-active', state.mcThroughputScale !== 1);
  renderThroughputHist();
  refreshMonteCarlo();
}

/** @param {Event} e */
function onMCSplitChange(e) {
  const target = /** @type {HTMLSelectElement} */ (e.target);
  trackEvent('forecast_engaged');
  state.mcSplitRate = MC_SPLIT_PRESETS[target.value] || { lo: 1, hi: 1 };
  target.classList.toggle('whatif-active', !(state.mcSplitRate.lo === 1 && state.mcSplitRate.hi === 1));
  refreshMonteCarlo('when');
}

/** @param {Event} e */
function onMCGroupChange(e) {
  const target = /** @type {HTMLSelectElement} */ (e.target);
  trackEvent('forecast_engaged');
  state.mcForecastGroup = target.value;
  renderMCSamplingStrip();   // the strip's history is the group's history too
  renderThroughputHist();
  refreshMonteCarlo();
}

/** @param {Event} e */
function onMCSprintChange(e) {
  const target = /** @type {HTMLSelectElement} */ (e.target);
  state.mcSprintWeeks = Number(target.value);
  refreshMonteCarlo('howMany');
}

/** @param {Event} e */
function onGlobalDateFromChange(e) {
  const target = /** @type {HTMLInputElement} */ (e.target);
  // Local start-of-day (matches the `to` bound and the per-chart popover at
  // ~4992). Plain new Date('YYYY-MM-DD') is UTC midnight, which mislabels the
  // active-filter pill (rendered with local toLocaleDateString) by a day in
  // negative-UTC zones and clips a partial first day in positive-UTC zones.
  state.dateRange.from = target.value ? new Date(target.value + 'T00:00:00') : null;
  refresh();
}

/** @param {Event} e */
function onGlobalDateToChange(e) {
  const target = /** @type {HTMLInputElement} */ (e.target);
  state.dateRange.to = target.value ? new Date(target.value + 'T23:59:59.999') : null;
  refresh();
}

function resetGlobalDateRange() { state.dateRange = { from: null, to: null }; }
function resetMCScale() { state.mcThroughputScale = 1; }
function resetMCSplit() { state.mcSplitRate = { lo: 1, hi: 1 }; }
function clearMCSamplingWindow() { state.mcSamplingWindow = null; }
function resetMCGroup() { state.mcForecastGroup = '__all'; }
