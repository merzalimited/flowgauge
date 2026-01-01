// ============================================================================
// REFRESH — the single re-render entry point
// ============================================================================

// Renders every `autoRender` chart for one tab, in CHART_DESCRIPTORS' array
// order — that table is the source; this just iterates it. Charts with
// autoRender:false (parent-created canvases, or MC results that morph outside
// the tab-render pass) are called explicitly by the switch case below instead.
/** @param {string} tab */
function renderTabCharts(tab) {
  // Every autoRender row has a renderer that takes no argument.
  CHART_DESCRIPTORS.filter(d => d.tab === tab && d.autoRender).forEach(d => /** @type {() => void} */ (d.render)());
}

function refresh() {
  // Any re-render is the reader moving on: a tab, a filter, the date range, a window, a lens or
  // a new dataset. First, so a chart this pass does not redraw drops its ring too.
  clearCoachHighlight();
  applyFilters();
  renderActiveFilters();
  // Raw choices stay recoverable; their color key describes only the filtered view.
  updateBreakdownLegend();
  // The KPI row sits ABOVE the tab strip, so it is visible on every tab and
  // always re-renders. Same global-on-every-tab treatment
  // for the chrome (missing-data banner, inferred-status badge), which write
  // their own slots; headline figures remain in the single strip.
  renderKPIs();
  renderAdvisoryBanners();   // the 17 honesty-advisory banners, in the single registry's order (16z-advisory-registry.js)
  renderForecastLimitation(); // the forecast pane stays in the DOM while hidden, so its chip follows the advisories on every tab
  renderInferredBadge();
  renderGithubDeliveredHelp();
  renderNotifBell();
  syncPhoneContentPriority(); // page-wide phone cue + advisory placement; KPI-only renders leave these slots in place
  renderCoachBadge();         // Flow Coach: run the detectors + set the Coach tab's fired-insight count (live on every tab)
  renderCoachAiPanel();       // desktop coach chat window, over every tab (no-op on web and while minimised)
  renderLiveBoardControl();   // desktop live-Jira: show/hide + label the "Change board / Disconnect" chip (no-op on web — never injected)

  // Tab-scoped charts render only for the ACTIVE tab. Drawing a chart whose
  // pane is display:none is wasted work — a full Chart.js mount —
  // and the off-tab charts are the bulk of refresh() cost on large datasets.
  // applyActiveTab() calls refresh() on every tab switch, so a tab's charts
  // render the moment it becomes active. renderTabCharts(tab) draws every
  // autoRender chart for the active tab (CHART_DESCRIPTORS is the source); the
  // bespoke calls alongside it stay explicit because they don't fit that
  // uniform shape — a parent renderer that builds a canvas the iteration can't
  // see yet (renderCycleTimeCard, renderQualityKPIs → the bug charts), a
  // legend that must run AFTER the chart it labels, or a morph-in-place pass
  // (refreshMonteCarlo) that isn't a first-build at all.
  switch (state.activeTab) {
    case 'risk':
      renderTabCharts('risk');
      renderBlockerClusters();
      renderBlockerClustering();
      break;
    case 'forecast':
      // throughputHist is in-viewport-gated (deferChartBuild); the two Monte
      // Carlo result charts are NOT — they re-render on every forecast input
      // keystroke (mcItems / dates), which the per-dataset-first-build
      // deferral model doesn't fit. They morph in place via upsertChart, so
      // refreshMonteCarlo stays a separate call, not a CHART_DESCRIPTORS entry.
      renderTabCharts('forecast');
      refreshMonteCarlo();
      break;
    case 'usage':
      // The Usage view draws its own charts and shows no board pane.
      break;
    case 'now':
    default:
      updateLeadTimeChrome();
      renderTabCharts('now');
      renderLeadTimeLegend();
      renderCycleTimeCard();
      // Quality cluster: stats first (it owns the tracking-gap gate and
      // creates/clears the chart canvases), then the two bug charts draw
      // onto whatever canvases survived the gate.
      renderQualityKPIs();
      renderBugChart();
      renderBugStatusChart();
      // Review Response Time (GitHub sources only): trend, footnote and records, then its two charts.
      renderEngineeringFlow();
      renderParentItems();
      break;
    case 'coach':
      // Deterministic insight panel — reads the signals renderCoachBadge() just
      // stashed (state._coachSignals), so it does not recompute the detectors.
      renderCoachPane();
      break;
  }
}
