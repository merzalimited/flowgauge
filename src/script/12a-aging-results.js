// Checked aging results and the chart and Coach card consumers.

/** @param {DurationIssue} row @param {Date} [now] @returns {CommitmentAge} */
function getCommitmentAge(row, now = new Date()) {
  return getCommitmentAgeWithConfig(row, now, dashboardWorkflowConfig());
}

// The shared commitment clock remains the only source of Work Item Age.
/** @param {DurationIssue} row @param {Date} [now] @returns {number|null} */
function workItemAgeDays(row, now = new Date()) {
  return workItemAgeDaysWithResolver(row, now, getCommitmentAge);
}
// ============================================================================
// AGING-BEYOND-SLE DETECTOR (AI Flow Coach — Layer 1; card `agingBeyondSle`)
// ============================================================================
// Flags started and unfinished items whose commitment age has already passed the 85th/95th
// percentile of historical CYCLE time — the SAME reference bands the Aging WIP chart
// draws (agingReferenceBands(), shared so the card and the chart can never disagree).
// Watch = items in [p85, p95); Act = items at/above p95. Severity escalates to alert
// (in runCoachDetectors) when any item has crossed p95 — those WILL breach the delivery
// promise unless finished now.
//
// CANON: (a) Atlassian/Jira ships no aging-WIP
// percentile alert. (b) ActionableAgile/Nave draw historical cycle-time percentiles as
// reference lines on the aging chart; Vacanti's SLE is itself a cycle-time percentile.
// We adopt 85/95 to MATCH our own aging chart's bands (ProKanban's 50/70/85 dissent noted,
// not adopted). (c) We EXCEED the chart by automating the "which items, how urgent" read
// into a fired signal.
//
// Cohort + clock MIRROR renderAgingChart exactly so watch+act == the chart's overP85:
//   • cohort = inAgingCohort(r) (same filter)
//   • ages = agingWipItems(wip, now), the chart's own items: the same clock and its estimate flag
//   • bands = agingReferenceBands() (the GLOBAL cohort, no per-chart window)
// Pure-over-state via the rows arg; the registry stubs it like the siblings.
/** @param {readonly NormalizedIssue[]|null} [rows] @returns {AgingBeyondSleSignal|null} */
function computeAgingBeyondSle(rows = state.filtered) {
  const bands = agingReferenceBands();
  if (bands.p85 == null || bands.p95 == null) return null;   // no delivered distribution to compare against
  const { p85, p95 } = bands;
  const wip = (rows || []).filter(inAgingCohort);
  if (wip.length === 0) return null;
  const aged = agingWipItems(wip, new Date());   // oldest first; estimated marks a calendar age since Created
  const atRisk = aged.filter(a => a.age >= p85);
  const watch = atRisk.filter(a => a.age < p95).length;
  const act = atRisk.length - watch;
  if (atRisk.length === 0) return null;   // nothing past the 85th -> don't fire
  return {
    fires: true,
    watch, act,
    p85, p95, unit: bands.unit,
    wipCount: wip.length,
    oldest: aged[0].age,
    oldestEstimated: aged[0].estimated,
    estimatedCount: atRisk.filter(a => a.estimated).length,
    parkedCount: atRisk.filter(a => isParkedAgingItem(a.row)).length,
    // At-risk ages (>= p85), oldest-first, for the card's honest bar sparkline.
    atRiskAges: atRisk.map(a => a.age),
  };
}

// Detach the aging chart's x-axis label tooltip handlers (the closure holds the
// prior render's layout). Used both on the empty-state scrub and before re-binding
// on a fresh render, so the same canvas never stacks handlers across upsertChart morphs.
/** @param {AgingCanvas} ctx */
function detachAgingAxisTip(ctx) {
  if (!ctx._agingAxisTip) return;
  ctx.removeEventListener('mousemove', ctx._agingAxisTip);
  // The axis handlers are installed and cleared together on this canvas.
  ctx.removeEventListener('mouseleave', /** @type {() => void} */ (ctx._agingAxisLeave));
}

// Reference percentiles for the Aging WIP cohort. We need a delivered-work
// distribution to compare against, and the dot's age axis is getCommitmentAge
// (commitment → now). The natural matching distribution is Cycle Time
// (commitment → done — same anchor, same continuous clock), NOT Lead Time (which
// includes pre-commitment backlog time in status and would inflate the thresholds). Both
// axis and bands are commitment-anchored, so the comparison is apples-to-apples.
// Lead Time is never substituted: below the Cycle Time availability gate there are no
// bands. Returns {p50,p85,p95,unit,unavailableReason} — below the gate null percentiles,
// unit 'days' and the cycleUnavailableReason() value; above it the Cycle series'
// percentiles, its display unit (durationDisplayUnit) and a null reason.
//
// SHARED so the chart's markers, the coach's agingBeyondSle card and the Coach chat tool
// agingAndBlocked read the SAME bands and can never disagree (the never-disagree
// guarantee). Reads the GLOBAL cohort (no per-chart window) — matches the
// chart's band markers + the KPI percentile convention; threading a window here would
// shift the thresholds.
/** @param {readonly NormalizedIssue[]} [rows] @returns {AgingReferenceBands} */
function agingReferenceBands(rows = state.filtered) {
  const cycleStats = getCycleTimeSeries({ rows });
  const unavailableReason = cycleUnavailableReason(cycleStats);
  if (unavailableReason) return { p50: null, p85: null, p95: null, unit: 'days', unavailableReason };
  const [p50, p85, p95] = percentiles(cycleStats.series.map(s => s.value), [50, 85, 95]);
  return { p50, p85, p95, unit: durationDisplayUnit(cycleStats.series), unavailableReason };
}

