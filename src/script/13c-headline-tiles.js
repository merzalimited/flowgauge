// Headline tiles: the KPI row built from the headline figures (13b-headline-figures.js),
// its layout and personalization, the details view and the hidden-tiles tray.

/** @typedef {{key: string, label: string, kpis: MetricTile[]}} KpiGroup */
// DEFAULT_LAYOUT's shape. A saved layout is checked for this shape only when read, never its entries, so the
// readers below keep their guards against malformed ones.
/** @typedef {{version: number, clusterOrder: string[], tileOrder: Record<string, string[]>, hidden: string[]}} KpiLayout */
// The headline the details view shows and the tab its Back control returns to.
/** @typedef {{tileId: string, label: string|null, returnTab: string}} HeadlineDetailSelection */

/** @param {MetricTileContext} ctx @returns {MetricTile[]} */
function buildVolumeKpis(ctx) {
  const { completed, abandoned, committedTotal, wip, wipContext, wipCaption, wipTrendCopy, dc, dcValue, dcContext, dcCaption, dcTip } = ctx;
  const deliveredPct = completed.length > 0 && abandoned > 0 ? (completed.length / committedTotal * 100).toFixed(0) : null;
  // Full WIP context compares recent time-weighted averages reconstructed from
  // transitions. The caveat distinguishes that comparison from the current count.
  const wipTrendCaveat = wipTrendCopy.context
    ? ` The trend tracks the time-weighted average WIP over recent periods (reconstructed from the status-transition timeline), which can differ from the current count above when WIP has changed sharply ${state.githubProject ? 'or the Project was read a few days ago.' : state.liveActive ? 'or the board was read a few days ago.' : 'or the export is a few days old.'}`
    : '';
  return githubRepositoryKpis('volume', [
    { id: 'delivered', label: 'Delivered items', value: completed.length, unit: '', cls: '', tip: state.githubProject ? 'Work that actually finished in the selected window: the count behind throughput and the forecast. On a GitHub Project, "finished" means the issue is closed as completed without a wontfix or invalid label, or is still open with its card in a Done column, with a completion date on record.' : 'Work that actually finished in the selected window: the count behind throughput and the forecast. "Finished" means whatever your Definition of Delivered says (set it in Filters & Settings).', coachGuide: 'delivered', coachLink: 'What counts as delivered → Coach', caption: deliveredPct != null ? `${deliveredPct}% of committed` : 'In selected window', context: deliveredPct != null ? `of ${committedTotal} committed · ${deliveredPct}%` : '' },
    { id: 'wip', label: 'Work in Progress (WIP)', value: wip, unit: '', cls: '', tip: 'Items currently in active or wait stages. Parked items in To Do-category stages are excluded. The more you have in flight, the longer each one takes (Little’s Law). When this grows, finish things before starting more.' + wipTrendCaveat, caption: wipCaption, context: [wipTrendCopy.context, wipContext].filter(Boolean).join(' · ') },
    {
      id: 'netflow',
      // User-facing label is "Net Flow" — the standard Kanban term for arrivals
      // vs departures. Internals keep the dc*/Demand-Capability naming for
      // historical continuity; it's the same arrival-rate-vs-throughput concept.
      label: 'Net Flow',
      // Headline is the throughput/arrival percentage.
      value: dcValue,
      unit: dc && dc.ratio != null ? '%' : '',
      cls: '',
      tip: dcTip,
      coachGuide: 'net-flow',
      coachLink: 'How to read Net Flow → Coach',
      caption: dcCaption,
      context: dcContext,
    },
  ]);
}

/** @param {MetricTileContext} ctx @returns {MetricTile[]} */
function buildWasteKpis(ctx) {
  const { abandoned, abandonedCaption, abandonedContext, abandonedDiag, discarded, blockedCount, blockedTip, blockedContext, blockedCaption,
          completed, reopenAvailable, reopenedItems, reopenedRate } = ctx;
  // Reopened — post-delivery rework, TRANSITION-ONLY. Built only when row.flow exists
  // (reopenAvailable); ABSENT on snapshot/[CHART] imports because there is no honest way to
  // estimate it (directional-bias trap), enforced by this null + the .filter(Boolean) below.
  let reopenedTile = null;
  if (reopenAvailable) {
    const reopenTip = 'Share of delivered items that left a Done status at least once after being completed, a form of rework (Kanban term) that often points at escaped defects or premature sign-off. Read it next to Cycle Time, which silently absorbs reopen loops as extra duration. A creeping rate is a signal to tighten your definition of done or QA gate.';
    reopenedTile = {
      id: 'reopened',
      label: 'Reopened',
      value: reopenedRate == null ? String(reopenedItems) : reopenedRate.toFixed(0),
      unit: reopenedRate == null ? '' : '%',
      // No healthy-band (no credible benchmark — judge by trend/composition, like Abandoned).
      cls: '',
      tip: reopenTip,
      coachGuide: 'reopened',
      coachLink: 'How to read Reopened work → Coach',
      caption: reopenedRate == null ? 'Too few for a rate' : `${reopenedItems} of ${completed.length} delivered`,
      context: reopenedRate == null
        ? 'raw count, too few delivered for a rate'
        : `${reopenedItems} of ${completed.length} delivered`,
    };
  }
  return githubRepositoryKpis('waste', /** @type {MetricTile[]} */ ([
    {
      id: 'abandoned',
      label: 'Abandoned',
      value: abandoned,
      unit: '',
      cls: '',
      tip: 'Work the team started, then cancelled: effort already spent that delivered nothing. A flow leak worth investigating.',
      coachGuide: 'abandoned',
      coachLink: 'Understand abandoned work → Coach',
      caption: abandonedCaption,
      context: abandonedContext,
      diagnostic: abandonedDiag,
    },
    { id: 'discarded', label: 'Discarded', value: discarded, unit: '', cls: '', tip: 'Ideas rejected before any work started: healthy triage doing its job, not waste. A zero here forever can mean the opposite, that nothing is being filtered out.', coachGuide: 'abandoned', coachLink: 'Understand abandoned vs discarded → Coach', caption: 'Before work started', context: 'healthy upstream filtering' },
    { id: 'blocked', label: 'Currently blocked', value: blockedCount, unit: '', cls: '', tip: blockedTip, caption: blockedCaption, context: blockedContext, action: blockedCount > 0 ? 'open-blocked-list' : null },
    // Conditional 4th tile (transition imports only); .filter(Boolean) drops it on snapshot.
    reopenedTile,
  ].filter(Boolean)));
}

