// ============================================================================
// CHART IDENTITY, MOTION POLICY AND DEFERRED BUILDS
// ============================================================================

// ── CHART MOTION ────────────────────────────────
// Charts have NO entrance animation: a chart's first build always mounts
// instantly at its final state. Motion is reserved for INTERACTION: when a control changes
// what an on-screen chart shows (Days/Weeks, a date window, a what-if pace),
// upsertChart() mutates the live Chart.js instance and chart.update() morphs
// bars/lines/markers from the old values to the new — continuity you can
// follow, instead of a teardown snap. The one other chart motion is the Forecast
// evidence fold, whose bars rise when the reader opens it. The KPI-cluster and
// storefront CSS rises are separate and deliberately kept.

// True when the OS "reduce motion" accessibility setting is on. Read live (cheap)
// so a mid-session change is respected. Gates both the CSS animations (the @media
// block) and the Chart.js interaction morph below.
function prefersReducedMotion() {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// The one interaction-morph timing. 450ms easeOutCubic: long enough to read
// the old→new movement, short enough to keep a slider feeling live.
const CHART_MORPH_ANIM = { duration: 450, easing: 'easeOutCubic' };
function morphAnim() {
  return prefersReducedMotion() ? false : CHART_MORPH_ANIM;
}

// Bars start left to right across 120ms, whatever their number.
const CHART_RISE_TRANSITION = {
  animation: {
    duration: 200,
    easing: 'easeOutQuart',
    delay: (/** @type {ChartAnimationContext} */ ctx) =>
      (ctx.dataIndex || 0) / Math.max(1, ctx.chart.data.datasets[ctx.datasetIndex || 0].data.length - 1) * 120,
  },
};
/** @param {string} name */
function playChartRise(name) {
  const chart = /** @type {MountedChart|undefined} */ (state.charts[name]);
  if (!chart) return;
  // A chart mounted under reduced motion holds `animation: false`, which Chart.js lets suppress every transition.
  chart.options.animation = morphAnim();
  // Chart.js postpones a resize while a chart animates (fold closed mid-rise), and
  // a resize from zero width itself starts the morph, which stretches sideways.
  chart.stop();
  chart.resize();
  chart.stop();
  if (prefersReducedMotion()) {
    chart.update('none');
    return;
  }
  Chart.defaults.transitions.rise ??= CHART_RISE_TRANSITION;
  chart.reset();
  chart.update('rise');
}

// ── CHART_DESCRIPTORS — the ONE chart-identity table ────────────────────────
// Single source of truth for every chart's identity: its tab, canvas id, render
// fn, optional legend fn, whether it defers on scroll (`defer`), and whether
// refresh() auto-iterates it (`autoRender`). The tab gate (CHART_TAB) and the
// in-viewport-deferred registry (CHART_REGISTRY) are DERIVED below — never
// hand-mirrored — so adding a chart is ONE row here instead of four hand-synced
// edits, and a mismatch (missing canvas, wrong tab) fails the descriptor-integrity
// spec loudly instead of surfacing as a silent empty chart.
//   • render/legend are FUNCTION-DECLARATION references, resolved when this const
//     initialises (after the whole concatenated script parses), so entries may
//     reference renderers defined in later src/ pieces (hoisting). Keep every
//     referenced renderer a `function` declaration — converting one to a const/
//     arrow would put it in the TDZ here and throw at load.
//   • bindArg: cycleScatter/cycleHist receive their parent card's captured
//     `series`, and reviewResponseScatter/reviewResponseHist,
//     changeLeadScatter/changeLeadHist and deploymentFrequency their card's view, via deferChartBuild;
//     every other renderer takes no argument.
//   • githubOnly: the canvas is in the markup only for a GitHub source.
//   • mcHowManyChart/mcWhenChart carry render:null, defer:false, autoRender:false
//     — they morph via refreshMonteCarlo and never defer; they sit in the table
//     only so the tab gate and integrity check still cover them.
//   • EXPORT_CHART_REGISTRY (28-export.js) is a SEPARATE export-glyph concern —
//     do not fold it in here.
const CHART_DESCRIPTORS = [
  { name: 'throughput',        tab: 'now',      canvasId: 'throughputChart',   render: renderThroughputChart, defer: true,  autoRender: true },
  { name: 'leadScatter',       tab: 'now',      canvasId: 'leadScatter',       render: renderLeadScatter, legend: renderLeadTimeLegend, defer: true, autoRender: true },
  { name: 'leadHist',          tab: 'now',      canvasId: 'leadHist',          render: renderLeadHist,    legend: renderLeadTimeLegend, defer: true, autoRender: true },
  { name: 'cfd',               tab: 'now',      canvasId: 'cfdChart',          render: renderCFDChart,        defer: true,  autoRender: true },
  { name: 'cycleScatter',      tab: 'now',      canvasId: 'cycleScatter',      render: renderCycleScatter,    defer: true,  autoRender: false }, // parent: renderCycleTimeCard
  { name: 'cycleHist',         tab: 'now',      canvasId: 'cycleHist',         render: renderCycleHist,       defer: true,  autoRender: false }, // parent: renderCycleTimeCard
  { name: 'bugs',              tab: 'now',      canvasId: 'bugChart',          render: renderBugChart,        defer: true,  autoRender: false }, // canvas created by renderQualityKPIs; must run after it
  { name: 'bugStatus',         tab: 'now',      canvasId: 'bugStatusChart',    render: renderBugStatusChart,  defer: true,  autoRender: false }, // canvas created by renderQualityKPIs
  { name: 'reviewResponseScatter', tab: 'now',  canvasId: 'reviewResponseScatter', render: renderReviewResponseScatter, defer: true, autoRender: false, githubOnly: true }, // parent: renderEngineeringFlow
  { name: 'reviewResponseHist',    tab: 'now',  canvasId: 'reviewResponseHist',    render: renderReviewResponseHist,    defer: true, autoRender: false, githubOnly: true }, // parent: renderEngineeringFlow
  { name: 'changeLeadScatter',     tab: 'now',  canvasId: 'changeLeadScatter',     render: renderChangeLeadScatter,     defer: true, autoRender: false, githubOnly: true }, // parent: renderEngineeringFlow
  { name: 'changeLeadHist',        tab: 'now',  canvasId: 'changeLeadHist',        render: renderChangeLeadHist,        defer: true, autoRender: false, githubOnly: true }, // parent: renderEngineeringFlow
  { name: 'deploymentFrequency',   tab: 'now',  canvasId: 'deploymentFrequencyChart', render: renderDeploymentFrequencyChart, defer: true, autoRender: false, githubOnly: true }, // parent: renderEngineeringFlow
  { name: 'aging',             tab: 'risk',     canvasId: 'agingChart',        render: renderAgingChart,      defer: true,  autoRender: true },
  { name: 'abandoned',         tab: 'risk',     canvasId: 'abandonedChart',    render: renderAbandonedChart,  defer: true,  autoRender: true },
  { name: 'mcThroughputStrip', tab: 'forecast', canvasId: 'mcThroughputStrip', render: renderMCSamplingStrip, defer: true,  autoRender: true },
  { name: 'throughputHist',    tab: 'forecast', canvasId: 'throughputHist',    render: renderThroughputHist,  defer: true,  autoRender: true },
  { name: 'mcHowManyChart',    tab: 'forecast', canvasId: 'mcHowManyChart',    render: null,                  defer: false, autoRender: false },
  { name: 'mcWhenChart',       tab: 'forecast', canvasId: 'mcWhenChart',       render: null,                  defer: false, autoRender: false },
];

// Derived: chart name → the tab it lives in. Consumed by runIdlePrebuildSlice to
// drop a queued idle build whose tab has been switched away.
const CHART_TAB = Object.fromEntries(CHART_DESCRIPTORS.map(d => [d.name, d.tab]));

// Derived: the in-viewport-deferred registry (defer:true rows only). Read by
// deferChartBuild(name[, bindArg]) at each of the ~12 call sites, so a chart's
// mount identity lives in ONE place. `legend` is undefined when the descriptor
// omits it. Smaller set than CHART_TAB — the MC result charts don't defer.
const CHART_REGISTRY = Object.fromEntries(
  CHART_DESCRIPTORS.filter(d => d.defer).map(d => [d.name, { canvasId: d.canvasId, render: d.render, legend: d.legend }]),
);

// Destroy EVERY mounted chart instance and clear the registry — the dataset-switch teardown
// shared by the CSV/snapshot reset (beginNewDataset) and the live return-to-empty
// (liveReturnToEmpty), which would otherwise leave the previous dataset's off-tab Chart.js
// instances alive on detached canvases. Try/catch per instance so one bad
// destroy can't abort the sweep. Each caller clears its own state.chartRuntime observers.
function destroyAllCharts() {
  Object.values(state.charts).forEach(c => { try { if (c && c.destroy) c.destroy(); } catch (e) {} });
  state.charts = {};
}

// ── In-viewport-first chart builds ──────────────────────────────────────────
// Within an active tab, below-the-fold charts are also built lazily. A below-the-fold
// chart would build while off-screen, costing a full Chart.js mount that
// nobody sees. deferChartBuild() holds a chart's FIRST build until ONE of two
// things happens — whichever comes first:
//  • the browser goes IDLE → a pre-build (runIdlePrebuildSlice below): the
//    chart mounts complete and silent, so the first scroll finds it ready.
//    This is the COMMON path — it keeps the chart construction out of the
//    scroll, so chart construction does not interrupt it.
//  • the user scrolls it near the viewport FIRST (IntersectionObserver) →
//    build on the spot, where the user is looking — the fast-scroller fallback.
// Builds are silent on both paths (no entrance animation); motion belongs to the interaction morph (upsertChart).
//
// Contract — call at the TOP of a renderer whose <canvas> is in static markup,
// or right before its upsertChart() for a canvas created by a parent renderer's
// innerHTML (so the reserved-height card shell still renders and there's no
// layout shift). Returns TRUE if the caller should bail (build deferred), FALSE
// if it should build now. The chart's canvasId + render fn (+ optional legend)
// live in CHART_REGISTRY keyed by `name`; when the canvas approaches the viewport
// the registry's render is re-invoked (then its legend, if any) to fully restore
// the chart. `bindArg` is an optional value forwarded to render() — the cycle
// scatter/hist use it to carry their captured `series`, and the review response
// scatter/hist their card's review view, across the deferred rebuild; renderers
// that take no argument ignore it.
//
// Guardrails:
//  • Once built for the current dataset (chartRuntime[name].built) a chart
//    ALWAYS re-renders eagerly — so a later refresh() never re-defers an
//    on-screen chart, and one the user scrolled past stays live (morphing in
//    place).
//  • No IntersectionObserver (old engine) → build eagerly, never defer.
//  • state.chartRuntime (the per-chart {built, observer, idleRebuild} record)
//    is reset per dataset in beginNewDataset.
const CHART_VIEWPORT_MARGIN_PX = 200;   // build a chart ~200px before it scrolls into view
const IDLE_PREBUILD_SCROLL_QUIET_MS = 250;  // a scroll within this window defers the next quiet build…
const IDLE_PREBUILD_RETRY_MS = 300;         // …which retries after this back-off
// The per-chart runtime record, created on demand. Folds the former
// chartBuilt/chartObservers/idlePrebuild parallel stores onto one object so the
// race-resolution + reset invariants live in a single place per chart.
/** @param {string} name @returns {ChartRuntime} */
function chartRuntimeFor(name) {
  return state.chartRuntime[name]
    || (state.chartRuntime[name] = { built: false, observer: null, idleRebuild: null });
}
/**
 * @overload
 * @param {'reviewResponseScatter'|'reviewResponseHist'} name
 * @param {ReviewResponseView} bindArg
 * @returns {boolean}
 */
/**
 * @overload
 * @param {'changeLeadScatter'|'changeLeadHist'} name
 * @param {ChangeLeadView} bindArg
 * @returns {boolean}
 */
/**
 * @overload
 * @param {'deploymentFrequency'} name
 * @param {DeploymentFrequencyChartView} bindArg
 * @returns {boolean}
 */
/**
 * @overload
 * @param {'aging'|'bugs'|'bugStatus'|'abandoned'|'cfd'|'mcThroughputStrip'|'throughput'|'throughputHist'|'leadScatter'|'leadHist'|'cycleScatter'|'cycleHist'} name
 * @param {unknown} [bindArg]
 * @returns {boolean}
 */
/** @param {string} name @param {unknown} [bindArg] @returns {boolean} */
function deferChartBuild(name, bindArg) {
  const existing = state.chartRuntime[name];
  if (existing && existing.built) return false;            // already built this dataset → eager rebuild
  const entry = CHART_REGISTRY[name];
  if (!entry) return false;                                // unregistered name → don't defer; let the renderer build eagerly
  const canvasId = entry.canvasId;
  const el = document.getElementById(canvasId);
  if (!el) return false;                                   // no canvas yet → let the renderer's own guard handle it
  // The rebuild fully restores this chart from the registry: its render fn (with
  // the optional bindArg, e.g. the cycle series), then its legend fn if any.
  // The overloads pair each deferred name with the argument its renderer takes.
  const rebuild = () => { /** @type {(bindArg?: unknown) => void} */ (entry.render)(bindArg); if (entry.legend) entry.legend(); };
  const rt = chartRuntimeFor(name);
  if (typeof IntersectionObserver !== 'function') {        // no IO support → build eagerly, never defer
    rt.built = true;
    return false;
  }
  // Drop any stale observer for this chart first — e.g. a prior refresh deferred
  // it and a parent renderer (cycle card / quality cluster) re-created the canvas.
  if (rt.observer) { rt.observer.disconnect(); rt.observer = null; }
  // IntersectionObserver reports asynchronously, so a chart already on-screen at
  // render time must be detected synchronously here (matching the observer's
  // rootMargin) or it would pop in a frame late.
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const near = r.top < vh + CHART_VIEWPORT_MARGIN_PX && r.bottom > -CHART_VIEWPORT_MARGIN_PX;
  if (near) { rt.built = true; return false; }
  // Below the fold → defer. Clear any stale chart object so state.charts[name]
  // reads falsy while pending, then observe the canvas and rebuild when it nears.
  destroyChart(name);
  const obs = new IntersectionObserver((entries) => {
    if (!entries.some(e => e.isIntersecting)) return;
    obs.disconnect();
    const rec = state.chartRuntime[name];
    if (!rec) return;                         // dataset reset between arm and fire → ignore
    rec.observer = null;
    if (rec.built) return;                    // idle pre-build won the race — already live
    rec.idleRebuild = null;                   // observer build supersedes the queued quiet build
    rec.built = true;
    rebuild();
  }, { rootMargin: CHART_VIEWPORT_MARGIN_PX + 'px 0px' });
  obs.observe(el);
  rt.observer = obs;
  // Also queue a build for browser idle: if the user hasn't scrolled here
  // by the time the main thread is free, build it now — so the first scroll
  // finds it ready instead of paying 12–19ms of construction mid-scroll
  // (see runIdlePrebuildSlice below).
  rt.idleRebuild = rebuild;
  scheduleIdlePrebuild();
  return true;
}

// ── Idle pre-build of deferred charts ───────────────────────────────────────
// deferChartBuild keeps load cheap, but its scroll-triggered build puts Chart.js
// construction inside the first scroll. The fix is scheduling, not speed: drain the
// deferred charts ONE PER IDLE SLICE while the user reads the KPI overview.
// Builds are silent by design (a build has no entrance animation), so an
// idle-built chart is simply there, complete, when the user scrolls to it. A
// user who outruns the queue gets the observer's build-on-intersect (worst
// case = a just-in-time build). Scheduling prefers
// scheduler.postTask('background') > requestIdleCallback > setTimeout, and a
// slice landing mid-scroll (passive listener below) re-defers itself 300ms.
const idlePrebuildPacing = {
  scheduled: false,
  lastScrollTs: 0,
};
window.addEventListener('scroll', () => { idlePrebuildPacing.lastScrollTs = performance.now(); }, { passive: true });

/** @param {() => void} fn */
function schedulePrebuildSlice(fn) {
  if (window.scheduler && typeof window.scheduler.postTask === 'function') {
    window.scheduler.postTask(fn, { priority: 'background' });
  } else if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(fn, { timeout: 2000 });
  } else {
    setTimeout(fn, 200);
  }
}