// The chart's reason and next action for the global selection the bands read; 'no-completions' takes the shared emptyCohortMessage instead.
const AGING_NO_BANDS_WHY = {
  'no-todo-category': 'No status is categorised as To Do, so Cycle Time cannot be told apart from Lead Time. Mark your backlog statuses as To Do in the Workflow Status Categories panel.',
  'below-coverage': 'Too few of the items delivered in the global filters and date range have a Cycle Time. The Cycle Time card on the Now tab says how to fix that for your data; if that card has its own date override, choose Reset to global there first.',
};

// The started and unfinished Aging cohort, oldest first. Commitment age = time since work started
// (commitment → now), continuous clock. Falls back to calendar age (days since Created)
// when no commitment signal exists at all (never-committed transition item, no
// [CHART] TiS data, [CHART] TiS data with no status categorised To Do, or a To Do
// time in status that is not a real duration). See
// getCommitmentAge() for the rationale on the live-tick adjustment. Shared by the
// chart below, the Coach card's detector above and the Coach chat's aging tool, so all three read the same age for
// the same item.
/** @param {readonly NormalizedIssue[]} wip @param {Date} now @returns {ReturnType<typeof agingWipItemsWithResolver>} */
function agingWipItems(wip, now) {
  return agingWipItemsWithResolver(wip, now, getCommitmentAge);
}

