// Checked payload producers and draw/resize consumers.

// ── SHARED TIME SCATTER OVERLAYS ───────────────────────
// Percentile bands for the Lead and Cycle scatters. Both charts
// share these helpers rather than inlining copies that could DRIFT (one splitting
// into per-group datasets and suppressing the aggregate overlays when broken-down,
// the other keeping them). The scatter ALWAYS draws ONE pooled
// overlay over the visible selection — 50/70/85/95th dashed bands (traffic-light),
// with value labels at the line height, and no other line —
// the SAME look as "breakdown by none", in every mode (per-type bands per group read
// as a tangle). The DOTS still colour/shape-split
// per type (separate datasets) so you see composition; only the bands pool.
// There is NO per-type legend (it just duplicated the chips and ate the gutter):
// to read one type's percentiles, select just that type (hide the rest) and these
// bands become that type's. `groups` arrives already filtered to the visible
// selection (visibleBreakdownGroups), so pooling here aggregates exactly what's shown.
// buildScatterOverlays is pure (unit-tested); drawScatterPctileOverlays is an overlay-hook
// body (afterDatasetsDraw — under the built-in tooltip, see renderTimeScatter).
/** @param {ScatterGroup[]} groups @returns {ScatterOverlay[]} */
function buildScatterOverlays(groups) {
  // Dedupe the pooled point set by row identity before computing the bands.
  // Under a Label breakdown (many-to-many) a multi-label item appears in EACH of its
  // labels' groups, so a naive flatMap would weight it once per label — over-counting it
  // in the 50/70/85/95 percentiles. The histogram already dedupes by
  // _idx (visibleBreakdownValues); the bands must read the SAME population to honour the
  // documented "same read" contract. For 'none'/'type' the groups are disjoint (no shared
  // rows) so this is a no-op; synthetic points with no `.row` (unit tests) pass through.
  const seen = new Set();
  /** @type {ScatterPoint[]} */
  const pts = [];
  groups.forEach(g => g.points.forEach(p => {
    const idx = p.row ? p.row._idx : null;
    if (idx != null) { if (seen.has(idx)) return; seen.add(idx); }
    pts.push(p);
  }));
  const ys = pts.map(p => p.y);
  const [yAgg50, yAgg70, yAgg85, yAgg95] = /** @type {[number,number,number,number]} */ (percentiles(ys, [50, 70, 85, 95]));
  return [{
    aggregate: true,
    bands: [
      { p: 50, val: yAgg50, color: pctHex(50), dash: [4, 4] },
      { p: 70, val: yAgg70, color: pctHex(70), dash: [4, 4] },
      { p: 85, val: yAgg85, color: pctHex(85), dash: [4, 4] },
      { p: 95, val: yAgg95, color: pctHex(95), dash: [4, 4] },
    ],
  }];
}

// ONE resize hook for both scatter paths. Re-reserves the gutter on a real
// size change so a resized window can't leave the build-time tier stale. Chart.js
// fires `resize` BEFORE its own re-layout consumes options.layout.padding, so the
// write needs no chart.update()/resize() call — either would be re-entrant with the
// _doResize already in flight. The payload is read FRESH per resize (never closed
// over) and keyed by a stable string, per the chartRenderPayload seam rule.
/** @param {string} id @param {ScatterPayloadKey|ScatterPanelPayloadKey|'usagePrCostScatter'} payloadKey @returns {MountPlugin} */
function scatterGutterResizePlugin(id, payloadKey) {
  return {
    id,
    resize: (chart) => {
      const p = chartRenderPayload[payloadKey];
      if (!p) return;
      chart.options.layout = { padding: scatterLayoutPadding(scatterGutterForCanvas(chart.canvas, p.overlays, p.capTier, p.unit), p.clippedCaption) };
    },
  };
}

/** @param {MountedChart} chart @param {ScatterOverlay[]} overlays @param {"rank"|undefined} capTier @param {DurationUnit|undefined} unit */
function drawScatterPctileOverlays(chart, overlays, capTier, unit) {
  const { ctx, chartArea, scales: { y } } = chart;
  const right = chartArea.right;
  const o = overlays[0];   // always the single pooled aggregate overlay
  ctx.save();
  ctx.font = SCATTER_LABEL_FONT;   // semibold: same annotation weight as every percentile label
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const tier = scatterTierForChart(chart, overlays, ctx, capTier, unit);
  // Pooled 50/70/85/95 band lines + value labels at the line height (right gutter) — the
  // same read as "breakdown by none", in every mode. No per-type legend: select a single
  // type to make these bands that type's.
  const drawn = o.bands.map(b => {
    if (b.val == null || isNaN(b.val)) return null;
    // A band above the ceiling is pinned at the top edge, like the clipped dots.
    const yPos = b.beyond ? chartArea.top : y.getPixelForValue(b.val);
    if (yPos < chartArea.top || yPos > chartArea.bottom) return null;
    return { ...b, yPos };
  }).filter(/** @returns {b is ScatterBand & {yPos: number}} */ b => Boolean(b));
  drawn.sort((a, b) => b.yPos - a.yPos);   // bottom of the chart first (lowest value)
  drawn.forEach(b => {
    ctx.strokeStyle = b.color;
    ctx.setLineDash(b.dash);
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(chartArea.left, b.yPos); ctx.lineTo(right, b.yPos); ctx.stroke();
    ctx.setLineDash([]);
  });
  // 'none' tier: band lines only, no label.
  if (tier !== 'none') {
    // Lines stay at their true height; only labels move. Close lines share one label block, and the
    // bands above the ceiling, all pinned to the top edge, share one too.
    const groups = groupCloseBands(drawn.filter(b => !b.beyond), b => b.yPos);
    const beyond = drawn.filter(b => b.beyond);
    if (beyond.length) groups.push(beyond);
    const blocks = groups.map(g => ({
      rows: pctileGroupRows(g, unit, tier),
      y: (g[0].yPos + g[g.length - 1].yPos) / 2,
      p: Math.max(...g.map(b => b.p)),
    }));
    // Walk bottom-up, lifting each block until its rows clear the block below, then shift the
    // whole stack down so its top row stays inside the plot area.
    for (let i = 1; i < blocks.length; i++) {
      blocks[i].y = Math.min(blocks[i].y, blocks[i - 1].y - (blocks[i - 1].rows.length + blocks[i].rows.length) * PCTILE_LABEL_ROW / 2);
    }
    const overshoot = chartArea.top - Math.min(...blocks.map(k => k.y - (k.rows.length - 1) * PCTILE_LABEL_ROW / 2));
    if (overshoot > 0) blocks.forEach(k => { k.y += overshoot; });
    blocks.forEach(k => {
      ctx.fillStyle = pctText(k.p);
      k.rows.forEach((row, r) => {
        ctx.fillText(row, right + SCATTER_GUTTER_GAP, k.y + (r - (k.rows.length - 1) / 2) * PCTILE_LABEL_ROW);
      });
    });
  }
  ctx.restore();
}