// The full context keeps the comparison, while the caption carries the compact delta in
// one ink whatever the sentiment. A suppressed trend contributes neither. The window is days.
/** @param {KpiTrend|null} trend @returns {TrendCopy} */
function formatKpiTrend(trend) {
  if (!trend) return { context: '', caption: '' };
  const { direction, delta, deltaPct, deltaMode } = trend;
  let contextDelta = 'flat';
  let captionDelta = 'flat';
  if (direction !== 'flat') {
    const arrow = direction === 'up' ? '↑' : '↓';
    const amount = deltaMode === 'pp' ? `${Math.abs(delta).toFixed(1)}pp`
      : deltaMode === 'abs' ? Math.abs(delta).toFixed(1)
      : `${Math.abs(/** @type {number} */ (deltaPct)).toFixed(0)}%`;
    contextDelta = `${arrow} ${amount}`;
    captionDelta = `${arrow}${amount}`;
  }
  return {
    context: `${contextDelta} vs prior ${plural(trend.window, 'day')}`,
    caption: html`<span class="delta">${captionDelta}</span>`,
  };
}

// Personalization: canonical default layout — a literal copy (not a
// reference) of state.layout's initial value in 03-state.js, so "Reset to
// default layout" restores this shape even after a saved layout has replaced
// state.layout wholesale on load (11-rendering.js). Keep in sync with 03-state.js
// if the default cluster/tile order ever changes there.
// DEFAULT_LAYOUT (the canonical KPI layout) is defined once in 03-state.js and
// shared here — never re-declare it.

// Tiles that hide and restore together. The two distribution strips are a designed
// pair, not two independent tiles: they share one x-scale and ONE marker-chip row, so
// a lone strip has markers it cannot toggle and a column layout built for its partner.
// The pair is resolved here — one tray chip, one click, both back — and
// normalizeHiddenPairs below repairs a layout saved with one half hidden. Any id not named here
// is its own pair of one, so every caller can treat this as total.
const TILE_PAIRS = [['lead-dist', 'cycle-dist']];

/** @param {string} id @returns {string[]} */
function tilePairFor(id) {
  return TILE_PAIRS.find(pair => pair.includes(id)) || [id];
}

// A hidden list where only part of a pair is hidden is completed to the whole pair, in
// the list's own order. Applied when a saved layout is read (11-rendering.js), because
// a layout written before pairing existed can still carry a half-hidden pair and the
// grid and chip-row rules downstream all assume it cannot.
/** @param {string[]} hidden @returns {string[]} */
function normalizeHiddenPairs(hidden) {
  const out = hidden.slice();
  for (const id of hidden) {
    for (const pid of tilePairFor(id)) {
      if (!out.includes(pid)) out.push(pid);
    }
  }
  return out;
}

// Personalization: canonical tile metadata for the Hidden tiles tray.
// Needed because a hidden tile can be ABSENT from the current build — Cycle/
// Wait/Cycle-dist gate on Cycle Time availability, Reopened on a transition
// import (see buildPredictabilityKpis / buildWasteKpis above) — so the tray
// still has to name it. Label + owning cluster, mirroring the id/label pairs the
// build functions already emit and DEFAULT_LAYOUT's tileOrder shape. Every tile
// that is not always built (Lead on an empty window; Cycle, Wait and the cycle
// strip on the Cycle gate, which the data, the filter window, or the To Do
// categorisation can close, Wait staying as a tile with no figure when the gate
// is open and every delivered item in view was left out for an active time in
// status that is not a real duration; Reopened on a transition export) also carries
// `absentWhy`: where the reason lives, so the tray can point at it rather than
// repeat it when a Restore brings nothing back.
const CYCLE_ABSENT_WHY = 'the Cycle Time card explains what is missing';
/** @type {Record<string, {label: string, cluster: string, absentWhy?: string}>} */
const TILE_META = {
  'sle':         { label: 'Service Level Expectation (SLE)', cluster: 'predictability' },
  'lead-dist':   { label: 'Lead Time distribution',           cluster: 'predictability' },
  'lead':        { label: 'Lead Time',                        cluster: 'predictability', absentWhy: 'it needs completed items in the current filter and date window' },
  'wait':        { label: 'Wait Time',                        cluster: 'predictability', absentWhy: CYCLE_ABSENT_WHY },
  'cycle-dist':  { label: 'Cycle Time distribution',          cluster: 'predictability', absentWhy: CYCLE_ABSENT_WHY },
  'cycle':       { label: 'Cycle Time',                       cluster: 'predictability', absentWhy: CYCLE_ABSENT_WHY },
  'delivered':   { label: 'Delivered items',                  cluster: 'volume' },
  'wip':         { label: 'Work in Progress (WIP)',           cluster: 'volume' },
  'netflow':     { label: 'Net Flow',                         cluster: 'volume' },
  'throughput':  { label: 'Throughput',                       cluster: 'speed' },
  'flow-eff':    { label: 'Flow Efficiency',                  cluster: 'speed' },
  'abandoned':   { label: 'Abandoned',                        cluster: 'waste' },
  'discarded':   { label: 'Discarded',                        cluster: 'waste' },
  'blocked':     { label: 'Currently blocked',                cluster: 'waste' },
  'reopened':    { label: 'Reopened',                         cluster: 'waste', absentWhy: 'it needs an export that carries status transitions' },
};

// The measures each headline tile's figure is built from, so an advisory limiting one marks the tile
// with a limitation chip (limitationChipHtml); a tile not named here carries none.
/** @type {Record<string, LimitedMeasure[]>} */
const KPI_TILE_MEASURES = {
  'throughput': ['throughput'], 'delivered': ['throughput'], 'wip': ['wip'],
  'lead': ['lead-time'], 'lead-dist': ['lead-time'],
  'cycle': ['cycle-time'], 'cycle-dist': ['cycle-time'], 'sle': ['cycle-time'],
  'flow-eff': ['flow-efficiency'], 'wait': ['wait-time'],
};