// Right gutter: the full 'Nth · Xd' labels and the calendar-age key at desktop; ranks only at
// the phone turn, where #agingBandKey carries the values. Read at build and again by the resize
// hook, so a live window change moves the gutter with the viewport.
/** @param {AgingCanvas} canvas @param {Partial<AgingRenderPayload>} bands @returns {{right: number, top: number}} */
function agingLayoutPadding(canvas, { p50, p85, p95, unit }) {
  const right = phoneContentPriorityMedia.matches
    ? scatterLabelNeeds([{ bands: [{ p: 50, val: p50 ?? null }, { p: 85, val: p85 ?? null }, { p: 95, val: p95 ?? null }] }], /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d')), unit).rank
    : 145;
  return { right, top: 8 };
}

// At the phone turn the exported image carries #agingBandKey's lines: an undisplayed subtitle,
// which Chart.js does not draw and chartExportNotes draws under the plot of the image. At desktop
// the gutter carries them, so there is none. Set at build and again by the resize hook.
/** @param {AgingChart} chart @param {string[]} keyLines */
function agingExportKey(chart, keyLines) {
  if (phoneContentPriorityMedia.matches) chart.options.plugins.subtitle = { display: false, text: keyLines };
  else delete chart.options.plugins.subtitle;
}

function renderAgingChart() {
  const keyEl = document.getElementById('agingBandKey');
  const listBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('agingListBtn'));
  if (state.githubRepository) {
    state._agingLayout = null;
    state._agingBands = null;
    /** @type {HTMLElement} */ (document.getElementById('agingSubtitle')).textContent = '';
    const foot = document.getElementById('agingFootnote');
    if (foot) { foot.hidden = true; foot.textContent = ''; }
    if (keyEl) { keyEl.hidden = true; keyEl.replaceChildren(); }
    if (listBtn) listBtn.hidden = true;
    renderEmpty('aging', /** @type {AgingCanvas|null} */ (document.getElementById('agingChart')), { rest: GITHUB_REPOSITORY_NO_STAGES });
    return;
  }
  if (deferChartBuild('aging')) return;
  const ctx = /** @type {AgingCanvas|null} */ (document.getElementById('agingChart'));
  if (!ctx) return;
  const footEl = document.getElementById('agingFootnote');
  const subtitleEl = document.getElementById('agingSubtitle');
  const wip = state.filtered.filter(inAgingCohort);
  // The WIP inAgingCohort leaves out for having no record of its current Status, disclosed below.
  const unrecordedCount = state.filtered.filter(r => isWIP(r) && isStatusUnrecorded(r)).length;
  const unrecordedSeg = unrecordedCount === 1
    ? '1 card with no record of its current Status is not aged.'
    : unrecordedCount > 1 ? `${unrecordedCount} cards with no record of their current Status are not aged.` : '';
  if (wip.length === 0) {
    state._agingLayout = null;   // never serve stale columns/bands to the test hooks
    state._agingBands = null;
    // The message below says why nothing is aged, so the figure subtitle is cleared, not repeated.
    if (subtitleEl) subtitleEl.textContent = '';
    // Three cases, told apart so the card never says no work is in progress while some is:
    // work in progress with no record of its Status, work in progress with no usable
    // Created date, and no work in progress at all.
    let msg;
    if (unrecordedSeg) {
      msg = { lead: 'No card in progress can be aged.', rest: `${unrecordedSeg} Without that record there is no work start to age from. Widen the date window or the filters if other work is in progress.` };
    } else {
      // Work in progress with no usable Created date cannot be aged either. Counted
      // only here, so the populated path pays nothing for it.
      const undatedCount = state.filtered.filter(r => isWIP(r) && !r.created).length;
      if (undatedCount > 0) {
        msg = { lead: 'No item in progress can be aged.', rest: `${plural(undatedCount, 'item')} in progress ${undatedCount === 1 ? 'has' : 'have'} no usable Created date and cannot be aged. Check the Created date in the source, then reload the data.` };
      } else {
        msg = { lead: 'No work in progress in this view.', rest: 'Aging shows items that have started and are not finished, and none matches the current filters and date window. Widen the date window or the filters if you expected some.' };
      }
    }
    if (footEl) { footEl.hidden = true; footEl.innerHTML = ''; }
    if (keyEl) { keyEl.hidden = true; keyEl.replaceChildren(); }
    if (listBtn) listBtn.hidden = true;
    renderEmpty('aging', ctx, msg);
    // Same stale-state hygiene as the footnote scrub above: detach the
    // x-axis label tooltip handler (its closure holds the prior render's
    // layout) and clear any native title a prior hover left behind, so the
    // emptied chart never shows a lingering stage-name tooltip.
    detachAgingAxisTip(ctx);
    ctx._agingAxisTip = null;
    ctx._agingAxisLeave = null;
    ctx.title = '';
    return;
  }
  const now = new Date();
  const aged = agingWipItems(wip, now);

  // Reference percentiles for the Aging WIP cohort, via the shared agingReferenceBands()
  // helper (the SAME bands the coach's agingBeyondSle card reads, so the chart markers
  // and the card count can never disagree). Stashed on state as the band-source test hook:
  // the bands are closure-local and the markers are canvas-only, so there's no hook-free
  // seam to assert the band SOURCE — this exposes it cheaply.
  const refBands = (state._agingBands = agingReferenceBands());
  const { p50, p85, p95, unit } = refBands;
  // Hours mode caps the axis at one day, like the hours-mode scatters: an older item is
  // pinned at the top (its true age stays on _rawY for the tooltip) and the footnote says so.
  const ceiling = unit === 'hours' ? HOURS_BELOW_DAYS : Infinity;
  const trueAge = new Map(aged.map(a => [a.row, a.age]));
  const beyond = aged.filter(a => a.age > ceiling);

  // Stage-column layout: partition the cohort into ordered active/wait and parked stage
  // columns (+ a trailing Unplaced column when needed), swarm coincident dots, and
  // pick the y ceiling. The K-rule governs only whether a band STRETCHES the axis
  // (≤ K × the oldest dot — the dots are the primary data; don't squash them
  // chasing a long delivered tail). Whether a band is actually clamped is decided
  // at draw time against the FINAL axis top — which can sit above K × maxDot via
  // the 5% headroom + Chart.js tick nicing — and a clamped band gets an ' ↑'
  // label at the gutter top (report, never drop).
  const layout = buildAgingColumns(aged.map(a => (a.age > ceiling ? { ...a, age: ceiling } : a)));
  const maxDot = aged[0].age;                      // cohort sorted desc above
  const inAxis = [p50, p85, p95].filter(/** @returns {v is number} */ v => v != null && v <= AGING_BAND_AXIS_K * maxDot);
  const yTop = unit === 'hours' ? HOURS_BELOW_DAYS : Math.max(1, Math.max(maxDot, ...inAxis) * 1.05);
  // The swarm's collision math runs at the NOMINAL plot geometry (the pure
  // function's 860×300 defaults), scaled by the live column count — never the
  // canvas's measured size. Deliberate: a deferred/idle build can run before
  // the pane has layout (clientWidth 0), and a measured-at-build pitch then
  // bakes a 10×-too-wide swarm into the morphed-forever dataset. Nominal keeps
  // the build DOM-independent and byte-identical to the pure specs; at other
  // real sizes the spacing is approximate, and the
  // ±AGING_FAN_MAX_HALF cap holds regardless.
  const points = layout.cols.flatMap((c, i) => swarmColumnPoints(c, i, yTop, {
    nCols: layout.cols.length,
    radius: c.items.length > AGING_DENSE_COLUMN ? 3 : 4,
  })).map(p => {
    // Swarm rows come from the aged cohort used to populate this map.
    const rawAge = /** @type {number} */ (trueAge.get(p.row));
    return { ...p, _rawY: rawAge, _clipped: rawAge > ceiling };
  });

  // Dot colour = band membership (same scheme as the detail
  // panel's band classes). SHAPE also encodes the at-risk band — circle (≤85th)
  // · triangle (85th–95th) · diamond (≥95th) — so the "which items to escalate"
  // read survives colour-vision deficiency. Unlike the histogram's contiguous
  // slow tail (bounded by labelled percentile lines), the aging dots scatter
  // across status columns and so have no positional gestalt to fall back on —
  // shape is their redundant non-hue channel (default-on,
  // both palettes). Estimated (calendar-age) dots stay grey circles with a
  // visible border, keyed by the gutter swatch.
  // With no bands a dot has no risk colour.
  /** @param {AgingPoint} p */
  const bandOf = p => {
    if (p.estimated) return 'est';
    if (p95 != null && p._rawY >= p95) return 'p95';
    if (p85 != null && p._rawY >= p85) return 'p85';
    if (p50 != null && p._rawY >= p50) return 'mid';
    return p50 != null ? 'fast' : 'none';
  };
  const BAND_FILL = {
    est: chartTheme.neutralSoftRgba(0.5),
    p95: pctRgba(95, '0.85'), p85: pctRgba(85, '0.85'),
    mid: pctRgba(70, '0.7'), fast: pctRgba(50, '0.7'),
    none: chartAccentRgba(0.6),
  };
  const BAND_SHAPE = { est: 'circle', p95: 'rectRot', p85: 'triangle', mid: 'circle', fast: 'circle', none: 'circle' };
  const bands = points.map(bandOf);
  const bg = bands.map(b => BAND_FILL[b]);
  const pointShapes = bands.map(b => BAND_SHAPE[b]);
  const border = points.map(p => p.estimated ? chartTheme.neutral : 'transparent');
  // |swarm offset| ≤ 0.38 < 0.5, so rounding a point's x recovers its column.
  const radii = points.map(p => {
    const col = layout.cols[Math.round(p.x)];
    return col && col.items.length > AGING_DENSE_COLUMN ? 3 : 4;
  });
  const estimatedCount = aged.reduce((n, a) => n + (a.estimated ? 1 : 0), 0);
  const hasEstimated = estimatedCount > 0;

  // Test hook (the _agingBands precedent): the column set, unplaced/desync
  // routing, empty-column pruning, the y ceiling and which bands were clamped
  // are all canvas geometry with no DOM seam — expose them for the specs.
  // `clamped` is filled AFTER the chart builds, from the live scale, so the hook
  // reports exactly what the canvas drew (suggestedMax headroom + tick nicing can
  // keep a K-rule-excluded band on-axis — the plugin draws it normally there).
  state._agingLayout = {
    columns: layout.cols.map(c => ({ name: c.name, kind: c.kind, count: c.items.length })),
    // Raw cols reference: same array as the tooltip handler's closure so tests
    // can temporarily patch a column name to exercise the truncation path.
    cols: layout.cols,
    unplacedCount: layout.unplacedCount,
    desyncCount: layout.desyncCount,
    hiddenEmptyCount: layout.hiddenEmptyCount,
    groupedEmptyCount: layout.groupedEmptyCount,
    hasNumericIdCols: layout.hasNumericIdCols,
    zeroStageMode: layout.zeroStageMode,
    yTop,
    clamped: [],
    hasEstimated,
  };

  // Live text alternative for screen readers — this chart has no KPI-tile equivalent,
  // so without it the data is visual-only. Override the static markup aria-label with
  // the actual cohort summary (count, stages, oldest item, bands, degrade notes).
  const overP85 = (p85 != null) ? aged.filter(a => a.age >= p85).length : 0;
  if (subtitleEl) subtitleEl.textContent = (p85 != null)
    ? `${plural(overP85, 'item')} · older than most delivered work · past the 85% line`
    : `${plural(aged.length, 'item')} · started and unfinished · Cycle Time unavailable, so no percentile lines`;
  // Hours mode names each figure in hours, or in days once it is beyond the one-day axis.
  /** @param {number} v */
  const ageWords = v => (v > ceiling ? `${fmtDuration(v, 'days')} days` : `${fmtDuration(v, 'hours')} hours`);
  const noBandsWhy = refBands.unavailableReason === 'no-completions'
    ? emptyCohortMessage(state.filtered).rest
    : refBands.unavailableReason == null ? undefined : AGING_NO_BANDS_WHY[refBands.unavailableReason];
  let bandTxt;
  if (refBands.p50 != null) {
    const bandFigures = unit === 'hours'
      ? `50th ${ageWords(refBands.p50)}, 85th ${ageWords(refBands.p85)}, 95th ${ageWords(refBands.p95)}`
      : `50th ${Math.round(refBands.p50)}, 85th ${Math.round(refBands.p85)}, 95th ${Math.round(refBands.p95)} days`;
    bandTxt = `Reference cycle-time bands: ${bandFigures}. ${plural(overP85, 'item')} past the 85th percentile.`;
  } else {
    bandTxt = `No percentile bands are drawn because Cycle Time is unavailable. ${noBandsWhy}`;
  }
  const parkedCount = aged.filter(a => isParkedAgingItem(a.row)).length;
  const parkedSeg = parkedCount > 0
    ? `Aging shows started and unfinished work, including ${plural(parkedCount, 'item')} currently parked in To Do-category stages. The Work in Progress (WIP) headline counts only items currently in active or wait stages.`
    : '';
  const oldest = aged[0];
  const oldestAge = unit === 'hours' ? ageWords(oldest.age) : `${Math.round(oldest.age)} days`;
  let aria;
  if (layout.zeroStageMode) {
    aria = `Aging work in progress: ${plural(aged.length, 'item')} started and unfinished. No workflow stage is categorised In Progress or Wait, so all items are pooled in one column. Oldest is ${oldest.key} at ${oldestAge}. ${bandTxt}`;
  } else {
    const stageColCount = layout.cols.filter(c => c.kind === 'stage').length;
    const oldestCol = layout.cols.find(c => c.items.some(it => it.row === oldest.row));
    aria = `Aging work in progress: ${plural(aged.length, 'item')} started and unfinished across ${plural(stageColCount, 'workflow stage')}. Oldest is ${oldest.key} at ${oldestAge} in ${oldestCol ? oldestCol.name : oldest.status}. ${bandTxt}`;
    if (layout.unplacedCount > 0) {
      // Distinguish the two Unplaced kinds (mirrors the footnote's arithmetic):
      // calling a desync item "not mapped" would be false — its status IS linked
      // to a stage; the stage's category is what disagrees with isWIP.
      const unmappedAria = layout.unplacedCount - layout.desyncCount;
      const parts = [];
      if (unmappedAria > 0) parts.push(`${plural(unmappedAria, 'item')} in statuses not linked to a workflow stage`);
      if (layout.desyncCount > 0) parts.push(`${plural(layout.desyncCount, 'item')} counting as work-in-progress in a stage categorised To Do or Done`);
      aria += ` ${parts.join('; ')} — see the Unplaced column.`;
    }
    if (layout.groupedEmptyCount > 0) {
      aria += ` ${plural(layout.groupedEmptyCount, 'drained in-progress stage')} with an unnamed status ID and no current items not drawn as columns.`;
    }
  }
  if (estimatedCount > 0) {
    aria += ` ${estimatedCount} item${estimatedCount === 1 ? '' : 's'} show${estimatedCount === 1 ? 's' : ''} calendar age since created (work start unknown).`;
  }
  if (parkedSeg) aria += ` ${parkedSeg}`;
  ctx.setAttribute('aria-label', aria);

  // Footnote: the chart's disclosure surface — why dots are Unplaced (quoting the
  // exact status strings a stage-editor rename must match), recategorisation
  // desyncs, and pruned empty columns. Hidden when there is nothing to disclose.
  if (footEl) {
    /** @type {(string|SafeHtml)[]} */
    const segs = [];
    if (parkedSeg) segs.push(parkedSeg);
    const commitmentCaveat = snapshotCommitmentCaveat(state.filtered, state.inputFormat, { statusCategoriesById: state.statusCategoriesById });
    if (commitmentCaveat) segs.push(commitmentCaveat);
    let wantBtn = false;
    if (noBandsWhy) segs.push(html`No percentile lines: Cycle Time is unavailable. ${noBandsWhy}`);
    if (layout.zeroStageMode) {
      segs.push('No workflow stage is categorised In Progress or Wait — all in-flight items are pooled in one column. Open the stage editor to place your statuses.');
      wantBtn = true;
    } else {
      const unmappedCount = layout.unplacedCount - layout.desyncCount;
      if (unmappedCount > 0) {
        const names = layout.unmappedNames.map((n, i) => html`${i ? ', ' : ''}'${n}'`);
        segs.push(html`${unmappedCount} item${unmappedCount === 1 ? '' : 's'} sit${unmappedCount === 1 ? 's' : ''} in statuses not linked to a workflow stage (${names}${layout.unmappedMore ? ', …' : ''}). Name the matching status in the stage editor to place them.`);
        wantBtn = true;
      }
      if (layout.desyncCount > 0) {
        segs.push(`${layout.desyncCount} item${layout.desyncCount === 1 ? '' : 's'} count${layout.desyncCount === 1 ? 's' : ''} as work-in-progress but sit in a stage categorised To Do or Done — review the stage categories.`);
        wantBtn = true;
      }
      if (layout.hiddenEmptyCount > 0) {
        segs.push(`${plural(layout.hiddenEmptyCount, 'in-progress stage')} with no current items hidden.`);
      }
      // the cryptic zero-WIP stages take no axis lane — this
      // segment is their whole disclosure surface ("see the whole
      // workflow" honesty, without the wasted width).
      if (layout.groupedEmptyCount > 0) {
        segs.push(`${plural(layout.groupedEmptyCount, 'drained in-progress stage')} with an unnamed status ID not drawn (no current items) — rename them in the stage editor to give them columns.`);
        wantBtn = true;
      }
      // Explain the cryptic numeric column headers on the chart itself, so a
      // first-time demo visitor on the sample board does not see raw IDs with no context.
      // Keyed on VISIBLE numeric columns only, since the grouped empties
      // aren't drawn.
      if (layout.hasNumericIdCols && !state.githubProject && !state.liveActive) {
        segs.push(`Columns shown as a numeric ID come from a [CHART] Time in Status export, which stores status IDs, not names — a Status Transition export (or the Jira API) shows real names.`);
        wantBtn = true;
      }
    }
    if (beyond.length) {
      segs.push(`${plural(beyond.length, 'item')} older than a day ${beyond.length === 1 ? 'is' : 'are'} pinned at the top of the axis, the oldest at ${fmtDuration(beyond[0].age, 'days')} days.`);
    }
    if (unrecordedSeg) segs.push(unrecordedSeg);
    segs.push(...calendarAgeDefectNotes(aged.filter(a => a.estimated).map(a => a.row)));
    if (segs.length > 0) {
      setHtml(footEl, html`${segs.map((seg, i) => html`${i ? ' ' : ''}${seg}`)}${wantBtn ? html` <button type="button" class="linklike" id="agingEditStagesBtn">Open stage editor</button>` : ''}`);
      footEl.hidden = false;
      const btn = document.getElementById('agingEditStagesBtn');
      if (btn) btn.onclick = openStageEditorModal;   // assignment: idempotent across refresh() re-renders
    } else {
      footEl.hidden = true;
      footEl.innerHTML = '';
    }
  }

  // Render payload for the two inline plugins below: they're fixed at chart
  // creation, so on a morph (upsertChart mutating the live instance) they must
  // read THIS render's bands/layout from here, not a stale build-time closure.
  chartRenderPayload.aging = { p50, p85, p95, layout, hasEstimated, unit };

  /** @type {AgingChartConfiguration} */
  const config = {
    type: 'scatter',
    data: {
      datasets: [{
        // Per-point {x, y, key, row, …} objects (the scatter pattern) — onClick
        // and the tests recover the row via datasets[di].data[i].row.
        data: points,
        backgroundColor: bg,
        borderColor: border,
        borderWidth: 1,
        pointRadius: radii,
        pointHoverRadius: 6,
        pointStyle: pointShapes,
        // A dot pinned at the one-day ceiling sits on the chart area's top edge;
        // unclipped so it draws whole.
        ...(unit === 'hours' ? { clip: false } : {}),
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      // Right gutter for the 'Nth · Xd' band labels + the calendar-age swatch —
      // same width as the Lead/Cycle scatters (this chart is their WIP twin).
      layout: { padding: agingLayoutPadding(ctx, chartRenderPayload.aging) },
      // Click handler: open the item detail side panel for the clicked dot.
      // We pass the reference bands (with their unit) so the panel can show the band threshold
      // and the "Copy talking points" action can use the same reference line.
      onClick: (event, elements, chart) => {
        if (!elements || elements.length === 0) return;
        const el = elements[0];
        const p = chart.data.datasets[el.datasetIndex].data[el.index];
        if (p && p.row) {
          openItemDetail(p.row, refBands);
        }
      },
      onHover: (event, elements) => {
        // Visual affordance — pointer cursor when over a dot.
        const canvas = event.native && event.native.target;
        if (canvas) canvas.style.cursor = elements && elements.length ? 'pointer' : 'default';
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => (items[0] && items[0].raw && items[0].raw.key) || '',
            label: (c) => {
              const p = c.raw;
              let tag;
              if (p.estimated) tag = ' (calendar age since created · work start unknown)';
              else if (p.includesLive) tag = ' (age since work started · still unfinished)';
              else tag = ' (recorded active time)';
              // A dot pinned beyond the one-day axis reads its true age in days.
              const shownUnit = p._clipped ? 'days' : unit;
              const main = `${fmtDuration(p._rawY, shownUnit)} ${shownUnit}${tag} · ${p.status} · click for details`;
              // Unplaced dots get their reason as a first line; the click-affordance
              // line stays LAST (an array renders as stacked tooltip lines).
              return p.reason ? [p.reason, main] : main;
            }
          }
        }
      },
      scales: {
        x: {
          type: 'linear', min: -0.5, max: layout.cols.length - 0.5, offset: false,
          grid: { display: false },
          // Pin one tick per column centre. Load-bearing: auto tick generation
          // anchors at min=-0.5 and would land every tick on a half-integer.
          // Never replace with stepSize.
          afterBuildTicks: (axis) => { axis.ticks = layout.cols.map((_, i) => ({ value: i })); },
          ticks: {
            autoSkip: false, maxRotation: 0, minRotation: 0, font: { size: 10, lineHeight: 1.5 },
            // Tick: the stage name over the column's dot count. The per-column-count
            // truncation stays when it fits the column's width; otherwise the full
            // name wraps onto a second line that ends in an ellipsis, never slanted.
            /** @this {AgingTickScale} @param {number} v */
            callback(v) {
              const c = layout.cols[v];
              if (!c) return '';
              const count = `(${c.items.length})`;
              const room = this.maxWidth / layout.cols.length - 2 * this.options.ticks.padding;
              const saved = this.ctx.font;
              this.ctx.font = `10px ${chartDefaults.font.family}`;
              const measure = (/** @type {string} */ text) => this.ctx.measureText(text).width;
              const short = truncStageName(c.name, layout.cols.length);
              let label = [short, count];
              if (measure(short) > room) {
                const lines = wrapToWidth(c.name, room, measure);
                label = [lines[0], ...(lines.length > 1 ? [truncateToWidth(this.ctx, lines.slice(1).join(''), room)] : []), count];
              }
              this.ctx.font = saved;
              return label;
            },
          },
          // No x-axis title — the columns label themselves; disclosures live in
          // the footnote below the chart.
        },
        y: {
          beginAtZero: true, suggestedMax: yTop,
          grid: { color: chartDefaults.grid },
          // Hours mode relabels only: ages stay in days, capped at one day, stepped in whole hours.
          ...(unit === 'hours' ? {
            max: HOURS_BELOW_DAYS,
            ticks: { color: chartDefaults.color, font: { size: 11 }, stepSize: niceStep(HOURS_BELOW_DAYS * 24 / 8) / 24, callback: (v) => `${fmtDuration(v, 'hours')}h` },
          } : { ticks: { color: chartDefaults.color, font: { size: 11 } } }),
          // When every dot is a calendar age, no age on the axis runs from a work start.
          title: { display: true, text: `Age in ${unit} (${estimatedCount === aged.length ? 'since created' : 'since work started'})`, color: chartDefaults.color, font: { size: 11 } },
        }
      }
    },
    plugins: [{
      // Background paint: whisper-alpha AA-style percentile zones (flag-gated,
      // AGING_BAND_ZONES) under everything, then column separators at the
      // half-integer x positions. The Unplaced column's separator is dashed +
      // darker so it reads as "outside the workflow" without a second tint.
      id: 'agingColumnPaint',
      beforeDatasetsDraw: (chart) => {
        // Read the CURRENT render's payload — never the build-time closure
        // (stale after an upsertChart morph).
        const { p50, p85, p95, layout } = chartRenderPayload.aging || {};
        if (!layout) return;
        const { ctx: c2, chartArea: ca, scales: { x, y } } = chart;
        c2.save();
        if (AGING_BAND_ZONES && p50 != null) {
          /** @param {number} v */
          const yPx = v => Math.min(ca.bottom, Math.max(ca.top, y.getPixelForValue(v)));
          // Two alpha tunings, one per theme. Dark = the approved whisper.
          // Light = the ActionableAgile reference look — AA is
          // light-themed and its zones are CLEARLY-present pastels, so the
          // fills step up rather than down; the red alpha drops relative to
          // green/amber because red over white is perceptually the strongest
          // AND covers the largest area (everything above the 95th), which
          // read as a pink wash at the dark tuning.
          /** @type {[number|null|undefined, number|null|undefined, string][]} */
          const zones = effectiveTheme() === 'light' ? [
            [0, p50, pctRgba(50, '0.10')],     // green: younger than half of delivered work
            [p85, p95, pctRgba(85, '0.12')],   // amber: past the 85th
            [p95, null, pctRgba(95, '0.06')],  // red: past the 95th → axis top
          ] : [
            [0, p50, pctRgba(50, '0.05')],     // green: younger than half of delivered work
            [p85, p95, pctRgba(85, '0.07')],   // amber: past the 85th
            [p95, null, pctRgba(95, '0.07')],  // red: past the 95th → axis top
          ];                                           // no p50–p85 fill: the "normal" region earns no ink
          // Test seam (like __mcConfFill): zone fills are canvas paint, so
          // expose what was drawn for assertion without pixel inspection.
          chart.canvas.__agingZoneFills = zones.map(z => z[2]);
          zones.forEach(([a, b, fill]) => {
            if (a == null) return;
            const y1 = b == null ? ca.top : yPx(b);
            const y2 = yPx(a);
            if (y2 <= y1) return;                      // fully-clamped zone → zero height, skip
            c2.fillStyle = fill;
            c2.fillRect(ca.left, y1, ca.right - ca.left, y2 - y1);
          });
        }
        for (let k = 1; k < layout.cols.length; k++) {
          const beforeUnplaced = layout.cols[k].kind === 'unplaced';
          c2.strokeStyle = beforeUnplaced ? chartTheme.neutral : chartDefaults.grid;
          c2.setLineDash(beforeUnplaced ? [4, 4] : []);
          c2.lineWidth = 1;
          const px = x.getPixelForValue(k - 0.5);
          c2.beginPath(); c2.moveTo(px, ca.top); c2.lineTo(px, ca.bottom); c2.stroke();
        }
        c2.setLineDash([]);
        c2.restore();
      }
    }, {
      // Dashed 50/85/95 band lines + right-gutter 'Nth · Xd' labels (the scatter
      // twin look), with the clamp invariant rotated to the y-axis: a band beyond
      // the ceiling clamps its LABEL to the gutter top with an ' ↑' suffix —
      // reported, never dropped. The conditional grey swatch keys calendar-age
      // dots; clamped labels stack below it.
      // At the phone turn the gutter holds ranks only: no clamped label and no
      // swatch, since #agingBandKey carries the values, the ↑ and the calendar-age key.
      id: 'agingPercentileLines',
      afterDraw: (chart) => {
        // Same payload contract as agingColumnPaint above (morph-safe).
        const { p50, p85, p95, hasEstimated, unit } = chartRenderPayload.aging || {};
        const { ctx: c2, chartArea: ca, scales: { y } } = chart;
        c2.save();
        c2.font = "600 11px 'JetBrains Mono', monospace";   // semibold: same annotation weight as every percentile label
        c2.textAlign = 'left';
        c2.textBaseline = 'middle';
        const ay = ca.top + 10;
        const phone = phoneContentPriorityMedia.matches;
        if (hasEstimated && !phone) {
          const sx = ca.right + 8;
          c2.fillStyle = chartTheme.neutralSoftRgba(0.5);
          c2.strokeStyle = chartTheme.neutral;
          c2.lineWidth = 1;
          c2.beginPath(); c2.arc(sx + 4, ay, 4, 0, 2 * Math.PI); c2.fill(); c2.stroke();
          c2.fillStyle = chartDefaults.color;
          c2.fillText('calendar age', sx + 14, ay);
        }
        if (p50 == null) { c2.restore(); return; }     // no bands: the footnote and the aria carry the reason
        const markers = [
          { p: 50, val: p50, color: pctHex(50) },
          { p: 85, val: p85, color: pctHex(85) },
          { p: 95, val: p95, color: pctHex(95) },
        ].filter(/** @returns {m is {p: number, val: number, color: string}} */ m => m.val != null).map(m => {
          const raw = y.getPixelForValue(m.val);
          return { ...m, raw, clamped: raw < ca.top };  // judged vs the LIVE scale — rounding-safe
        });
        // Dashed reference lines at the TRUE band values (the line is the data).
        markers.filter(m => !m.clamped).forEach(m => {
          c2.strokeStyle = m.color;
          c2.setLineDash([4, 4]);
          c2.lineWidth = 1.5;
          c2.beginPath(); c2.moveTo(ca.left, m.raw); c2.lineTo(ca.right, m.raw); c2.stroke();
          c2.setLineDash([]);
        });
        // Labels: clamped ones stack downward from the gutter top, one row each.
        // On-axis lines too close to tell apart share one label block centred on
        // them (delivered percentiles often cluster, e.g. p50≈p85). Blocks CASCADE
        // top down so each clears the row above it by a full row, starting below
        // the lowest fixed gutter row (the last clamped label, else the
        // calendar-age key), and shift back up if the last would run past the plot
        // bottom. Ties break larger-percentile-higher so the stack reads in value order.
        const clamped = phone ? [] : markers.filter(m => m.clamped);
        const clampStart = ca.top + (hasEstimated ? 26 : 8);
        const onAxis = markers.filter(m => !m.clamped).sort((a, b) => a.raw - b.raw || b.p - a.p);
        const blocks = groupCloseBands(onAxis, m => m.raw).map(g => ({
          rows: pctileGroupRows(g, unit, phone ? 'rank' : 'full'),
          y: (g[0].raw + g[g.length - 1].raw) / 2,
          p: Math.max(...g.map(m => m.p)),
          lowP: Math.min(...g.map(m => m.p)),
        }));
        let prevBottom = clamped.length ? clampStart + (clamped.length - 1) * 14
          : hasEstimated && !phone ? ay : ca.top - PCTILE_LABEL_ROW;
        blocks.forEach(k => {
          const half = (k.rows.length - 1) * PCTILE_LABEL_ROW / 2;
          k.y = Math.max(k.y, prevBottom + PCTILE_LABEL_ROW + half);
          prevBottom = k.y + half;
        });
        const overflow = blocks.length ? Math.max(0, prevBottom - ca.bottom) : 0;   // the last block's bottom row
        [
          ...clamped.map((m, i) => ({
            rows: [scatterBandLabel({ p: m.p, val: m.val, beyond: true }, unit)], y: clampStart + i * 14, p: m.p, lowP: m.p,
          })),
          ...blocks.map(k => ({ ...k, y: k.y - overflow })),
        ].sort((a, b) => a.lowP - b.lowP).forEach(k => {
          c2.fillStyle = pctText(k.p);
          k.rows.forEach((row, r) => c2.fillText(row, ca.right + 8, k.y + (r - (k.rows.length - 1) / 2) * PCTILE_LABEL_ROW));
        });
        c2.restore();
      }
    }, {
      // Re-derives the gutter and the image's key on a real size change so crossing
      // the phone turn can't leave the build-time ones stale. Chart.js fires `resize`
      // before its re-layout reads options.layout.padding, so the write needs no update().
      id: 'agingGutterResize',
      resize: (chart) => {
        chart.options.layout = { padding: agingLayoutPadding(chart.canvas, chartRenderPayload.aging || {}) };
        agingExportKey(chart, chartRenderPayload.aging?.keyLines ?? []);
      },
    }, coachHighlightPlugin('aging')]
  };
  upsertChart('aging', ctx, config);

  // Fill the hook's clamped list from the scale the chart ACTUALLY built: a band
  // value above the final axis max is exactly the plugin's raw < chartArea.top
  // draw-time predicate (getPixelForValue is monotone; pixel(max) === top). The
  // K-rule's inAxis set is NOT the same thing — suggestedMax headroom and tick
  // nicing can keep a K-excluded band on-axis, where it draws as a normal line.
  // upsertChart has synchronously mounted the chart before reading its scale.
  const yAxisMax = /** @type {AgingChart} */ (state.charts.aging).scales.y.max;
  state._agingLayout.clamped = [{ v: p50, n: '50th' }, { v: p85, n: '85th' }, { v: p95, n: '95th' }]
    .filter(b => b.v != null && b.v > yAxisMax).map(b => b.n);

  // The phone key: one item per band in rank order, a band past the built axis max
  // marked ↑ by scatterBandLabel, then the grey calendar-age dot's name. CSS shows
  // it at the phone turn only; textContent keeps every string inert. The same lines
  // go to the exported image through agingExportKey, so the key and the image agree.
  const keyEntries = [
    ...[{ p: 50, val: p50 }, { p: 85, val: p85 }, { p: 95, val: p95 }].flatMap(({ p, val }) =>
      val == null ? [] : [{ pct: `p${p}`, text: scatterBandLabel({ p, val, beyond: val > yAxisMax }, unit) }]),
    ...(hasEstimated ? [{ pct: null, text: 'calendar age' }] : []),
  ];
  chartRenderPayload.aging.keyLines = keyEntries.map(e => e.text);
  agingExportKey(/** @type {AgingChart} */ (state.charts.aging), chartRenderPayload.aging.keyLines);
  if (keyEl) {
    const items = keyEntries.map(({ pct, text }) => {
      const li = document.createElement('li');
      if (pct) {
        li.dataset.pct = pct;
        li.textContent = text;
      } else {
        const swatch = document.createElement('span');
        swatch.className = 'aging-band-swatch';
        swatch.setAttribute('aria-hidden', 'true');
        li.append(swatch, text);
      }
      return li;
    });
    keyEl.replaceChildren(...items);
    keyEl.hidden = items.length === 0;
  }

  // List items: the dots are canvas-only, so this button is the keyboard and touch route to
  // the same items. Assigned (not added) so a re-render never stacks a second handler.
  if (listBtn) {
    listBtn.hidden = false;
    listBtn.onclick = () => openAgingItemsPanel(points, refBands);
  }

  // x-axis label tooltip: set canvas.title to the full stage name when
  // the pointer hovers in the x-axis area below a truncated column tick.
  // The same canvas persists across upsertChart morphs; remove any prior handler
  // before re-registering (avoids stacking on repeated renders).
  detachAgingAxisTip(ctx);
  ctx._agingAxisTip = (e) => {
    const chart = state.charts.aging;
    if (!chart) return;
    const ca = chart.chartArea;
    const rect = ctx.getBoundingClientRect();
    const cssY = e.clientY - rect.top;
    if (cssY < ca.bottom || cssY > ca.bottom + 40) { ctx.title = ''; return; }
    const colIdx = Math.round(chart.scales.x.getValueForPixel(e.clientX - rect.left));
    if (colIdx < 0 || colIdx >= layout.cols.length) { ctx.title = ''; return; }
    const col = layout.cols[colIdx];
    const truncated = truncStageName(col.name, layout.cols.length);
    ctx.title = truncated !== col.name ? col.name : '';
  };
  ctx._agingAxisLeave = () => { ctx.title = ''; };
  ctx.addEventListener('mousemove', ctx._agingAxisTip);
  ctx.addEventListener('mouseleave', ctx._agingAxisLeave);
}