// Flags each band above the plotted ceiling so the drawer pins it at the top edge and
// labels it beyond the axis. Display only: every band value stays the uncapped one.
/** @param {ScatterOverlay[]} overlays @param {number} ceiling @returns {ScatterOverlay[]} */
function capScatterOverlays(overlays, ceiling) {
  return overlays.map(o => ({ ...o, bands: o.bands.map(b => ({ ...b, beyond: b.val > ceiling })) }));
}

// Destroys every mounted small-multiples panel chart for `name` (state.charts
// keys `${name}::<groupKey>`) — the split-mode counterpart to destroyChart(name)
// for the single-canvas path. Per-key destroyChart so each straggler + its
// card's copy button are cleaned up the SAME way a single-chart teardown is.
/** @param {ScatterPayloadKey} name */
function destroyScatterPanels(name) {
  const prefix = `${name}::`;
  Object.keys(state.charts).filter(k => k.startsWith(prefix)).forEach(k => {
    destroyChart(k);
    // Panel keys are user-data-driven (breakdown group labels), so their payload
    // entries must not accumulate across lens switches the way the fixed
    // single-chart keys harmlessly do.
    delete chartRenderPayload[/** @type {ScatterPanelPayloadKey} */ (k)];
  });
}

// The empty branch of both scatters. A split grid keeps its panel canvases: only
// their charts go, so the same panels rebuild when the groups return.
/** @param {ScatterPayloadKey} name @param {ChartEmptyMessage} msg */
function renderScatterEmpty(name, msg) {
  destroyScatterPanels(name);
  renderEmpty(name, document.querySelector(`#${name}Host canvas`), msg);
}

// Restores the plain `#<name>` canvas inside `#<name>Host` when a PRIOR
// small-multiples split (renderScatterSmallMultiples) replaced it with a grid.
// On the common unsplit path it only refreshes the existing canvas's label,
// so this is cheap to call defensively before every single-canvas build.
// `ariaLabel` must match the static markup string exactly (each caller passes
// it via opts.ariaLabel) so a restore never regresses the a11y text; it is
// re-set on every build because the Cycle label names the refresh's unit.
/** @param {ScatterPayloadKey} name @param {string} ariaLabel */
function ensureSingleScatterCanvas(name, ariaLabel) {
  const existing = /** @type {HTMLCanvasElement|null} */ (document.getElementById(name));
  if (existing) {
    existing.setAttribute('aria-label', ariaLabel);
    return existing;
  }
  const host = document.getElementById(`${name}Host`);
  if (!host) return null;   // shouldn't happen — the host is static shell markup
  destroyScatterPanels(name);
  host.innerHTML = '';
  delete host.dataset.smKeys;
  const canvas = document.createElement('canvas');
  canvas.id = name;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', ariaLabel);
  host.appendChild(canvas);
  return canvas;
}

// Overlay-hook body for a small-multiples panel and an hours-mode combined
// canvas: discloses points clamped to the ceiling rather than
// hiding them. Each `_clipped` point (its plotted .y already sits AT the ceiling)
// gets a hollow chevron at the top edge, and when any point is clipped a muted
// caption says so (the muted `chartDefaults.color` grey): the combined canvas passes its own `clippedCaption`, drawn in the band
// above the plot; a panel reads "+N beyond scale" at its top-right. Reads `payload` fresh every draw, never a
// build-time closure — the same rule every other inline plugin here follows.
/** @param {MountedChart<ScatterPoint>} chart @param {ScatterRenderPayload|undefined} payload */
function drawScatterClippedMarkers(chart, payload) {
  if (!payload) return;
  const { ctx, chartArea } = chart;
  ctx.save();
  ctx.strokeStyle = chartDefaults.color;
  ctx.lineWidth = 1.5;
  chart.data.datasets.forEach((ds, di) => {
    const meta = chart.getDatasetMeta(di);
    ds.data.forEach((p, i) => {
      if (!p || !p._clipped) return;
      const el = meta.data[i];
      if (!el) return;
      const cy = chartArea.top + 5;
      ctx.beginPath();
      ctx.moveTo(el.x - 4, cy + 4);
      ctx.lineTo(el.x, cy);
      ctx.lineTo(el.x + 4, cy + 4);
      ctx.stroke();
    });
  });
  ctx.font = "9px 'JetBrains Mono', monospace";
  ctx.fillStyle = chartDefaults.color;
  if (payload.clippedCaption) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(payload.clippedCaption, chartArea.left, chartArea.top - SCATTER_CAPTION_DOT_CLEARANCE);
  } else if (typeof payload.clippedCount === 'number' && payload.clippedCount > 0) {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(`+${payload.clippedCount} beyond scale`, chartArea.right, chartArea.top + 2);
  }
  ctx.restore();
}

