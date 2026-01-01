// Checked chart mount, morph and empty-state lifecycle.

/** @param {string} name */
function destroyChart(name) {
  // Also drop any pending in-viewport observer + queued idle build for this chart.
  // destroyChart is the one chokepoint every renderer (and the canvas-removing
  // rebranches — renderQualityKPIs' tracking-gap, renderCycleTimeCard's
  // "unavailable") calls before tearing a chart down: cleaning the observer here
  // means a deferred chart whose canvas is removed before it scrolled into view
  // can't orphan an observer on a detached node, and dropping the queued idle
  // rebuild stops a later slice rebuilding into a canvas about to disappear
  // (deferChartBuild re-queues on the next defer). `built` is deliberately LEFT
  // alone — a destroyed-then-rebuilt chart stays built so a re-render morphs it
  // in place rather than re-deferring. Null-safe for an unregistered name (e.g.
  // the MC result charts, which never defer and have no runtime record).
  const rt = state.chartRuntime[name];
  if (rt) {
    if (rt.observer) { rt.observer.disconnect(); rt.observer = null; }
    rt.idleRebuild = null;
  }
  // Counterpart to ensureChartCopyButton (28-export.js), which adds the
  // header copy button on mount — this removes it once the LAST live chart
  // in the card is torn down, so a destroyed chart never
  // leaves a dead button whose click silently no-ops.
  if (state.charts[name]) {
    const canvas = state.charts[name].canvas;   // captured BEFORE destroy — Chart.js nulls it
    state.charts[name].destroy();
    delete state.charts[name];
    removeOrphanedCopyButton(canvas);
  }
}

// ── upsertChart — the ONE chart-mount seam (interaction morph) ──────────────
// Every renderer builds its full Chart.js config each pass (data + options +
// inline plugins) and hands it here instead of destroy+`new Chart`.
//  • Structurally COMPATIBLE with the live instance (same canvas element still
//    in the DOM, same chart type, same dataset count, same per-dataset types):
//    mutate the live instance — per-dataset props replaced (stale keys
//    deleted), labels swapped, options replaced wholesale (fresh closures for
//    tooltips/onClick) — then chart.update() MORPHS old→new. This is the
//    premium in-place motion: a Days/Weeks toggle slides the bars, a what-if
//    pace change slides the MC markers.
//  • INCOMPATIBLE (first build, dataset count changed — e.g. a breakdown
//    split — or a parent renderer rebuilt the canvas markup): destroy and
//    mount fresh with animation:false — charts never animate on BUILD — then
//    arm the morph config so the NEXT compatible render animates.
// Inline plugins from the incoming config are only used on a fresh mount (they
// can't be swapped on a live instance); they must read chartRenderPayload, not
// their closure, for anything that changes per render.
// Returns the live chart instance; callers that need it should use the return
// value (state.charts[name] is kept in sync here).
/** @template T @param {string} name @param {HTMLCanvasElement} ctx @param {MountConfiguration<T>} config */
function upsertChart(name, ctx, config) {
  const prev = state.charts[name];
  const prevType = prev && prev.config ? prev.config.type : undefined;
  const compatible = !!prev
    && prev.canvas === ctx
    && prevType === config.type
    && prev.data.datasets.length === config.data.datasets.length
    && config.data.datasets.every((d, i) =>
        (d.type || config.type) === (prev.data.datasets[i].type || prevType));
  if (compatible) {
    config.data.datasets.forEach((d, i) => {
      const live = prev.data.datasets[i];
      // Drop keys the new dataset no longer carries (a conditional borderDash,
      // a removed stack) — Object.assign alone would leave them stale.
      Object.keys(live).forEach(k => { if (!(k in d)) delete live[k]; });
      Object.assign(live, d);
    });
    prev.data.labels = config.data.labels;
    prev.options = { ...config.options, animation: morphAnim() };
    prev.update();
    ensureChartCopyButton(name);
    return prev;
  }
  destroyChart(name);
  // Belt-and-braces: Chart.js maintains its own canvas → chart registry
  // separately from state.charts. If a prior render's chart didn't fully
  // release (e.g. its canvas was wiped by an innerHTML write before destroy()
  // ran), a straggler registry entry on the live canvas would prevent the new
  // Chart() from binding. (Previously inlined per-renderer in the bug charts.)
  const straggler = Chart.getChart(ctx);
  if (straggler) straggler.destroy();
  const holder = /** @type {HTMLElement} */ (ctx.closest(CHART_HOLDER_SELECTOR));
  if (holder.hidden) {
    holder.hidden = false;
    const next = holder.nextElementSibling;
    if (next && next.classList.contains('card-empty')) next.remove();
  }
  const chart = new Chart(ctx, { ...config, options: { ...config.options, animation: false } });
  // Arm the interaction morph for subsequent compatible renders: assigning
  // post-construction means the mount itself stayed animation-free.
  chart.options.animation = morphAnim();
  state.charts[name] = chart;
  ensureChartCopyButton(name);
  return chart;
}