// Personalization (light dashboard personalization): re-orders and filters the
// freshly-built cluster groups per state.layout, without touching the KPI content
// itself — a pure reshuffle so it can't introduce a metric bug. Rule per cluster:
// [saved tileOrder ids present in this build] then [present ids missing from the
// saved order, in canonical (build) order], then drop any id in state.layout.hidden.
// Clusters themselves reorder the same way via clusterOrder. Malformed/missing
// layout fields fall back to canonical (build) order — at the DEFAULT layout this
// is a no-op that reproduces the input byte-identically.
/** @param {KpiGroup[]} groups @returns {KpiGroup[]} */
function applyLayout(groups) {
  const layout = /** @type {Partial<KpiLayout>} */ (state.layout || {});
  const savedClusterOrder = Array.isArray(layout.clusterOrder) ? layout.clusterOrder : [];
  const savedTileOrder = (layout.tileOrder && typeof layout.tileOrder === 'object') ? layout.tileOrder : /** @type {Record<string, string[]>} */ ({});
  const hidden = new Set(Array.isArray(layout.hidden) ? layout.hidden : []);

  // Map lookups (not plain objects) so a hostile/corrupt saved order — e.g.
  // clusterOrder:['__proto__'] — can't resolve to an inherited property and crash
  // on g.kpis; Set-dedupe so a repeated id can't clone a tile/cluster.
  const byKey = new Map(groups.map(g => [g.key, g]));
  const canonicalKeys = groups.map(g => g.key);
  // hidden holds tile ids AND cluster keys (they never collide); drop a hidden
  // cluster whole (the tray's Restore returns it), the cluster-level mirror of
  // the per-tile hide filter below.
  const orderedKeys = [...new Set([
    ...savedClusterOrder.filter(k => byKey.has(k)),
    ...canonicalKeys.filter(k => !savedClusterOrder.includes(k)),
  ])].filter(k => !hidden.has(k));

  return orderedKeys.map(key => {
    const g = /** @type {KpiGroup} */ (byKey.get(key));
    const canonicalIds = g.kpis.map(k => k.id);
    const savedIds = Array.isArray(savedTileOrder[key]) ? savedTileOrder[key] : [];
    const byId = new Map(g.kpis.map(k => [k.id, k]));
    const orderedIds = [...new Set([
      ...savedIds.filter(id => byId.has(id)),
      ...canonicalIds.filter(id => !savedIds.includes(id)),
    ])];
    return { ...g, kpis: orderedIds.filter(id => !hidden.has(id)).map(id => /** @type {MetricTile} */ (byId.get(id))) };
  });
}

// Personalization: the "full" canonical-merged order for a cluster —
// saved ids (that are still canonical) then the canonical remainder. Includes
// hidden ids in place, so a reorder preserves where a hidden tile restores to.
/** @param {string} clusterKey @returns {string[]} */
function fullTileOrder(clusterKey) {
  const canonical = /** @type {Record<string, string[]|undefined>} */ (DEFAULT_LAYOUT.tileOrder)[clusterKey] || [];
  const saved = Array.isArray(/** @type {KpiLayout|undefined} */ (state.layout)?.tileOrder?.[clusterKey]) ? /** @type {KpiLayout} */ (state.layout).tileOrder[clusterKey] : [];
  return [...saved.filter(x => canonical.includes(x)), ...canonical.filter(x => !saved.includes(x))];
}

// Reorder a tile relative to the tiles ACTUALLY RENDERED in its cluster (passed
// from the DOM), then swap those two ids' positions inside the full master order.
// Reordering by rendered-adjacency (not raw array index) means an absent-from-
// dataset or hidden neighbour never eats a move — mirrors the stage editor's
// "reorder relative to VISIBLE columns". Returns true if the order changed.
/** @param {string} clusterKey @param {string} id @param {number} dir @param {string[]} renderedIds @returns {boolean} */
function moveTileInCluster(clusterKey, id, dir, renderedIds) {
  const ri = renderedIds.indexOf(id);
  const rj = ri + dir;
  if (ri < 0 || rj < 0 || rj >= renderedIds.length) return false;
  const target = renderedIds[rj];
  const full = fullTileOrder(clusterKey);
  const ia = full.indexOf(id), ib = full.indexOf(target);
  if (ia < 0 || ib < 0) return false;
  [full[ia], full[ib]] = [full[ib], full[ia]];
  const layout = /** @type {KpiLayout} */ (state.layout);
  if (!layout.tileOrder || typeof layout.tileOrder !== 'object') layout.tileOrder = {};
  layout.tileOrder[clusterKey] = full;
  return true;
}

// Drag reorder: move a tile to an arbitrary position — before or
// after a target tile in the same cluster. Shares fullTileOrder with the arrow
// path so drag and arrows are ONE reorder model, never divergent. Pointer-only
// enhancement over the ← → buttons (the keyboard/AT path the specs drive).
/** @param {string} clusterKey @param {string} id @param {string} targetId @param {boolean} after @returns {boolean} */
function moveTileToTarget(clusterKey, id, targetId, after) {
  if (id === targetId) return false;
  const full = fullTileOrder(clusterKey);
  const from = full.indexOf(id);
  if (from < 0) return false;
  full.splice(from, 1);
  const ti = full.indexOf(targetId);
  if (ti < 0) return false;
  full.splice(ti + (after ? 1 : 0), 0, id);
  const layout = /** @type {KpiLayout} */ (state.layout);
  if (!layout.tileOrder || typeof layout.tileOrder !== 'object') layout.tileOrder = {};
  layout.tileOrder[clusterKey] = full;
  return true;
}

// Cluster reorder — same rendered-adjacency swap over clusterOrder.
/** @param {string} key @param {number} dir @param {string[]} renderedKeys @returns {boolean} */
function moveCluster(key, dir, renderedKeys) {
  const ri = renderedKeys.indexOf(key);
  const rj = ri + dir;
  if (ri < 0 || rj < 0 || rj >= renderedKeys.length) return false;
  const target = renderedKeys[rj];
  const canonical = DEFAULT_LAYOUT.clusterOrder;
  const saved = Array.isArray(/** @type {KpiLayout|undefined} */ (state.layout)?.clusterOrder) ? /** @type {KpiLayout} */ (state.layout).clusterOrder : [];
  const full = [...saved.filter(x => canonical.includes(x)), ...canonical.filter(x => !saved.includes(x))];
  const ia = full.indexOf(key), ib = full.indexOf(target);
  if (ia < 0 || ib < 0) return false;
  [full[ia], full[ib]] = [full[ib], full[ia]];
  /** @type {KpiLayout} */ (state.layout).clusterOrder = full;
  return true;
}