// Small-multiples split: one canvas per visible breakdown
// group, sharing ONE y-axis capped at the pooled P98 (sharedScatterCap) so a
// single outlier group cannot crush every other panel's dots. `host` is
// `#<name>Host` (the stable wrapper — never `#<name>` itself, which does not
// exist while split). The pooled percentile bands (buildScatterOverlays,
// flagged beyond the hours-mode ceiling — opts.ceiling, see
// capScatterOverlays) are computed ONCE over every visible group and drawn
// identically on every panel — never per-group percentiles, matching the
// single-canvas card's existing "one pooled read" contract.
/** @param {ScatterPayloadKey} name @param {HTMLElement} host @param {ScatterGroup[]} groups @param {ScatterRenderOptions} opts */
function renderScatterSmallMultiples(name, host, groups, opts) {
  destroyChart(name);   // the single chart must not survive into split mode
  // Layout note: the grown full-width slot the split needs is pure CSS —
  // `:has(.sm-grid)` rules in 05c-charts.css key off the grid this function builds,
  // so there is no layout class to add here or remove on restore.

  // Grid lifecycle: rebuild the host's markup ONLY when the ordered set of
  // visible group keys changed since the last render — otherwise reuse the
  // live canvases so each panel's chart morphs (upsertChart) instead of
  // snapping. JSON-encoded, not a plain join: a group key is arbitrary user
  // text (a Jira label), so any fixed-character separator risks a false
  // "unchanged" collision (e.g. keys ['a,b'] vs ['a','b']).
  const signature = JSON.stringify(groups.map(g => g.key));
  if (host.dataset.smKeys !== signature) {
    destroyScatterPanels(name);   // the PREVIOUS grid's panels (possibly different keys) — never leak
    host.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'sm-grid';
    // Balanced rows from the group count — ceil(sqrt(n)): 6 groups -> 3x2, 9 -> 3x3.
    // The reuse path above keeps this var because the element persists; any count
    // change forces a rebuild via the key signature, so it's always current.
    grid.style.setProperty('--sm-cols', String(Math.ceil(Math.sqrt(groups.length))));
    groups.forEach((g, i) => {
      const panel = document.createElement('div');
      panel.className = 'sm-panel';
      const title = document.createElement('div');
      title.className = 'sm-panel-title';
      title.textContent = g.label;
      const canvas = document.createElement('canvas');
      canvas.id = `${name}-sm-${i}`;
      // Each panel is its own image to assistive tech, named for its group —
      // the combined canvas carries role="img" + a label, panels must too.
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('data-export-exclude', '');   // per-panel PNG export isn't supported yet
      panel.appendChild(title);
      panel.appendChild(canvas);
      grid.appendChild(panel);
    });
    host.appendChild(grid);
    host.dataset.smKeys = signature;
  }

  // Hours mode caps the shared axis at the one-day ceiling too, whichever is lower.
  const { cap: p98Cap } = /** @type {{cap: number}} */ (sharedScatterCap(groups));
  const cap = typeof opts.ceiling === 'number' ? Math.min(p98Cap, opts.ceiling) : p98Cap;
  // Pooled cluster-merge span — across every visible group, matching the SHARED
  // y-axis these panels draw on. Folded per group (clusterYSpan is a pure max)
  // instead of flatMap so no throwaway concatenated array is built per render.
  const ySpan = groups.reduce((m, g) => Math.max(m, clusterYSpan(g.points)), 0);
  const overlays = typeof opts.ceiling === 'number' ? capScatterOverlays(buildScatterOverlays(groups), cap) : buildScatterOverlays(groups);
  const visiblePercentiles = pooledVisiblePercentiles(overlays);

  groups.forEach((g, i) => {
    const canvas = /** @type {HTMLCanvasElement|null} */ (document.getElementById(`${name}-sm-${i}`));
    if (!canvas) return;   // defensive — grid/groups desync should never happen
    // Named on every render, not only at rebuild: a reused grid follows a unit change.
    canvas.setAttribute('aria-label', `${g.label} · ${opts.ariaLabel}`);
    const panelName = /** @type {const} */ (`${name}::${g.key}`);
    // Dots merge by where they are drawn, capped values included; dots with an item
    // beyond the cap come back pinned to it. Every dot carries its true value on
    // `_rawY` for the tooltip/click-through (scatterTooltipLabel /
    // makeScatterPointClick) and `_clipped` for the disclosure marker below.
    const clustered = clusterUnderCap(g.points, ySpan, cap)
      .map(pt => (pt._clipped ? pt : { ...pt, _rawY: pt.y, _clipped: false }));
    // Disclosure count = raw ITEMS beyond the cap (mirrors the dataset label's
    // "(N)" convention — the item count, not the dot count a cluster collapses to).
    const clippedCount = g.points.filter(p => pointClipped(p, cap)).length;
    chartRenderPayload[panelName] = { overlays, clippedCount, capTier: 'rank', unit: opts.unit };
    // Panels cap at the 'rank' tier, never 'full'. canvas.parentElement
    // (the .sm-panel) is layout-valid here because the grid is appended to the DOM
    // before this loop.
    const gutter = scatterGutterForCanvas(canvas, overlays, 'rank', opts.unit);
    upsertChart(panelName, canvas, {
      type: 'scatter',
      data: {
        datasets: [{
          label: `${g.label} (${g.points.length})`,
          data: clustered,
          backgroundColor: splitDotFill(g),
          borderColor: g.color,
          ...scatterClusterRadii(true),
          pointStyle: g.shape || 'circle',
          __group: g,
        }]
      },
      options: scatterBaseOptions(opts, visiblePercentiles, { yMax: cap, gutter, ySpan: cap }),
      plugins: [{
        id: `${opts.idPrefix}SmPctileLines${i}`,
        afterDatasetsDraw: (chart) => {
          // The renderer writes this entry before mounting; a compatible morph keeps its key.
          const payload = /** @type {NonNullable<typeof chartRenderPayload[typeof panelName]>} */ (chartRenderPayload[panelName]);
          drawScatterPctileOverlays(chart, payload.overlays, payload.capTier, payload.unit);
        },
      }, {
        id: `${opts.idPrefix}SmClusterBadges${i}`,
        afterDatasetsDraw: drawScatterClusterBadges,
      }, {
        // After the bands/badges, so it draws over them: the same "last wins"
        // ordering the single-canvas path uses for its badges.
        id: `${opts.idPrefix}SmClippedMarkers${i}`,
        afterDatasetsDraw: (chart) => drawScatterClippedMarkers(chart, chartRenderPayload[panelName]),
      },
      scatterGutterResizePlugin(`${opts.idPrefix}SmGutterResize${i}`, panelName),
      coachHighlightPlugin(name)]
    });
  });
}