// ── renderEmpty / renderOrEmpty — encode the empty-chart trap at the upsertChart
// seam, split into the empty-branch primitive and its fold form ───────────────
// The elements that reserve a chart's height. collapseChart hides one; upsertChart shows it again.
const CHART_HOLDER_SELECTOR = '.chart-wrap, .chart-wrap-tall, .mc-sampling-chart, .mc-input-distribution-chart';

// Destroys the live chart and hides its holder, so the card stops reserving the chart's
// height. The canvas stays in the page: upsertChart rebuilds on it. Returns the holder, or
// null when a parent renderer has not built the canvas yet.
/** @param {string} name @param {HTMLElement|null} ctx */
function collapseChart(name, ctx) {
  destroyChart(name);
  if (!ctx) return null;
  const holder = /** @type {HTMLElement} */ (ctx.closest(CHART_HOLDER_SELECTOR));
  holder.hidden = true;
  return holder;
}

// renderEmpty — the empty-branch primitive: collapse the chart, THEN write the explanatory
// message as the holder's next sibling. The two are inseparable (a message without the
// destroy leaves the old chart live beside it), so they live here as one call. `msg` is
// { lead, rest } with `lead` optional, written as text and never as markup. Early-guard
// renderers (an empty `if(){...return}` near the top, with non-empty-dependent work before
// their build) call this in the guard.
/** @param {string} name @param {HTMLElement|null} ctx @param {ChartEmptyMessage} msg */
function renderEmpty(name, ctx, msg) {
  const holder = collapseChart(name, ctx);
  if (!holder) return null;
  let p = holder.nextElementSibling;
  if (!p || !p.classList.contains('card-empty')) {
    p = document.createElement('p');
    p.className = 'card-empty';
    holder.after(p);
  }
  /** @type {(Node|string)[]} */
  const parts = [];
  if (msg.lead) {
    const strong = document.createElement('strong');
    strong.textContent = msg.lead;
    parts.push(strong, ' ');
  }
  parts.push(msg.rest);
  p.replaceChildren(...parts);
  return null;
}

// renderOrEmpty — the fold form for renderers that compute, THEN empty-check, THEN build:
// one call replaces both branches. `isEmpty` is caller-computed (the empty condition
// differs per chart). BOTH `emptyMsg` and `buildConfig` are THUNKS, each evaluated only on
// the branch it feeds — the message may itself be a diagnostic scan (emptyCohortMessage)
// that must not run on the hot non-empty path, and configs read locals that exist only past
// the empty guard. Delegates the empty branch to renderEmpty; the build branch's upsertChart
// shows the holder again and removes the message. deferChartBuild stays at each renderer's
// top — it is a bail-check, not an empty condition.
/** @template T @param {string} name @param {HTMLCanvasElement} ctx @param {boolean} isEmpty @param {() => ChartEmptyMessage} emptyMsg @param {() => MountConfiguration<T>} buildConfig */
function renderOrEmpty(name, ctx, isEmpty, emptyMsg, buildConfig) {
  return isEmpty ? renderEmpty(name, ctx, emptyMsg()) : upsertChart(name, ctx, buildConfig());
}