/** @param {MetricTile|null} kpi */
function renderHeadlineDetails(kpi) {
  const host = document.getElementById('headlineDetails');
  if (!host) return;
  const active = document.activeElement;
  const restoreTitle = active?.id === 'headlineDetailsTitle';
  const restoreBack = host.contains(active) && active?.tagName === 'BUTTON';
  host.replaceChildren();
  host.hidden = !state._headlineDetail;
  if (host.hidden) return;

  const header = document.createElement('div');
  header.className = 'headline-details-header';
  const title = document.createElement('h3');
  title.id = 'headlineDetailsTitle';
  title.className = 'coach-title';
  title.tabIndex = -1;
  title.textContent = `${kpi ? kpi.label : /** @type {HeadlineDetailSelection} */ (state._headlineDetail).label} details`;
  header.append(title);
  const body = document.createElement('div');
  body.id = 'headlineDetailsBody';
  body.className = 'headline-details-body';
  if (kpi) {
    /** @type {[string, string, boolean][]} */
    const fields = [
      ['What it means', kpi.tip, true],
      ['Current selection', kpi.context || '', false],
      ['Supporting detail', stripHtml(kpi.diagnostic || ''), false],
    ];
    fields.forEach(([label, text, definition]) => {
      if (!text?.trim()) return;
      const block = document.createElement('section');
      block.className = 'headline-details-block';
      const heading = document.createElement('h4');
      heading.className = 'coach-block-label';
      heading.textContent = label;
      const copy = document.createElement('p');
      copy.className = `coach-means headline-details-copy${definition ? ' headline-details-definition' : ''}`;
      copy.textContent = text;
      block.append(heading, copy);
      body.append(block);
    });
  } else {
    const copy = document.createElement('p');
    copy.className = 'coach-means headline-details-copy';
    copy.textContent = 'This headline is unavailable for the current selection. Change Filters & Settings or choose another headline.';
    body.append(copy);
  }
  const footer = document.createElement('footer');
  footer.className = 'coach-guide-foot';
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'btn btn-ghost';
  back.textContent = 'Back to headline';
  back.addEventListener('click', returnToHeadline);
  footer.append(back);
  host.append(header, body, footer);
  if (restoreTitle) title.focus({ preventScroll: true });
  else if (restoreBack) back.focus({ preventScroll: true });
}