// Shared orchestration for the time scatters. `groups` arrives
// pre-built (buildVisibleScatterGroups for Lead and Cycle). `name` is the registry key = canvas id
// = chartRenderPayload key. `opts` = { emptyMsg, yTitle, tooltipSuffix,
// clickContext, idPrefix, ariaLabel, unit, ceiling, xTitle, nouns } — everything that legitimately
// differs between the cards (`ceiling`, in days, is set in hours mode). `clickContext`, `xTitle`
// and `nouns` are optional: without them a dot opens nothing, the x-axis reads 'Resolved date'
// and the counts name items.
//
// DELTA 1: the groups-empty guard lives HERE, not per-caller, so neither
// scatter can run buildScatterOverlays([]) and paint fabricated "Nth · 0.0d"
// bands on a blank canvas. It is reached by an empty Cycle Time series; the
// breakdown lens cannot empty the groups itself (the chip handler keeps the last
// group, visibleBreakdownGroups falls back to all).
//
// three-way branch. 0 groups → empty (no silent blank charts). >1 group
// AND state.scatterSplitView === 'split' → the small-multiples grid (one
// canvas per group, shared y-cap) — driven by the header Combined|Split toggle
// (syncScatterViewToggle above keeps it honest). Otherwise (0 or 1
// group, or >1 group in the 'combined' default) → the single canvas below,
// which goes multi-dataset once isSplit (>1 group) is true — the
// overplotted view. A prior split render may have replaced
// `#<name>` with a grid, so ensureSingleScatterCanvas restores it first.
/** @param {ScatterPayloadKey} name @param {ScatterGroup[]} groups @param {ScatterRenderOptions} opts */
function renderTimeScatter(name, groups, opts) {
  syncScatterViewToggle(name, groups.length);
  if (groups.length === 0) {
    // No silent empty charts / no fabricated stats: with no visible points,
    // buildScatterOverlays([]) → percentiles([]) returns four zero-valued bands
    // that survive drawScatterPctileOverlays' null/NaN filter and would paint
    // "Nth · 0.0d" labels onto a blank canvas. renderScatterEmpty destroys the
    // single chart and any split panels and keeps their canvases.
    renderScatterEmpty(name, opts.emptyMsg);
    return;
  }
  if (groups.length > 1 && state.scatterSplitView === 'split') {
    renderScatterSmallMultiples(name, /** @type {HTMLElement} */ (document.getElementById(`${name}Host`)), groups, opts);
    return;
  }
  // Hours-mode ceiling (opts.ceiling, days): applied only when some item is
  // beyond it, pinning those dots at the top and saying so in the caption and aria text.
  const beyond = scatterItemsBeyond(groups, opts.ceiling);
  const yMax = beyond.length ? opts.ceiling : undefined;
  const n = beyond.length;
  const overlays = yMax ? capScatterOverlays(buildScatterOverlays(groups), yMax) : buildScatterOverlays(groups);
  const bandsBeyond = overlays[0].bands.filter(b => b.beyond)
    .map(b => ` The ${b.p}th percentile, ${fmtDuration(b.val, 'days')} days, is beyond the axis.`).join('');
  const nouns = opts.nouns || ITEM_NOUNS;
  const ariaLabel = n ? `${opts.ariaLabel} ${n} ${n === 1 ? nouns.one : nouns.many} beyond the axis ${n === 1 ? 'is' : 'are'} pinned at the top and still count in every percentile.${bandsBeyond}` : opts.ariaLabel;
  const clippedCaption = n ? `+${n} beyond the axis, up to ${fmtDuration(Math.max(...beyond.map(p => p.y)), 'days')} days` : '';

  // The canvas is resolved HERE (restored if a prior split replaced it with the
  // grid) — callers pass no ctx; #<name> legitimately doesn't exist while split.
  const ctx = /** @type {HTMLCanvasElement} */ (ensureSingleScatterCanvas(name, ariaLabel));

  // ONE source for the pooled percentiles (see pooledVisiblePercentiles): under an
  // active type filter — or with chips hidden — the click ranking and the drawn
  // bands would diverge; selecting a single type makes both "vs that type".
  const visiblePercentiles = pooledVisiblePercentiles(overlays);

  // isSplit controls only the DOTS: 2+ visible groups → colour/shape-split datasets; a
  // single group (breakdown 'none', one issue type, or all-but-one hidden) → one accent
  // dataset, the 'none' look. The percentile BANDS always POOL over the visible
  // selection (see buildScatterOverlays).
  const isSplit = groups.length > 1;

  // Cluster threshold span (clusterYSpan). Clustering happens AFTER buildScatterOverlays
  // above — the bands/percentiles always read the raw unclustered points. The span
  // is this scatter's OWN visible points (pooled across every visible group), matching
  // its independent auto-fit y-axis (no shared Lead/Cycle ceiling any more). Folded per
  // group (clusterYSpan is a pure max) — no throwaway concatenated array per render.
  const ySpan = groups.reduce((m, g) => Math.max(m, clusterYSpan(g.points)), 0);

  // Per-dataset onClick uses the dataset index + element index to recover the
  // point from the group's points array. Each dataset's data is the group's
  // points collapsed into co-located clusters (clusterScatterPoints) — per
  // group, never across groups, so the colour/shape split stays honest. The
  // (N) label keeps the raw ITEM count, not the dot count.
  // Under the ceiling the cluster span is the capped axis, so merging tracks what is drawn.
  const plottedSpan = yMax || ySpan;
  const datasets = groups.map(g => ({
    label: `${g.label} (${g.points.length})`,
    data: clusterUnderCap(g.points, plottedSpan, yMax),
    backgroundColor: isSplit ? splitDotFill(g) : chartAccentRgba(0.6),
    borderColor: g.color,
    // Scriptable: multi-item cluster dots grow with count (shared between charts).
    ...scatterClusterRadii(isSplit),
    // Per-group shape so split groups are distinguishable without relying on colour
    // (CVD-safe). Single aggregate group stays a circle. Matches the legend glyph.
    pointStyle: isSplit ? (g.shape || 'circle') : 'circle',
    // Cache the group reference on the dataset for the click handler.
    __group: g,
  }));

  // The combined duration scatter omits capTier so labels can use the available gutter.
  const gutter = scatterGutterForCanvas(ctx, overlays, undefined, opts.unit);
  mountCombinedTimeScatter(name, ctx, datasets,
    scatterBaseOptions(opts, visiblePercentiles, { gutter, ySpan: plottedSpan, yMax, caption: clippedCaption }),
    opts.idPrefix, { overlays, unit: opts.unit, clippedCaption }, [{
      // Same-hook plugins run in registration order. Cluster counts paint over the bands.
      id: `${opts.idPrefix}ClusterBadges`,
      afterDatasetsDraw: drawScatterClusterBadges,
    }, {
      id: `${opts.idPrefix}ClippedMarkers`,
      afterDatasetsDraw: (chart) => drawScatterClippedMarkers(chart, chartRenderPayload[name]),
    }, scatterGutterResizePlugin(`${opts.idPrefix}GutterResize`, name), coachHighlightPlugin(name)]);
}