function scheduleIdlePrebuild() {
  if (idlePrebuildPacing.scheduled) return;
  idlePrebuildPacing.scheduled = true;
  schedulePrebuildSlice(runIdlePrebuildSlice);
}

/** @param {ChartRuntime} runtime */
function rebuildDeferredChart(runtime) {
  const rebuild = runtime.idleRebuild;
  runtime.idleRebuild = null;
  if (runtime.built || !rebuild) return;
  runtime.observer?.disconnect();
  runtime.observer = null;
  runtime.built = true;
  rebuild();
}

function buildVisibleDeferredCharts() {
  for (const [name, runtime] of Object.entries(state.chartRuntime)) {
    if (!runtime?.idleRebuild || CHART_TAB[name] !== state.activeTab) continue;
    const canvas = document.getElementById(CHART_REGISTRY[name].canvasId);
    if (canvas?.getClientRects().length) rebuildDeferredChart(runtime);
  }
}

function runIdlePrebuildSlice() {
  idlePrebuildPacing.scheduled = false;
  // The idle queue is now the set of records still carrying a rebuild closure.
  // Every key of chartRuntime holds a record.
  const pending = Object.keys(state.chartRuntime).filter(n => /** @type {ChartRuntime} */ (state.chartRuntime[n]).idleRebuild);
  if (!pending.length) return;
  // Mid-scroll? Building now is the exact jank this queue exists to avoid —
  // back off briefly; the observer path still covers anything the user reaches.
  if (performance.now() - idlePrebuildPacing.lastScrollTs < IDLE_PREBUILD_SCROLL_QUIET_MS) {
    idlePrebuildPacing.scheduled = true;
    setTimeout(runIdlePrebuildSlice, IDLE_PREBUILD_RETRY_MS);
    return;
  }
  const name = pending[0];
  const rt = /** @type {ChartRuntime} */ (state.chartRuntime[name]);
  const tab = CHART_TAB[name];
  if (tab && tab !== state.activeTab) {
    // Activating the tab re-queues the chart, which cannot build at zero size.
    rt.idleRebuild = null;
  } else {
    rebuildDeferredChart(rt);
  }
  if (pending.length > 1) scheduleIdlePrebuild();   // we consumed exactly one entry
}