/** @param {number} parkedCount @returns {string} */
function agingParkedSentence(parkedCount) {
  if (!(parkedCount > 0)) return '';
  return parkedCount === 1 ? '1 of these items is parked in a To Do stage.'
    : `${parkedCount} of these items are parked in To Do stages.`;
}

/** @param {AgingBeyondSlePresentation} s @param {boolean} [showParked] @returns {string} */
function agingBeyondSleDetail(s, showParked = false) {
  const past = s.watch + s.act;
  const unit = s.unit === 'hours' ? 'hours' : 'days';
  let line = `${past} started and unfinished ${past === 1 ? 'item has' : 'items have'} aged past your 85th percentile cycle time of ${coachDuration(s.p85, unit)}`;
  if (s.act > 0) line += `, and ${s.act} ${s.act === 1 ? 'is' : 'are'} past the 95th of ${coachDuration(s.p95, unit)}`;
  line += '.';
  if (showParked) {
    const parked = agingParkedSentence(s.parkedCount);
    if (parked) line += ` ${parked}`;
  }
  // A calendar age since Created is never worded as time in progress.
  const estimated = s.estimatedCount;
  if (estimated > 0) {
    const which = estimated < past ? `${estimated} of these ages ${estimated === 1 ? 'is' : 'are'}`
      : past === 1 ? 'This age is' : 'All of these ages are';
    line += ` ${which} estimated from the creation date (work start unknown).`;
  }
  line += s.oldestEstimated
    ? ` The oldest was created about ${coachDuration(s.oldest, unit)} ago.`
    : ` The oldest started about ${coachDuration(s.oldest, unit)} ago.`;
  return line;
}

/** @param {AgingBeyondSlePresentation} s @returns {SafeHtml|string} */
function agingBeyondSleViz(s) {
  // Real bars: the at-risk items' ages, oldest-first (top 10 so the bars stay legible).
  // >= 1, not >= 2: a single at-risk item is a real fire, so it gets one honest full-width
  // bar rather than a blank viz cell that reads as broken next to the other fired cards.
  return (Array.isArray(s.atRiskAges) && s.atRiskAges.length >= 1) ? coachVizBars(s.atRiskAges.slice(0, 10)) : '';
}