// Read overlays per draw so the original inline plugin also sees a morph's new payload.
/**
 * @template T
 * @template {ScatterPayloadKey|'usagePrCostScatter'} K
 * @param {K} name @param {HTMLCanvasElement} canvas @param {MountDataset<T>[]} datasets
 * @param {MountOptions} options @param {string} idPrefix
 * @param {NonNullable<ChartRenderPayload[K]>} payload @param {MountPlugin<T>[]} extraPlugins
 */
function mountCombinedTimeScatter(name, canvas, datasets, options, idPrefix, payload, extraPlugins) {
  chartRenderPayload[name] = payload;
  return upsertChart(name, canvas, {
    type: 'scatter',
    data: { datasets },
    options,
    plugins: [{
      id: `${idPrefix}PercentileLines`,
      // Chart.js paints its tooltip above lines drawn in afterDatasetsDraw.
      afterDatasetsDraw: (chart) => {
        const { overlays, capTier, unit } = /** @type {NonNullable<ChartRenderPayload[K]>} */ (chartRenderPayload[name]);
        drawScatterPctileOverlays(chart, overlays, capTier, unit);
      },
    }, ...extraPlugins],
  });
}

// Shared orchestration for the duration histograms. `values` arrives
// pre-pooled (for Lead and Cycle, visibleBreakdownValues, filtered to non-null/non-negative — the
// same selection the scatter's dashed bands read), expressed in `opts.unit`
// ('days' by default; hours mode passes hours pre-scaled with `opts.binRange`).
// `opts.countTitle` and `opts.countLabel` name what a bar counts, 'Number of items' and
// 'Items' unless given.
//
// DELTA 2: both histograms share the tooltip mode:'index'/
// intersect:false block.
/** @param {HistogramPayloadKey} name @param {HTMLCanvasElement} ctx @param {readonly number[]} values @param {HistogramRenderOptions} opts */
function renderTimeHist(name, ctx, values, opts) {
  if (values.length === 0) {
    if (opts.takeawayId) renderDiagnosticTakeaway(opts.takeawayId, null);
    renderEmpty(name, ctx, opts.emptyMsg);
    return;
  }

  // Adaptive binning anchored to ~P98 with an "Nth+" overflow (see
  // computeAdaptiveHistogram). Bins are labelled by their lower bound (0, binSize,
  // 2·binSize, …); the axis title supplies the unit. Falls back to 1-day bins to ~30
  // when the data fits, so the common case is unchanged.
  const unit = opts.unit || 'days';
  const { binSize, visibleMax, numVisibleBins, bins, labels } = computeAdaptiveHistogram(values, undefined, opts.binRange);
  if (unit === 'hours') labels[numVisibleBins] = `${visibleMax}h+`;

  // Percentiles over the pooled (visible-selection) values — drive the dashed
  // marker lines (the bars themselves are a neutral count, not band-coloured).
  const [p50, p70, p85, p95] = /** @type {[number,number,number,number]} */ (percentiles(values, [50, 70, 85, 95]));
  if (opts.ariaLabel) ctx.setAttribute('aria-label', opts.ariaLabel);

  // Single bar dataset in the neutral count-bar blue (matching Throughput / MC). The
  // bars show HOW MANY items fall in each bucket — not a percentile grade — so colour
  // isn't double-encoded against the x-axis and doesn't cross-talk with the scatter's
  // categorical dot colours. The percentile read (50/70/85/95) lives ONLY in the dashed
  // marker lines drawn below. (No per-band traffic-light fill and no Weibull curve overlay —
  // RESEARCH-monte-carlo.md §5.3.) The breakdown lens scopes WHICH items are pooled
  // (via `values`), not the colouring; per-type comparison lives in the scatter
  // (coloured dots), not here.
  const datasets = [{
    type: 'bar',
    label: opts.countLabel || 'Items',
    data: bins,
    backgroundColor: chartAccentRgba(0.75),
    borderColor: chartAccentHex(),
    borderWidth: 1,
    borderRadius: 2,
  }];

  // Marker payload for the inline plugin below (morph-safe — see aging/scatter).
  chartRenderPayload[name] = { p50, p70, p85, p95, binSize, visibleMax, numVisibleBins, unitSuffix: unit[0], overflowLabel: labels[numVisibleBins] };
  if (opts.takeawayId) {
    renderDiagnosticTakeaway(opts.takeawayId, {
      value: `${fmtDuration(unit === 'hours' ? p85 / 24 : p85, unit)} ${unit}`,
      description: opts.takeawayDescription,
    });
  }
  upsertChart(name, ctx, {
    data: {
      labels: labels,
      datasets: datasets
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      // Top padding reserves space for the percentile labels drawn above the bars.
      layout: { padding: { top: HIST_LABEL_TOP_PADDING } },
      plugins: {
        // Shared HTML legend (renderLeadTimeLegend/renderCycleTimeLegend) handles
        // the chip row above the canvas; the in-canvas Chart.js legend stays off.
        legend: { display: false },
        tooltip: { mode: 'index', intersect: false },
      },
      scales: {
        x: { title: { display: true, text: opts.xTitle, color: chartDefaults.color, font: { size: 11 } }, grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true } },
        y: { beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: opts.countTitle || 'Number of items', color: chartDefaults.color, font: { size: 11 } }, grid: { color: chartDefaults.grid } }
      }
    },
    plugins: [{
      id: `${name}PercentileLines`,
      // Shared between the two cards' hists — see drawHistPercentileLines
      // (this checked payload module).
      afterDraw: (chart) => drawHistPercentileLines(chart, name),
    }]
  });
}