/** @param {unknown} tileId @returns {boolean} */
function openHeadlineDetails(tileId) {
  if (typeof tileId !== 'string') return false;
  const trigger = [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#kpiRow .info-btn[data-headline-details]'))]
    .find(el => el.dataset.headlineDetails === tileId);
  if (!trigger) return false;
  // Every headline details button sits in a tile's label.
  const label = /** @type {Element} */ (/** @type {Element} */ (trigger.closest('.kpi')).querySelector('.kpi-label > span:not(.tile-grip)')).textContent;
  const returnTab = /** @type {string} */ (state.activeTab);
  tooltipSystem.unpin();
  state._headlineDetail = { tileId, label, returnTab };
  switchTab('coach');
  /** @type {HTMLElement} */ (document.getElementById('headlineDetails')).scrollIntoView({ block: 'start', behavior: 'instant' });
  /** @type {HTMLElement} */ (document.getElementById('headlineDetailsTitle')).focus({ preventScroll: true });
  return true;
}

function returnToHeadline() {
  const selection = /** @type {HeadlineDetailSelection|null} */ (state._headlineDetail);
  if (!selection) return;
  state._headlineDetail = null;
  switchTab(selection.returnTab);
  const row = /** @type {HTMLElement} */ (document.getElementById('kpiRow'));
  const trigger = [.../** @type {NodeListOf<HTMLElement>} */ (row.querySelectorAll('.info-btn[data-headline-details]'))]
    .find(el => el.dataset.headlineDetails === selection.tileId);
  row.scrollIntoView({ block: 'start', behavior: 'instant' });
  const target = trigger || row;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' });
}

// Page breaks for the headline strip. CSS sizes the strip to whole card pitches, but no stylesheet knows where a
// card falls against a page edge under a saved order, so a card that would cross one opens the next page: it gets a
// leading margin up to that page start and the `kpi-page-start` snap mark, and the last card gets a trailing margin
// so the last page can scroll to its start. Every pass rewrites these margins and marks from scratch.
/** @param {HTMLElement} row */
function paginateHeadlineStrip(row) {
  const savedScrollLeft = row.scrollLeft;
  const cards = [.../** @type {NodeListOf<HTMLElement>} */ (row.querySelectorAll('.kpi[data-tile-id]'))];
  for (const card of cards) {
    card.style.marginInlineStart = '';
    card.style.marginInlineEnd = '';
    card.classList.remove('kpi-page-start');
  }
  if (!cards.length) return;
  // Every read happens before the first write below.
  const width = row.clientWidth;
  const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
  const rowLeft = row.getBoundingClientRect().left;
  const boxes = cards.map(card => {
    const rect = card.getBoundingClientRect();
    return { left: rect.left - rowLeft + row.scrollLeft, width: rect.width };
  });
  let pageStart = 0;
  let shift = 0;
  cards.forEach((card, i) => {
    const position = boxes[i].left + shift;
    if (i === 0) {
      card.classList.add('kpi-page-start');
    } else if (position + boxes[i].width > pageStart + width) {
      const next = Math.max(pageStart + width + gap, position);
      if (next - position > 0) {
        card.style.marginInlineStart = `${next - position}px`;
        shift += next - position;
      }
      pageStart = next;
      card.classList.add('kpi-page-start');
    }
  });
  const last = boxes[boxes.length - 1];
  const tail = pageStart + width - (last.left + last.width + shift);
  if (tail > 0) cards[cards.length - 1].style.marginInlineEnd = `${tail}px`;
  row.scrollLeft = savedScrollLeft;
}

function renderKPIs() {
  const ctx = computeKpiContext();
  // Stash the shared extend grid (cohort-ref-guarded) so a per-refresh consumer that runs
  // AFTER renderKPIs and over the SAME global cohort can reuse it instead of rebuilding the
  // priciest grid (the Flow Coach's sleBreachRisk detector reuses it).
  // Keyed on state.filtered identity so a different-cohort caller (a breakdown subset, a test's
  // synthetic rows) misses the guard and self-builds. Same byte-identical grid either way.
  state._kpiExtendGrid = { ref: state.filtered, grid: ctx.buckets };
  // Same pattern for the five-marker Lead/Cycle percentile ladders and their units: the Coach tab's
  // teaching ladder reads THIS, so the ladder and the distribution strips can
  // never disagree. renderCoachPane() runs later in the same refresh(). cycleAllZero lets the
  // ladder name an all-zero Cycle cohort instead of printing a zero figure.
  state._kpiDistLadders = { ref: state.filtered, lead: ctx.leadDist, cycle: ctx.cycleDist, leadUnit: ctx.leadUnit, cycleUnit: ctx.cycleUnit, cycleAllZero: ctx.cycleAllZero };
  // The default strip starts with Predictability and its SLE headline.
  const builtGroups = [
    { key: 'predictability', label: 'Predictability', kpis: buildPredictabilityKpis(ctx) },
    { key: 'volume',         label: 'Volume',         kpis: buildVolumeKpis(ctx) },
    { key: 'speed',          label: 'Speed',          kpis: buildSpeedKpis(ctx) },
    { key: 'waste',          label: 'Waste',          kpis: buildWasteKpis(ctx) },
  ];
  // Personalization: re-order/hide per state.layout. No-op at the default
  // layout — reproduces builtGroups byte-identically.
  renderHeadlineDetails(builtGroups.flatMap(g => g.kpis).find(k => k.id === /** @type {HeadlineDetailSelection|null} */ (state._headlineDetail)?.tileId) || null);
  const groups = applyLayout(builtGroups);

  // Renders a distribution tile (Lead or Cycle Time): up to five percentile
  // markers — P50/P70/P85/P95/P98 — as dots on a coloured spine. Toggle chips below
  // the spine hide individual markers; visibility lives in state.distVisible (persisted,
  // shared across both strips).
  // There's no headline number — the spacing of the dots IS the story (tight cluster =
  // predictable; a big 85→95 gap = heavy tail).
  //
  // Layout: anchor the largest visible marker near the right edge, scale the rest
  // proportionally, and place each DOT at its true position (don't spread them — the
  // cluster tightness is the signal). The wide value labels are de-overlapped by
  // STACKING into rows (assignLabelRows), each tied back to its dot by a connector, and
  // the viz grows in height to fit the deepest row.
  // ONE info-btn template for every KPI tile (distribution + standard) — the
  // two render paths must emit identical buttons or the popover/aria behaviour
  // silently drifts between tile kinds.
  /** @param {MetricTile} k */
  const kpiInfoBtnHtml = (k) =>
    k.tip ? html`<button class="btn btn-ghost btn-icon info-btn" data-tip="${k.tip}" data-headline-details="${k.id}"${k.coachGuide ? html` data-coach-guide="${k.coachGuide}"` : ''}${k.coachLink ? html` data-coach-link="${k.coachLink}"` : ''} type="button" aria-label="What is ${k.label}"></button>` : '';

  // Personalization: edit chrome, emitted ONLY while state.customising —
  // mode OFF must render #kpiRow byte-identical to today. gripHtml is a single
  // constant (identical on every tile) since it carries no per-tile data; it's
  // aria-hidden because drag is the pointer path — the earlier and later
  // buttons are the keyboard/AT path. idx/count drive the disabled ends (first tile's
  // earlier, last tile's later are disabled), scoped to the cluster's VISIBLE tiles.
  const gripHtml = state.customising ? html`<span class="tile-grip" aria-hidden="true" draggable="true">${icon('grip', 'sm')}</span>` : '';
  /** @param {MetricTile} k @param {number} idx @param {number} count @param {string} clusterKey */
  const tileControlsHtml = (k, idx, count, clusterKey) => state.customising
    ? html`<span class="tile-controls">${[
      html`<button class="btn btn-ghost btn-icon tc-btn tc-move" type="button" data-tile-move="${k.id}" data-cluster="${clusterKey}" data-dir="-1" aria-label="Move ${k.label} earlier"${idx === 0 ? html` disabled` : ''}>${icon('arrow-left', 'sm')}</button>`,
      html`<button class="btn btn-ghost btn-icon tc-btn tc-move" type="button" data-tile-move="${k.id}" data-cluster="${clusterKey}" data-dir="1" aria-label="Move ${k.label} later"${idx === count - 1 ? html` disabled` : ''}>${icon('arrow-right', 'sm')}</button>`,
      html`<button class="btn btn-ghost btn-icon tc-btn tc-hide" type="button" data-tile-hide="${k.id}" aria-label="Hide ${k.label}">${icon('close', 'sm')}</button>`,
    ]}</span>`
    : '';
  /** @param {MetricTile} k */
  const limitChipHtml = k => limitationChipHtml(`kpi:${k.id}`, KPI_TILE_MEASURES[k.id] || []);

  /** @param {MetricTile} k @param {number} idx @param {number} count @param {string} clusterKey */
  const renderDistributionTile = (k, idx, count, clusterKey) => {
    const d = k.distribution;
    const labelHtml = html`
      <div class="kpi-label">
        ${gripHtml}<span>${k.label}</span>
        ${kpiInfoBtnHtml(k)}
        ${tileControlsHtml(k, idx, count, clusterKey)}
      </div>
    `;
    if (!d || d.p95 == null || d.p95 === 0) {
      return html`<div class="kpi distribution${k.cls ? ' ' + k.cls : ''}" data-tile-id="${k.id}">${labelHtml}<div class="kpi-distribution-empty">${k.distEmptyMsg || 'No lead-time data in this window'}</div>${limitChipHtml(k)}</div>`;
    }
    // A distribution tile's unit is a duration unit.
    /** @param {number|null|undefined} v */
    const fmt = (v) => v != null ? fmtDuration(v, /** @type {DurationUnit} */ (k.unit)) : '—';
    // Marker spec — id, value, display label, css class for colour.
    // Order: 50th first (canonical median, anchors the spine), then 70/85/95/98
    // ascending. Toggle chips render in this order too.
    const markerSpecs = [
      { id: 'p50',  val: d.p50,  pct: '50th', cls: 'p50' },
      { id: 'p70',  val: d.p70,  pct: '70th', cls: 'p70' },
      { id: 'p85',  val: d.p85,  pct: '85th', cls: 'p85' },
      { id: 'p95',  val: d.p95,  pct: '95th', cls: 'p95' },
      { id: 'p98',  val: d.p98,  pct: '98th', cls: 'p98' },
    ];
    const visible = markerSpecs.filter(m => state.distVisible[m.id] && m.val != null);
    // Sort visible markers by value so the layout pass can nudge overlaps
    // left-to-right without back-tracking.
    visible.sort((a, b) => a.val - b.val);

    /** @type {string|SafeHtml[]} */
    let positionedHtml = '';
    let vizRows = 1;
    if (visible.length > 0) {
      // Scale: pin the largest visible marker near the right edge (92% of the spine),
      // everything else proportionally — avoids crowding the far left on a long tail.
      // When a shared cross-strip max is supplied (k.scaleMax) the stacked Lead/Cycle
      // strips share ONE axis, so equal x = equal days; else self-scale to this strip.
      const maxVal = k.scaleMax != null ? k.scaleMax : visible[visible.length - 1].val;
      const maxX = Math.max(maxVal * 1.05, 0.001);
      const scale = 92 / maxX;
      // Dots sit at their TRUE scaled position — the tightness of the cluster IS the
      // signal, so we don't spread them. Clamp to [4, 92]% so an edge dot/label doesn't
      // run off the tile.
      const positioned = visible.map(m => ({ ...m, pos: Math.min(92, Math.max(4, m.val * scale)) }));
      // The value labels are far wider than the dot spacing, so on bunched percentiles
      // (e.g. 85/95/98 at 130/141/141) a single row smears into an unreadable pile.
      // De-overlap by STACKING labels into rows (assignLabelRows) — and tie each
      // stacked label back to its dot with a thin connector (CSS, height = --dist-row *
      // row height). MIN_SEP is the label's footprint as a share of the spine.
      const MIN_SEP = 17;
      const rowOf = assignLabelRows(positioned.map(m => m.pos), MIN_SEP);
      vizRows = rowOf.length ? Math.max(...rowOf) + 1 : 1;
      positionedHtml = positioned.map((m, i) => {
        return html`<div class="dist-mark ${m.cls}" style="left:${m.pos}%; --dist-row:${rowOf[i]}" data-row="${rowOf[i]}">
                  <span class="dist-connector"></span>
                  <span class="dist-label">
                    <span class="dist-val">${fmt(m.val)}<span class="dist-unit">${k.unit[0]}</span></span>
                    <span class="dist-pct">${m.pct}</span>
                  </span>
                </div>`;
      });
    }

    // Per-marker toggle chips. Active state shows the marker; click toggles.
    // Order: percentiles ascending — matches the visual order on the spine.
    // Rendered ONCE for the stacked pair (showChips=false on the upper/Lead strip
    // when Cycle is present); the single row drives the shared state.distVisible,
    // so it governs both spines — hence the generic aria-label.
    const chipsHtml = k.showChips === false ? '' : html`<div class="kpi-chip-row" data-kpi-seg="dist-toggle" role="group" aria-label="Toggle distribution markers">
      ${markerSpecs.map(m => {
        const isOn = !!state.distVisible[m.id] && m.val != null;
        const dis  = m.val == null ? html` disabled` : '';
        return html`<button data-val="${m.id}" type="button" class="kpi-chip chip-${m.id}${isOn ? ' active' : ''}" aria-pressed="${isOn}"${dis}>${m.pct}</button>`;
      })}
    </div>`;

    return html`
      <div class="kpi distribution${k.cls ? ' ' + k.cls : ''}" data-tile-id="${k.id}">
        ${labelHtml}
        <div class="kpi-distribution-viz" style="--dist-viz-h:${108 + (vizRows - 1) * 56}px" aria-label="${k.label}: ${visible.map(m => `${m.pct} ${fmt(m.val)} ${k.unit}`).join(', ')}">
          <div class="dist-line"></div>
          ${positionedHtml || html`<div class="kpi-distribution-empty" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;">All markers hidden — re-enable below</div>`}
        </div>
        ${limitChipHtml(k)}
        ${chipsHtml}
      </div>
    `;
  };

  /** @param {MetricTile} k @param {number} idx @param {number} count @param {string} clusterKey */
  const renderKpi = (k, idx, count, clusterKey) => {
    if (k.distribution !== undefined) return renderDistributionTile(k, idx, count, clusterKey);
    // Customise drops the list action; the edit controls stay.
    const showAction = k.action && !state.customising;
    return html`
    <div class="kpi ${k.cls}${showAction ? ' clickable' : ''}" data-tile-id="${k.id}">
      <div class="kpi-label">
        ${gripHtml}<span>${k.label}</span>
        ${showAction ? html`<button class="kpi-tile-action" type="button" data-kpi-action="${k.action}" aria-label="${k.label} — click for details"></button>` : ''}
        ${kpiInfoBtnHtml(k)}
      </div>
      <div class="kpi-value${(k.value === 'SLE unavailable' || k.value === 'Unavailable') ? ' kpi-unavailable' : ''}">${k.value}<span class="kpi-unit">${k.unit}</span></div>
      <div class="kpi-context">${k.caption}</div>
      <div class="kpi-footer">${k.toolbar || ''}</div>
      ${limitChipHtml(k)}
      ${tileControlsHtml(k, idx, count, clusterKey)}
    </div>
  `;
  };

  // No bug-chart choreography here: the Quality cluster lives in the
  // Now pane, so this innerHTML rewrite never
  // clobbers its canvases. The SLE-picker / dist-toggle handlers that call
  // renderKPIs() directly can't wipe the bug charts.
  // Personalization: cluster-level hide button, same rule as the tile controls
  // above — emitted only while customising.
  /** @param {KpiGroup} g @param {number} cIdx @param {number} cCount */
  const clusterControlsHtml = (g, cIdx, cCount) => state.customising
    ? html`<span class="cluster-controls">${[
      html`<button class="btn btn-ghost btn-icon tc-btn tc-move" type="button" data-cluster-move="${g.key}" data-dir="-1" aria-label="Move ${g.label} cluster earlier"${cIdx === 0 ? html` disabled` : ''}>${icon('arrow-up', 'sm')}</button>`,
      html`<button class="btn btn-ghost btn-icon tc-btn tc-move" type="button" data-cluster-move="${g.key}" data-dir="1" aria-label="Move ${g.label} cluster later"${cIdx === cCount - 1 ? html` disabled` : ''}>${icon('arrow-down', 'sm')}</button>`,
      html`<button class="btn btn-ghost btn-icon tc-btn tc-hide" type="button" data-cluster-hide="${g.key}" aria-label="Hide ${g.label}">${icon('close', 'sm')}</button>`,
    ]}</span>`
    : '';

  const kpiRowEl = /** @type {HTMLElement} */ (document.getElementById('kpiRow'));
  const scrollLeft = kpiRowEl.scrollLeft;
  const active = document.activeElement;
  const pinnedFocus = tooltipSystem.popover?.contains(active) && kpiRowEl.contains(tooltipSystem.currentTrigger);
  // The controls a headline row holds are HTML elements.
  const focused = /** @type {HTMLElement|null} */ (pinnedFocus ? tooltipSystem.currentTrigger : kpiRowEl.contains(active) ? active : null);
  /** @param {HTMLElement|null} control */
  const captureControl = control => control && ({
    tileId: /** @type {HTMLElement|null} */ (control.closest('[data-tile-id]'))?.dataset.tileId,
    segment: /** @type {HTMLElement|null} */ (control.closest('[data-kpi-seg]'))?.dataset.kpiSeg,
    value: control.dataset.val,
    info: control.classList.contains('info-btn'),
    action: control.dataset.kpiAction,
    limit: control.dataset.limitSurface,
  });
  const focusTarget = captureControl(focused);
  const returnTarget = captureControl(kpiRowEl.contains(/** @type {Node|null} */ (state._panelReturnFocus)) ? /** @type {HTMLElement} */ (state._panelReturnFocus) : null);
  if (kpiRowEl.contains(tooltipSystem.currentTrigger)) tooltipSystem.unpin();
  setHtml(kpiRowEl, html`${groups.map((g, ci, arr) => html`
    <div class="kpi-cluster" data-group="${g.key}">
      <div class="kpi-group-label">${g.label}${clusterControlsHtml(g, ci, arr.length)}</div>
      <div class="kpi-group">${g.kpis.map((k, i, ks) => renderKpi(k, i, ks.length, g.key))}</div>
    </div>`)}`);
  paginateHeadlineStrip(kpiRowEl);
  kpiRowEl.scrollLeft = scrollLeft;
  /** @param {NonNullable<ReturnType<typeof captureControl>>} control */
  const replacementFor = control => {
    const tile = [.../** @type {NodeListOf<HTMLElement>} */ (kpiRowEl.querySelectorAll('[data-tile-id]'))].find(el => el.dataset.tileId === control.tileId);
    let replacement = null;
    if (control.info) replacement = tile?.querySelector('.info-btn');
    else if (control.segment) replacement = [.../** @type {NodeListOf<HTMLButtonElement>|never[]} */ (tile?.querySelectorAll('[data-kpi-seg] button') || [])]
      .find(el => /** @type {HTMLElement} */ (el.closest('[data-kpi-seg]')).dataset.kpiSeg === control.segment && el.dataset.val === control.value && !el.disabled);
    else if (control.action) replacement = [.../** @type {NodeListOf<HTMLElement>|never[]} */ (tile?.querySelectorAll('.kpi-tile-action') || [])]
      .find(el => el.dataset.kpiAction === control.action) || tile?.querySelector('.info-btn');
    else if (control.limit) replacement = tile?.querySelector('.limit-chip');
    return replacement || kpiRowEl;
  };
  if (returnTarget) state._panelReturnFocus = replacementFor(returnTarget);
  if (focusTarget) {
    const target = /** @type {HTMLElement} */ (replacementFor(focusTarget));
    target.focus({ preventScroll: true });
    const rect = target.getBoundingClientRect();
    const bounds = kpiRowEl.getBoundingClientRect();
    if (rect.left < bounds.left || rect.right > bounds.right) target.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' });
  }

  // Personalization: the Hidden tiles tray lives at the foot of the KPI
  // area — populated from builtGroups (pre-filter) so a hidden tile that's also
  // currently ABSENT from this build still gets named via TILE_META.
  renderHiddenTilesTray(builtGroups);

  // Stagger the clusters in on first data load. renderDashboard() calls
  // renderKPIs() twice (via applyActiveTab then direct refresh), so applying
  // the class synchronously would be clobbered by the second innerHTML rewrite.
  // Schedule via rAF: the callback runs after both synchronous renderKPIs()
  // calls complete, so it latches onto the final DOM state.
  // The flag is set immediately on the FIRST call (not inside the rAF) so the
  // second renderKPIs() call — with kpiHasRisen already true — skips scheduling
  // a second rAF. User-triggered re-renders (SLE confidence, dist-toggle) also
  // have kpiHasRisen=true and don't re-apply the class.
  if (!state.kpiHasRisen) {
    state.kpiHasRisen = true;
    requestAnimationFrame(() => {
      /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#kpiRow .kpi-cluster')).forEach((el, i) => {
        el.style.setProperty('--kpi-rise-delay', `calc(${i} * var(--dur-stagger))`);
        el.classList.add('kpi-cluster--rising');
      });
    });
  }
}

// Personalization: populates #hiddenTilesTray (a static, inert div after
// #kpiRow — 11-rendering.js) with a chip per hidden tile/cluster + a Restore
// button, or the italic empty state. Only visible while customising (the
// `hidden` attribute IS the show/hide switch, mirroring #kpiRow's own
// customising-gated chrome) — called from renderKPIs with the pre-filter
// builtGroups so a hidden tile absent from THIS build (Lead/Cycle/Wait/Reopened,
// each behind its gate) still gets named, via TILE_META.
/** @param {KpiGroup[]} builtGroups */
function renderHiddenTilesTray(builtGroups) {
  const tray = document.getElementById('hiddenTilesTray');
  if (!tray) return;
  tray.classList.add('hidden-tray');
  // Consumed on every render, customising or not, so a press's notice can never
  // outlive the render that follows it and surface on a later, unrelated one.
  const justRestored = state.hiddenTrayNotice;
  state.hiddenTrayNotice = null;
  tray.hidden = !state.customising;
  if (!state.customising) { tray.innerHTML = ''; return; }

  // The saved list is read through the guard shape applyLayout documents above:
  // Set-dedupe (order-preserving) so a repeated id can't clone a chip or inflate the
  // count, and Map/own-property lookups so a hostile entry — hidden:['__proto__'] —
  // can't resolve to an inherited property and render a chip named from Object.prototype.
  const layout = /** @type {KpiLayout} */ (state.layout);
  const hiddenList = [...new Set(Array.isArray(layout.hidden) ? layout.hidden : [])];
  /** @type {Map<string, KpiGroup>} */
  const clusterByKey = new Map();
  /** @type {Map<string, {label: string, cluster: string}>} */
  const tileById = new Map();   // live label from THIS build — the source of truth for a present tile
  builtGroups.forEach(g => {
    clusterByKey.set(g.key, g);
    g.kpis.forEach(k => { tileById.set(k.id, { label: k.label, cluster: g.key }); });
  });
  /** @param {string} id */
  const tileMeta = id => (Object.prototype.hasOwnProperty.call(TILE_META, id) ? TILE_META[id] : undefined);

  // ONE resolver for both the chips and the count, so the two can't disagree about
  // what a saved id means. A cluster key answers with its group; a tile id prefers the
  // live build label and falls back to TILE_META ONLY for a tile absent from this build
  // (Lead/Cycle/Wait/Reopened, each behind its gate), flagged `absent` so the chip
  // and the Restore note can say it cannot be built right now — so a renamed build
  // label can't drift out of sync with the tray for a present tile. Anything else
  // answers null: no chip, not counted. Non-strings answer null FIRST: hasOwnProperty
  // coerces its key (a saved ['abandoned'] would resolve into TILE_META) while the Map
  // lookups and applyLayout's hidden Set stay strict, so a coerced match would render
  // a chip for a tile that was never hidden, with a Restore that can never match the
  // entry.
  /**
   * @param {string} idOrKey
   * @returns {{group: KpiGroup, meta?: undefined, absent?: undefined}
   *   | {meta: {label: string, cluster: string, absentWhy?: string}, absent?: true, group?: undefined} | null}
   */
  const resolveHidden = idOrKey => {
    if (typeof idOrKey !== 'string') return null;
    if (clusterByKey.has(idOrKey)) return { group: /** @type {KpiGroup} */ (clusterByKey.get(idOrKey)) };
    const live = tileById.get(idOrKey);
    if (live) return { meta: live };
    const meta = tileMeta(idOrKey);
    return meta ? { meta, absent: true } : null;
  };

  // A hidden pair renders ONE chip, on its first member; the partner is skipped so the
  // tray cannot offer the half-restore the pairing exists to prevent.
  // On the escaping below: resolveHidden is the operative defence against a hostile
  // persisted id — every unresolvable id is dropped before it reaches a sink, so only
  // literal build/TILE_META ids ever reach data-tile-restore / data-cluster-restore.
  // The html template escapes those two like every other interpolation, which is what a
  // future change that renders unresolvable ids would depend on; that change is the
  // regression surface, not the escapes.
  const chips = hiddenList.map(idOrKey => {
    const hiddenPair = tilePairFor(idOrKey).filter(pid => hiddenList.includes(pid));
    if (hiddenPair.length > 1 && hiddenPair[0] !== idOrKey) return '';
    const resolved = resolveHidden(idOrKey);
    if (!resolved) return ''; // defensive: an unknown/stale id in a saved layout is silently skipped
    if (resolved.group) {
      const g = resolved.group;
      return html`<span class="hidden-chip">
        <span class="hidden-chip-name">${g.label}</span>
        <span class="hidden-chip-meta">cluster</span>
        <button class="restore-btn" type="button" data-cluster-restore="${g.key}">Restore</button>
      </span>`;
    }
    const meta = resolved.meta;
    const clusterLabel = clusterByKey.has(meta.cluster) ? /** @type {KpiGroup} */ (clusterByKey.get(meta.cluster)).label : meta.cluster;
    const chipLabel = hiddenPair.length > 1
      ? hiddenPair.map(pid => resolveHidden(pid)?.meta?.label).filter(Boolean).join(' + ')
      : meta.label;
    // A chip whose every member cannot be built right now says so up front, so what it
    // claims matches what Restore does: the entry clears, nothing appears. The
    // gate is named by where the chip points, never blamed on the data: the filter
    // window or the status categorisation can close it as surely as a vanilla export.
    // A pair with one buildable member is an ordinary chip — Restore brings that member back.
    const unavailable = (hiddenPair.length > 1 ? hiddenPair : [idOrKey]).every(pid => resolveHidden(pid)?.absent);
    return html`<span class="hidden-chip${unavailable ? ' hidden-chip--unavailable' : ''}">
      <span class="hidden-chip-name">${chipLabel}</span>
      <span class="hidden-chip-meta">${clusterLabel}${unavailable ? ' · not available right now' : ''}</span>
      <button class="restore-btn" type="button" data-tile-restore="${idOrKey}">Restore</button>
    </span>`;
  }).filter(Boolean);
  // Restore on an unavailable chip clears the saved entry, so the chip goes and the grid
  // stays as it was. Say so where the chip stood, on the one render that follows the
  // press, and point at where the reason lives (TILE_META.absentWhy) rather than repeat
  // it — the user's only handle on the tile must not vanish for no stated reason.
  // Like the "✓ Saved" cue this is a confirmation of the press, not a standing state, so
  // the next re-render drops it. Focusable (tabindex -1) because the Restore handler moves
  // focus onto it: the note is born inside this innerHTML rewrite, so a live region here
  // would promise an announcement it cannot reliably make; focus is what gets it read.
  /** @type {string|SafeHtml} */
  let restoreNote = '';
  if (justRestored != null) {
    const members = tilePairFor(/** @type {string} */ (justRestored)).map(resolveHidden);   // never empty: a lone id answers [id]
    if (members.every(m => m?.absent)) {
      // Every member is absent, so each resolved to its TILE_META entry.
      const absentMembers = /** @type {{meta: {label: string, absentWhy?: string}}[]} */ (members);
      const label = absentMembers.map(m => m.meta.label).join(' + ');
      restoreNote = html`<span class="hidden-tray-note" tabindex="-1">${label} is no longer hidden. It cannot be built right now, so the tile will show as soon as it can; ${absentMembers[0].meta.absentWhy}.</span>`;
    }
  }
  // Count TILES the saved layout has PUT AWAY — built or not — which is the same
  // question the chips answer, so the two halves of the tray can't contradict each
  // other. The chips already work this way: TILE_META names a hidden tile that is
  // absent from THIS build (Cycle/Wait/Reopened, gated on data availability) so it
  // still gets a chip and a Restore. The count must use that same rule.
  // A cluster key is ONE saved entry owning many tiles, so it contributes the tiles
  // DEFAULT_LAYOUT gives it — the canonical ownership fullTileOrder reads — not the
  // subset this dataset happened to build; counting entries scored it 1 and
  // understated what the user had put away.
  // A Set of tile ids, not a sum, so hiding a cluster AND one of its own tiles counts
  // those tiles once. Only ids the tray could resolve contribute, so a stale id that
  // renders no chip is not reported as hidden either.
  // Deliberately NOT "tiles missing from this grid": on a vanilla export cycle-dist
  // isn't built, so that rule would label the DEFAULT hidden pair — one chip reading
  // "Lead Time distribution + Cycle Time distribution" — as 1.
  const hiddenTileIds = new Set();
  hiddenList.forEach(idOrKey => {
    const resolved = resolveHidden(idOrKey);
    if (!resolved) return;
    if (resolved.group) /** @type {Record<string, string[]>} */ (DEFAULT_LAYOUT.tileOrder)[resolved.group.key].forEach(id => hiddenTileIds.add(id));
    else hiddenTileIds.add(idOrKey);
  });
  const renderedHiddenCount = hiddenTileIds.size;

  setHtml(tray, html`
    <span class="hidden-tray-label">Hidden tiles (${renderedHiddenCount})</span>
    ${chips.length ? chips : html`<span class="hidden-tray-empty">Nothing hidden — every tile that can be built right now is showing.</span>`}
    ${restoreNote}
  `);
}