// Shared afterDraw for the Lead + Cycle histogram percentile-line overlays: dashed
// 50th/70th/85th/95th markers plus collision-avoiding labels (assignClearRows above).
// Markers drawn too close to tell apart (groupCloseBands) share one label naming their
// value range above their rank span; every line keeps its own position and colour.
// The two histograms are otherwise identical (same adaptive binning, same marker
// shape) — one function serves both, keyed by `payloadKey` so each histogram still reads its OWN
// chartRenderPayload entry at draw time (never a build-time closure — the
// upsertChart afterDraw contract).
/** @param {MountedChart} chart @param {HistogramPayloadKey} payloadKey */
function drawHistPercentileLines(chart, payloadKey) {
  const payload = chartRenderPayload[payloadKey];
  if (payload?.p50 == null) return;
  const { p50, p70, p85, p95, binSize, visibleMax, numVisibleBins, unitSuffix, overflowLabel } = payload;
  const { ctx, chartArea: { top, bottom }, scales: { x } } = chart;
  ctx.save();
  ctx.textBaseline = 'alphabetic';
  const markers = [
    { val: p50, color: pctHex(50), rank: 50 },
    { val: p70, color: pctHex(70), rank: 70 },
    { val: p85, color: pctHex(85), rank: 85 },
    { val: p95, color: pctHex(95), rank: 95 },
  ].map(m => {
    const inOverflow = m.val >= visibleMax;
    // In hours mode a marker beyond the one-day ceiling reads days, as the scatter does.
    const value = unitSuffix === 'h' && m.val > HOURS_BELOW_DAYS * 24 ? `${(m.val / 24).toFixed(1)}d`
      : unitSuffix === 'h' ? `${fmtDuration(m.val / 24, 'hours')}h` : `${m.val.toFixed(1)}${unitSuffix}`;
    return { ...m, value, inOverflow };
  });
  const positions = markers.map(m => {
    const binIdx = m.inOverflow ? numVisibleBins : Math.min(numVisibleBins - 1, Math.max(0, Math.floor(m.val / binSize)));
    return { ...m, xPos: x.getPixelForValue(binIdx) };
  }).filter(p => p.xPos >= chart.chartArea.left && p.xPos <= chart.chartArea.right);
  const overflow = positions.filter(p => p.inOverflow);
  const groups = groupCloseBands(positions.filter(p => !p.inOverflow), p => p.xPos);
  if (overflow.length) groups.push(overflow);
  const valueFont = "11px 'Inter Tight', sans-serif";
  const rankFont = "10px 'JetBrains Mono', monospace";
  const labels = groups.map(members => {
    const lo = members[0], hi = members[members.length - 1];
    const valueText = pctileRangeText(lo.value, hi.value) + (hi.inOverflow ? ` (in ${overflowLabel})` : '');
    const rankText = lo.rank === hi.rank ? `${hi.rank}%` : `${lo.rank}–${hi.rank}%`;
    ctx.font = valueFont;
    const valueWidth = ctx.measureText(valueText).width;
    ctx.font = rankFont;
    const width = Math.max(valueWidth, ctx.measureText(rankText).width);
    const x = (lo.xPos + hi.xPos) / 2;
    // The overflow label is right-aligned just past its line; the others are centred and kept on the canvas.
    const textX = hi.inOverflow ? x + 4 : Math.min(Math.max(x, width / 2), chart.width - width / 2);
    const inkLeft = hi.inOverflow ? textX - width : textX - width / 2;
    return { members, valueText, rankText, rank: hi.rank, align: hi.inOverflow ? /** @type {const} */ ('right') : /** @type {const} */ ('center'), x, textX, inkLeft, inkRight: inkLeft + width };
  });
  const labelRows = assignClearRows(labels, (a, b) => Math.abs(a.x - b.x) < HIST_LABEL_MIN_SEP
    || (a.inkLeft < b.inkRight + HIST_LABEL_INK_GAP && b.inkLeft < a.inkRight + HIST_LABEL_INK_GAP));
  labels.forEach((label, i) => {
    const row = labelRows[i];
    const dayY = top - HIST_LABEL_DAY_OFFSET + (row * HIST_LABEL_ROW_PITCH);
    const percentageY = top - HIST_LABEL_PERCENT_OFFSET + (row * HIST_LABEL_ROW_PITCH);
    ctx.textAlign = label.align;
    ctx.fillStyle = chartTheme.text;
    ctx.font = valueFont;
    ctx.fillText(label.valueText, label.textX, dayY);
    ctx.fillStyle = pctText(label.rank);
    ctx.font = rankFont;
    ctx.fillText(label.rankText, label.textX, percentageY);

    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1.5;
    label.members.forEach(p => {
      ctx.strokeStyle = p.color;
      ctx.beginPath();
      ctx.moveTo(p.xPos, percentageY + HIST_LABEL_LINE_GAP);
      ctx.lineTo(p.xPos, bottom);
      ctx.stroke();
    });
  });
  ctx.setLineDash([]);
  ctx.restore();
}

/** @param {MCDistributionPayloadKey} canvasId @param {readonly number[]} samples @param {readonly MCDistributionMarker[]} percentileMarkers @param {string} xLabel @param {string} yLabel @param {string} title @param {"left"|"right"} safeSide */
function renderMCDistribution(canvasId, samples, percentileMarkers, xLabel, yLabel, title, safeSide) {
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById(canvasId));
  if (!ctx || !samples || samples.length === 0) { destroyChart(canvasId); return; }

  // Bin the samples. We clip the x-axis at the 0.5th/99.5th percentile rather
  // than absolute min/max so a handful of unlucky outlier simulations can't
  // stretch it. The clipped tail still shows up — it gets clamped into the edge
  // bins instead of dominating the visible range — and at 0.5% a side the
  // clamped mass stays visually negligible (a 1% trim would pile enough into the
  // outermost bars to read as fake end-modes). This keeps successive reruns of
  // the same simulation looking stable even though MC noise affects extremes.
  // Both callers feed integer-SCALED data (how-many: whole item counts; when:
  // days, with a fractional interpolation on the final partial day). The bins
  // must be integer-width AND integer-aligned: a fractional width (or an
  // unaligned origin like min=4.86) puts one integer-cluster in some bins and
  // two in others, rendering a sawtooth that reads as a wild distribution when
  // the data is a smooth bell.
  const sorted = samples.slice().sort((a, b) => a - b);
  const min = Math.floor(sorted[Math.floor(sorted.length * 0.005)]);
  const max = Math.ceil(sorted[Math.floor(sorted.length * 0.995)]);
  const range = max - min || 1;
  const targetBins = 30;
  const binSize = Math.max(1, Math.ceil(range / targetBins));

  const numBins = Math.ceil(range / binSize) + 1;
  /** @type {number[]} */
  const bins = new Array(numBins).fill(0);
  samples.forEach(v => {
    // Clamp samples outside the displayed range into the edge bins so the
    // tail mass is preserved visually.
    const clamped = Math.max(min, Math.min(max, v));
    const i = Math.min(numBins - 1, Math.max(0, Math.floor((clamped - min) / binSize)));
    bins[i]++;
  });
  const labels = bins.map((_, i) => (min + i * binSize).toFixed(0));

  // (There is no Weibull curve overlay — RESEARCH-monte-carlo.md §5.3. The
  // how-many totals are near-normal sums anyway, so the family is wrong here;
  // the bars + percentile lines ARE the chart.)
  // Render payload for the inline plugin below (morph-safe — a what-if pace or
  // scope change morphs the live chart, and the markers/title must track THIS
  // render, not the build-time closure).
  chartRenderPayload[canvasId] = { percentileMarkers, title, min, binSize, numBins, safeSide };
  upsertChart(canvasId, ctx, {
    data: {
      labels: labels,
      datasets: [
        {
          type: 'bar',
          label: 'Simulations',
          data: bins,
          backgroundColor: chartAccentRgba(0.65),
          borderColor: chartAccentHex(),
          borderWidth: 1,
          borderRadius: 1,
        },
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      layout: { padding: { top: 50 } },
      plugins: {
        legend: { display: false },
        title: { display: false },
      },
      scales: {
        x: { title: { display: true, text: xLabel, color: chartDefaults.color, font: { size: 10 } }, grid: { display: false }, ticks: { font: { size: 9 }, maxRotation: 0, autoSkipPadding: 20, padding: 20 } },
        y: { beginAtZero: true, title: { display: true, text: yLabel, color: chartDefaults.color, font: { size: 10 } }, grid: { color: chartDefaults.grid }, ticks: { font: { size: 9 } } }
      }
    },
    plugins: [{
      id: 'mcPercentileLines',
      afterDraw: (chart) => {
        // Morph-safe payload read (see chartRenderPayload).
        const payload = chartRenderPayload[canvasId];
        if (!payload?.percentileMarkers) return;
        const { percentileMarkers, title, min, binSize, numBins, safeSide } = payload;
        const { ctx, chartArea: { top, bottom }, scales: { x } } = chart;
        ctx.save();

        // Render chart title at the very top of the padding band
        ctx.font = "11px 'Inter Tight', sans-serif";
        ctx.fillStyle = chartDefaults.color;
        ctx.textAlign = 'center';
        const chartCentre = (chart.chartArea.left + chart.chartArea.right) / 2;
        ctx.fillText(title, chartCentre, top - 36);

        // Percentile labels and lines
        // 600 11px: percentile labels are load-bearing annotations (the answer
        // ladder), not metadata — 10px regular sat under both the house 11px
        // metadata floor and the ~12px dataviz floor (Datawrapper/RSS);
        // semibold is the standard annotation-readability lever at small sizes.
        ctx.font = "600 11px 'JetBrains Mono', monospace";
        const positions = percentileMarkers.map(m => {
          const binIdx = Math.min(numBins - 1, Math.max(0, Math.floor((m.val - min) / binSize)));
          return { ...m, xPos: x.getPixelForValue(binIdx) };
        }).filter(p => p.xPos >= chart.chartArea.left && p.xPos <= chart.chartArea.right);

        // Fill the P70–P95 zone: the COMMITMENT WINDOW — the range of
        // defensible quotes (aggressive 70 · canonical 85 · conservative 95),
        // deliberately EXCLUDING the 50% coin flip. Markers are matched by pct (NOT colour — the
        // colour↔percentile mapping is confidence-keyed and theme-tuned, so
        // it is not a stable key). Exposed on the canvas element so tests can
        // assert the fill was drawn without pixel inspection.
        const p70pos = positions.find(p => p.pct === 70);
        const p95pos = positions.find(p => p.pct === 95);
        if (p70pos && p95pos) {
          const fillLeft = Math.min(p70pos.xPos, p95pos.xPos);
          const fillRight = Math.max(p70pos.xPos, p95pos.xPos);
          const isLight = effectiveTheme() === 'light';
          // FADE fill:
          // one hue — the 95-rung safe colour (mcConfColor(95) = the p50 rung)
          // — alpha-ramped from a whisper at the 70 edge to deepest exactly at
          // the safest quote, so the fill converges on the 95% marker. Opacity
          // (not hue) carries the direction: the markers already name the
          // rungs in colour, so the fill's job is emphasis (fan-chart
          // convention: hue = confidence, opacity = emphasis). Orients off the
          // actual marker positions, so it is correct on both the how-many
          // chart (95 left of 70) and the when chart (95 right of 70).
          const stops = isLight
            ? [pctRgba(50, '0.05'), pctRgba(50, '0.40')]
            : [pctRgba(50, '0.03'), pctRgba(50, '0.28')];
          const fill = ctx.createLinearGradient(p70pos.xPos, 0, p95pos.xPos, 0);
          fill.addColorStop(0, stops[0]);
          fill.addColorStop(1, stops[1]);
          ctx.fillStyle = fill;
          ctx.fillRect(fillLeft, top, fillRight - fillLeft, bottom - top);
          // stops exposed (gradient objects are opaque) so tests can assert the
          // per-theme tuning without pixel inspection.
          chart.canvas.__mcConfFill = { left: fillLeft, right: fillRight, fill, stops };
        }
        // Marker hook for tests: pct → drawn colour/label, no pixel inspection.
        chart.canvas.__mcMarkers = positions.map(p => ({ pct: p.pct, color: p.color, label: p.label }));

        positions.forEach(p => {
          ctx.strokeStyle = p.color;
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(p.xPos, top);
          ctx.lineTo(p.xPos, bottom);
          ctx.stroke();
        });
        ctx.setLineDash([]);

        // Labels are bare percentages (or "your date") — short, so the
        // collision-avoidance gap is small.
        const minSep = 40;
        const labelY = assignLabelRows(positions.map(p => p.xPos), minSep);
        positions.forEach((p, i) => {
          const row = labelY[i];
          ctx.fillStyle = p.pct == null ? p.color : mcConfText(p.pct);
          ctx.fillText(p.label, p.xPos, top - 18 + (row * 12));
        });

        // Zone band: the plain-language risk word each marker's label lost, moved
        // below the bars so it never crowds the dashed lines. Boundaries are the
        // ACTUAL pct markers drawn, ordered by pixel position (never by pct value —
        // the how-many chart has p95 on the LEFT/low tail, the when chart has it on
        // the RIGHT/high tail); the 'your date' marker (no pct) never participates.
        const pctPositions = positions.filter(/** @returns {p is typeof p & {pct: number}} */ p => p.pct != null).sort((a, b) => a.xPos - b.xPos);
        const zones = [];
        if (safeSide && pctPositions.length >= 1) {
          const boundaries = [chart.chartArea.left, ...pctPositions.map(p => p.xPos), chart.chartArea.right];
          for (let i = 0; i < boundaries.length - 1; i++) {
            // A zone is named by the marker that guards its safe edge: for
            // safeSide 'left' (how-many — safer = fewer items = further left)
            // that's the RIGHT boundary; for 'right' (when — safer = more days =
            // further right) that's the LEFT boundary. The zone past the last
            // named marker has no guard — it's the neutral 'hope' zone.
            const marker = safeSide === 'left' ? pctPositions[i] : pctPositions[i - 1];
            // A marker carries a percentile, so its guarded colour branch has a rank.
            const rank = marker ? MC_CONF_TO_PCT[marker.pct] : null;
            zones.push({
              word: marker ? MC_ZONE_WORDS[marker.pct] : MC_ZONE_HOPE,
              pct: marker ? marker.pct : null,
              left: boundaries[i],
              right: boundaries[i + 1],
              color: marker ? marker.color : chartTheme.neutralSoft,
              fillRgba: marker ? pctRgba(/** @type {number} */ (rank), '0.22') : chartTheme.neutralSoftRgba('0.22'),
              borderRgba: marker ? pctRgba(/** @type {number} */ (rank), '0.45') : chartTheme.neutralSoftRgba('0.45'),
            });
          }
        }
        // Test hook, mirroring __mcMarkers — set every draw, [] when there's
        // nothing to band (fewer than one pct marker present/drawn).
        chart.canvas.__mcZones = zones.map(z => ({ word: z.word, pct: z.pct, left: z.left, right: z.right, color: z.color }));

        if (zones.length) {
          const zoneTop = bottom + 2, zoneBottom = bottom + 16;
          ctx.font = "600 9px 'JetBrains Mono', monospace";
          ctx.textBaseline = 'middle';
          /** @type {{cx: number, word: string, color: string}[]} */
          const overflow = [];
          zones.forEach(z => {
            const w = z.right - z.left;
            ctx.fillStyle = z.fillRgba;
            ctx.fillRect(z.left, zoneTop, w, zoneBottom - zoneTop);
            ctx.strokeStyle = z.borderRgba;
            ctx.lineWidth = 1;
            ctx.strokeRect(z.left, zoneTop, w, zoneBottom - zoneTop);
            const cx = (z.left + z.right) / 2;
            // Words go through mcConfText — the text-safe canvas seam the
            // percentile line labels above already use (light theme swaps in
            // the text-grade darkened variants); the neutral hope zone keeps
            // the chart text grey. The zone FILL stays the raw palette.
            const wordColor = z.pct == null ? chartDefaults.color : mcConfText(z.pct);
            // If the word doesn't fit the zone (~6px slack), defer it to a
            // below-band leader-tick label instead of overflowing the fill.
            if (ctx.measureText(z.word).width + 6 <= w) {
              ctx.fillStyle = wordColor;
              ctx.fillText(z.word, cx, (zoneTop + zoneBottom) / 2);
            } else {
              overflow.push({ cx, word: z.word, color: wordColor });
            }
          });
          ctx.textBaseline = 'alphabetic';
          if (overflow.length) {
            // Separation from the widest deferred word, not a constant: two
            // adjacent narrow zones both overflowing (e.g. "coin flip" twice)
            // would overlap at a fixed 10px pitch.
            const minSep = Math.max(...overflow.map(o => ctx.measureText(o.word).width)) + 6;
            const rows = assignLabelRows(overflow.map(o => o.cx), minSep);
            overflow.forEach((o, i) => {
              const y = zoneBottom + 10 + rows[i] * 10;
              ctx.strokeStyle = o.color;
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.moveTo(o.cx, zoneBottom);
              ctx.lineTo(o.cx, y - 3);
              ctx.stroke();
              ctx.fillStyle = o.color;
              ctx.fillText(o.word, o.cx, y);
            });
          }
        }
        ctx.restore();
      }
    }]
  });
}
