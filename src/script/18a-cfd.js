// ============================================================================
// CUMULATIVE FLOW DIAGRAM
// ============================================================================
// Two-band imports show the recorded Created-minus-departures envelope, including
// backlog. Old resolution dates can exclude reopened work; other closed outcomes
// also depart. This envelope need not equal current unfinished work.
// Transition imports use last-valid displayed-band entries, revising earlier
// allocation after backward moves while preserving the shared first-Done clock.
/** @param {readonly NormalizedIssue[]} [rows] @param {ForecastDateWindow|null} [window] @returns {CfdDailyBuckets|null} */
function cfdDailyBuckets(rows = state.filtered, window = state.dateRange) {
  // `rows` defaults to the global filtered set; renderCFDChart passes its
  // per-chart window via getChartRows('cfd').
  if (rows.length === 0) return null;
  const createdTs = rows.filter(r => r.created).map(r => +/** @type {Date} */ (r.created)).sort((a,b)=>a-b);
  if (createdTs.length === 0) return null;
  // Resolved + abandoned both leave the in-flight pool. We treat any "end
  // event" (Resolved or Status Category Changed-to-Done) as a departure, but
  // COMPLETIONS and CANCELLATIONS are tracked as separate streams (each row tagged
  // with `done`) so the drawn "Done" line is TRUE completions (isCompleted), never
  // a pooled departure count — the pooled number overstated Done vs Throughput/
  // the Delivered KPI by the cancelled-item count.
  const departures = rows
    .map(r => {
      // A departure must also be an arrival: the WIP band is cumC − cumDone − cumWithdrawn
      // over the SAME row set. createdTs already drops rows with no Created date, so a row
      // with a blank/unparseable Created but a valid Resolved (or SCC-done) would
      // be counted as a departure with no matching arrival — pushing the departed
      // total above cumC and rendering the WIP band BELOW zero (and corrupting the
      // "still some WIP?" right-edge heuristic). Jira normally always populates
      // Created; this guards the malformed-export case.
      if (!r.created) return null;
      // We use the EFFECTIVE category so a status-category override flows here too (e.g.
      // re-categorising "ready 4 testing" Done→Wait removes it from departures so it
      // stays in the WIP band), matching isWIP / the completion gate / the banner.
      const ec = effectiveStatusCategory(r);
      // A done item departs the in-flight pool at its COMPLETION date — the same
      // flow-aware getCompletionDate (first entry into Done for timeline imports)
      // that throughput / Monte Carlo bucket on, so the CFD Done line agrees with them.
      // Routing through getCompletionDate keeps the one
      // completion rule in lockstep, and on a timeline row prefers first-Done over the
      // lagging Resolved / last-move SCC.
      if (ec === 'done') { const cd = getCompletionDate(r); return cd ? { ts: +cd, done: isCompleted(r) } : null; }
      // Resolved but NOT currently in a done/abandoned category (e.g. a resolved item
      // reopened to WIP): keep the resolution date as its departure, matching prior behaviour.
      if (r.resolved) return { ts: +r.resolved, done: isCompleted(r) };
      // The Updated fallback lets a cancelled item from a transition export
      // lacking the Status Category Changed column still depart, instead of staying
      // pinned in the 2-band WIP forever.
      if (ec === 'abandoned') {
        const cd = getCompletionDateOrUpdated(r);
        return cd ? { ts: +cd, done: false } : null;
      }
      return null;
    })
    .filter(d => d != null);
  // departedTs = every recorded departure timestamp (not just deliveries/cancellations) —
  // drives the x-extent / "still some WIP?"
  // heuristic below, unchanged. completedTs/withdrawnTs split that set for bucketing.
  const departedTs   = departures.map(d => d.ts).sort((a,b)=>a-b);
  const completedTs  = departures.filter(d => d.done).map(d => d.ts).sort((a,b)=>a-b);
  const withdrawnTs  = departures.filter(d => !d.done).map(d => d.ts).sort((a,b)=>a-b);

  let minTs = createdTs[0];
  // Right edge: extend to today if there's any in-flight work, otherwise
  // stop at the last completion. This makes the rightmost gap (= current WIP)
  // visible rather than cliff-cut at the data's last interesting moment.
  let maxTs = Math.max(
    createdTs[createdTs.length - 1],
    departedTs.length ? departedTs[departedTs.length - 1] : 0
  );
  if (createdTs.length > departedTs.length) {
    // Still some WIP — extend to now so the current band height is honest.
    maxTs = Math.max(maxTs, Date.now());
  }
  // Clamp the x-extent to the chart's RESOLVED date window (`window`): the per-chart
  // override when set — INCLUDING a bound-less "All time" {from:null,to:null} that
  // intentionally ignores the global date — else the global filter. Reading
  // state.dateRange directly here clipped a per-chart "All time"/custom window back to
  // the global range, since the rows passed in are already windowed by the caller
  // (getChartRows). Null bounds skip the clamp and let the windowed rows define the span.
  if (window && window.from) minTs = Math.max(minTs, +window.from);
  if (window && window.to)   maxTs = Math.min(maxTs, +window.to);
  if (maxTs <= minTs) return null;

  const dayMs = MS_PER_DAY;
  // Bucket by LOCAL calendar day (matching throughput/MC), NOT UTC — otherwise a
  // completion near a day boundary lands in a different column here than on the
  // throughput/forecast charts east/west of UTC. startOfDay floors to local
  // midnight; the loop walks calendar days (DST-safe), mirroring gapFilledPeriodAxis.
  // ms-division below only SIZES the span (approximate across DST); the calendar walk
  // is the source of truth for the actual day boundaries.
  const startDay = startOfDay(new Date(minTs)).getTime();
  const endDay   = startOfDay(new Date(maxTs)).getTime();
  // Cap at 730 daily buckets (~2 years) so very-wide windows don't grind the chart
  // to a halt; left-truncate and report the omitted span via `.dropped` (mirrors
  // gapFilledPeriodAxis's contract) so renderCFDChart can disclose it
  // instead of a truncated series silently reading as the full dataset.
  const MAX_BUCKETS = 730;
  const span = Math.floor((endDay - startDay) / dayMs) + 1;
  let effectiveStart = startDay;
  let dropped = 0;
  if (span > MAX_BUCKETS) {
    dropped = span - MAX_BUCKETS;
    const e = new Date(endDay);
    e.setDate(e.getDate() - (MAX_BUCKETS - 1));
    e.setHours(0, 0, 0, 0);
    effectiveStart = e.getTime();
  }

  /** @type {CfdDailyBuckets} */ const buckets = [];
  let ci = 0, di = 0, wi = 0, cumC = 0, cumDone = 0, cumWithdrawn = 0;
  // Burn through events that happened before our visible window so the
  // cumulative counts start at the right offset — a CFD shouldn't restart
  // from zero just because we zoomed in.
  while (ci < createdTs.length && createdTs[ci] < effectiveStart) { cumC++; ci++; }
  while (di < completedTs.length && completedTs[di] < effectiveStart) { cumDone++; di++; }
  while (wi < withdrawnTs.length && withdrawnTs[wi] < effectiveStart) { cumWithdrawn++; wi++; }
  for (let d = new Date(effectiveStart); d.getTime() <= endDay; d.setDate(d.getDate() + 1), d.setHours(0, 0, 0, 0)) {
    const tEnd = periodEndMs(new Date(d.getTime()), 'day') - 1;   // exclusive next-midnight − 1 = last local instant of this day
    while (ci < createdTs.length && createdTs[ci] <= tEnd) { cumC++; ci++; }
    while (di < completedTs.length && completedTs[di] <= tEnd) { cumDone++; di++; }
    while (wi < withdrawnTs.length && withdrawnTs[wi] <= tEnd) { cumWithdrawn++; wi++; }
    buckets.push({ date: new Date(d.getTime()), created: cumC, done: cumDone, withdrawn: cumWithdrawn, wip: cumC - cumDone - cumWithdrawn });
  }
  if (dropped > 0) buckets.dropped = dropped;
  return buckets;
}

// ─── MULTI-BAND CFD (transition imports) ─────────────────────────────────────
// Reconstruct nested cumulative levels from each item's last-valid band entries.
// A forward move fills skipped thresholds; a return clears downstream entries and
// replaces the destination date, except band 0 always keeps Created. Unknown and
// same-band spans carry the previous band. The full timeline is walked before clipping.
// Band k's reconstructed width is L_k - L_{k+1}; the last width is L_{m-1}.
// `terminalFromIdx` names the first done/abandoned band for the right-edge heuristic.
// `closureByRow` supplies chart-local outcomes without changing source timelines.
// Intervals must retain supplied chronological order, including equal-time events.
/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow|null} window @param {(status: string) => number|null} bandIndexOf @param {number} m @param {number} [terminalFromIdx] @param {ReadonlyMap<NormalizedIssue, CfdClosure>|null} [closureByRow] @returns {CfdLevelBuckets|null} */
function cfdBandReconstruct(rows, window, bandIndexOf, m, terminalFromIdx = m - 1, closureByRow = null) {
  if (!rows || rows.length === 0 || m < 1) return null;
  const DAY = MS_PER_DAY;
  // One surviving entry per item per threshold keeps levels nested and nondecreasing.
  /** @type {number[][]} */
  const arrivalTs = Array.from({ length: m }, () => []);
  for (const r of rows) {
    if (!r.created) continue;                  // an arrival must also exist (mirrors cfdDailyBuckets)
    const createdMs = +r.created;
    if (isNaN(createdMs)) continue;
    // Walk the complete history before windowing: returns revise earlier allocation.
    /** @type {(number|null)[]} */ const entries = new Array(m).fill(null);
    entries[0] = createdMs;
    let previousBand = 0;
    const closure = closureByRow && closureByRow.get(r);
    const ivs = (r.flow && r.flow.intervals) || [];
    for (const iv of ivs) {
      if (iv.status == null) continue;
      const si = bandIndexOf(iv.status);
      if (si == null || si === previousBand) continue;
      if (closure && (iv.start >= closure.at || si >= terminalFromIdx)) continue;
      if (si < previousBand) {
        for (let k = si + 1; k < m; k++) entries[k] = null;
        if (si > 0) entries[si] = iv.start;
      } else {
        for (let k = previousBand + 1; k <= si; k++) entries[k] = iv.start;
      }
      previousBand = si;
    }
    if (closure) {
      for (let k = previousBand + 1; k <= closure.band; k++) entries[k] = closure.at;
    }
    entries.forEach((t, k) => { if (t != null) arrivalTs[k].push(t); });
  }
  if (arrivalTs[0].length === 0) return null;
  arrivalTs.forEach(a => a.sort((x, y) => x - y));

  // x-extent mirrors cfdDailyBuckets: created span, extended to `now` if any item
  // hasn't reached a TERMINAL band (still WIP), clamped to the chart's date window.
  // The terminal floor is the FIRST done/abandoned band (terminalFromIdx), NOT m-1:
  // canon order draws the abandoned band below Done, so arrivalTs[m-1] is the cancelled
  // count — reading it as "reached done" spuriously extends a fully-finished board to now
  // (and a >1-done-stage board undercounts the terminal pool). arrivalTs[terminalFromIdx]
  // counts items that reached the first terminal band OR BEYOND = every done + abandoned.
  let minTs = arrivalTs[0][0];
  const lastTop  = arrivalTs[0][arrivalTs[0].length - 1];
  const termTs   = (terminalFromIdx >= 0 && terminalFromIdx < m) ? arrivalTs[terminalFromIdx] : [];
  const lastDone = termTs.length ? termTs[termTs.length - 1] : 0;
  let maxTs = Math.max(lastTop, lastDone);
  if (arrivalTs[0].length > termTs.length) maxTs = Math.max(maxTs, Date.now());
  if (window && window.from) minTs = Math.max(minTs, +window.from);
  if (window && window.to)   maxTs = Math.min(maxTs, +window.to);
  if (maxTs <= minTs) return null;

  // Local-day calendar walk, matching cfdDailyBuckets (see the rationale there).
  // DAY still SIZES the span (approximate across DST); the walk is the source of truth.
  const startDay = startOfDay(new Date(minTs)).getTime();
  const endDay   = startOfDay(new Date(maxTs)).getTime();
  const MAX_BUCKETS = 730;                      // ~2yr daily cap, left-truncate (matches cfdDailyBuckets)
  const span = Math.floor((endDay - startDay) / DAY) + 1;
  let effectiveStart = startDay;
  let dropped = 0;
  if (span > MAX_BUCKETS) {
    dropped = span - MAX_BUCKETS;
    const e = new Date(endDay);
    e.setDate(e.getDate() - (MAX_BUCKETS - 1));
    e.setHours(0, 0, 0, 0);
    effectiveStart = e.getTime();
  }

  // One cumulative pointer per band; burn through pre-window arrivals so the lines
  // start at the right offset (a zoomed CFD shouldn't restart from zero).
  /** @type {number[]} */ const pi = new Array(m).fill(0);
  /** @type {number[]} */ const cum = new Array(m).fill(0);
  for (let k = 0; k < m; k++) {
    while (pi[k] < arrivalTs[k].length && arrivalTs[k][pi[k]] < effectiveStart) { cum[k]++; pi[k]++; }
  }
  /** @type {CfdLevelBuckets} */ const buckets = [];
  for (let d = new Date(effectiveStart); d.getTime() <= endDay; d.setDate(d.getDate() + 1), d.setHours(0, 0, 0, 0)) {
    const tEnd = periodEndMs(new Date(d.getTime()), 'day') - 1;
    for (let k = 0; k < m; k++) {
      while (pi[k] < arrivalTs[k].length && arrivalTs[k][pi[k]] <= tEnd) { cum[k]++; pi[k]++; }
    }
    buckets.push({ date: new Date(d.getTime()), levels: cum.slice() });
  }
  // Left-truncation disclosure (mirrors cfdDailyBuckets / gapFilledPeriodAxis's
  // `.dropped` contract) so renderCFDChart's multi-band footnote can say so out loud.
  if (dropped > 0) buckets.dropped = dropped;
  return buckets;
}

// Beyond this many occupied stages, collapse to phase bands for readability — a fresh
// CSV/transition import seeds one stage per status, unreadable as 28 slivers.
const CFD_MAX_STAGE_BANDS = 8;
// LIVE path only: when the board's COLUMNS are known (state.liveBoardConfig), band by them and
// fold renamed/retired statuses into their column, so a 28-status board draws its ~8-11 real
// columns instead of collapsing to phases (AA/Nave show every board column). Real boards
// top out at ~11 columns; the higher cap (vs the per-status 8) is deliberate — column count is
// bounded by the board, status count is not. Above this a column-banded board phase-folds too.
const CFD_MAX_COLUMN_BANDS = 14;
// abandoned → 'Cancelled': the collapsed view merges potentially several terminal stages
// (Won't Do, Rejected, …) into one band, so it can't echo a single user name; it uses the
// umbrella term, matching the aria's roll-up "cancelled" clause and the abandoned-category
// superset (the band holds both committed-then-killed and discarded items).
const CFD_CATEGORY_LABEL = { todo: 'Backlog', active: 'In Progress', wait: 'Waiting', done: 'Done', abandoned: 'Cancelled' };

// One home for the CFD band colour-string format + the "+30 toward white" border
// (edge separation), shared by the multi-band assignBandColors ramp and the 2-band
// render so the two paths can't drift. Input is a final [r,g,b] triple.
/** @param {readonly number[]} rgb @param {number} a @returns {string} */
const cfdCatFill = (rgb, a) => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
/** @param {readonly number[]} rgb @returns {string} */
const cfdCatEdge = (rgb) => { const e = rgb.map(c => Math.min(255, c + 30)); return `rgb(${e[0]}, ${e[1]}, ${e[2]})`; };

// Assign each band a fill/border colour: its category's base, spread across a
// lightness ramp when a category owns several consecutive bands so adjacent bands
// stay visually distinct. Mutates the band objects in place.
/** @param {CfdBand[]} bands @returns {void} */
function assignBandColors(bands) {
  /** @type {Record<string, number>} */ const perCat = {};
  bands.forEach(b => { const key = String(b.category); perCat[key] = (perCat[key] || 0) + 1; });
  /** @type {Record<string, number>} */ const seen = {};
  bands.forEach(b => {
    const key = String(b.category);
    const base = catRgb(key in CFD_CATEGORY_LABEL ? key : 'active');
    const n = perCat[key];
    const j = (seen[key] || 0); seen[key] = j + 1;
    const shift = n > 1 ? (j / (n - 1) - 0.5) * 40 : 0;   // ±20 toward white/black
    const rgb = base.map(c => Math.max(0, Math.min(255, Math.round(c + shift))));
    b.fill = cfdCatFill(rgb, 0.55);
    b.border = cfdCatEdge(rgb);
  });
}

// LIVE column-banding (Part B of "CFD bands by column"). When the board's columns are known
// (state.liveBoardConfig), group the workflow definition's ORDERED occupied stages into one band
// per board COLUMN, in board order, folding renamed/retired "orphan" statuses (in the changelog but
// no longer a board column) into the column they sit next to in workflow order. A column SPLIT into
// per-category sub-stages by the seed (e.g. an "In Progress" holding both active and wait statuses)
// merges back into ONE column band — the active/wait split is Flow-Efficiency-only, off the CFD.
// Returns { bandsMeta:[{name,category}], stageToBand:Map(stageIdx→bandIdx) } or null to fall through
// to the per-status stage / phase-fold paths. A column SPLIT into per-category sub-stages takes the
// MOST-ADVANCED (canon-max) category among them, so a column that holds a done/abandoned status is
// correctly treated as terminal (terminalFromIdx + cfdBandRoleTotals depend on this — taking the
// first/canon-least sub-stage would mislabel a mixed "Done" column as WIP and lie about completions).
// The column→band map is STABLE (keyed by column name), so a user-reordered, non-contiguous column
// still resolves to its ONE band rather than opening a duplicate.
/** @param {LiveWorkflow["stages"]} stages @param {readonly number[]} occStageIdx @param {CfdBoardShape} liveBoardConfig @returns {{bandsMeta: CfdBand[], stageToBand: Map<number, number>}|null} */
function cfdColumnBands(stages, occStageIdx, liveBoardConfig) {
  /** @type {Map<string, string>} */ const statusToCol = new Map();
  (liveBoardConfig.columns || []).forEach(col => {
    const cn = String((col && col.name) || '').trim() || 'Column';
    ((col && col.statusNames) || []).forEach(s => { const k = String(s); if (!statusToCol.has(k)) statusToCol.set(k, cn); });
  });
  if (statusToCol.size === 0) return null;                 // no mapped columns → nothing to band by
  // A stage belongs to a column if any of its statuses is a current board-column status; else it's an
  // orphan (renamed/retired). Board-column stages from the seed carry exactly one column's statuses.
  const columnNameOf = (/** @type {LiveWorkflow['stages'][number]} */ st) => {
    for (const s of (st.statuses || [])) { const k = String(s); if (statusToCol.has(k)) return statusToCol.get(k); }
    return null;
  };
  // Canon order todo<active<wait<done<abandoned: a column's category is the furthest phase it reaches.
  const canonOrder = /** @type {readonly unknown[]} */ (WORKFLOW_CANON_CATEGORIES);
  /** @param {unknown} a @param {unknown} b @returns {unknown} */
  const moreAdvanced = (a, b) => (canonOrder.indexOf(b) > canonOrder.indexOf(a) ? b : a);
  /** @type {CfdBand[]} */ const bandsMeta = [];
  /** @type {Map<number, number>} */ const stageToBand = new Map();
  /** @type {Map<string, number>} */ const colToBand = new Map();                             // column name → band index (STABLE, not by adjacency)
  /** @type {number[]} */ const leadingOrphans = [];                               // orphan stages before the first column opens
  let curBand = -1;
  for (const si of occStageIdx) {                          // occStageIdx is in workflow (board) order
    const colName = columnNameOf(stages[si]);
    if (colName != null) {
      let b = colToBand.get(colName);
      if (b === undefined) {                               // first sight of this column → open a band
        b = bandsMeta.length;
        colToBand.set(colName, b);
        bandsMeta.push({ name: colName, category: stages[si].category });
        // Flush leading orphans into the first column band, folding their categories via
        // moreAdvanced like the split path below — else a more-advanced leading orphan
        // (e.g. a done stage a user reordered BEFORE a to-do column) leaves the band
        // mis-categorised as to-do and undercounts its terminal items.
        leadingOrphans.forEach(o => {
          stageToBand.set(o, /** @type {number} */ (b));
          bandsMeta[/** @type {number} */ (b)].category = moreAdvanced(bandsMeta[/** @type {number} */ (b)].category, stages[o].category);
        });
        leadingOrphans.length = 0;
      } else {                                             // split / non-contiguous sub-stage → most-advanced wins
        bandsMeta[b].category = moreAdvanced(bandsMeta[b].category, stages[si].category);
      }
      curBand = b;
      stageToBand.set(si, b);                              // column or same-column split → that column's band
    } else if (curBand < 0) {
      leadingOrphans.push(si);                             // orphan before any column → defer to the first band
    } else {
      stageToBand.set(si, curBand);                        // orphan → fold into the preceding column
      bandsMeta[curBand].category = moreAdvanced(bandsMeta[curBand].category, stages[si].category);  // …and its category, same as the split/leading paths
    }
  }
  if (bandsMeta.length === 0) return null;                 // all orphans, no column opened → degrade
  return { bandsMeta, stageToBand };
}

// Decide the CFD bands for a TRANSITION import and reconstruct the multi-band CFD.
// Returns band data, {unavailable: reason}, or null to degrade
// to the 2-band cfdDailyBuckets (snapshot/[CHART] import, no timeline, or <2 bands).
// Bands are the workflow definition's ordered stages that any windowed item actually
// passed through, plus terminal stages required to account for GitHub closures. When occupied stages exceed CFD_MAX_STAGE_BANDS,
// collapse to one band per PHASE in canon order — To Do / In Progress / Done / (Cancelled),
// with wait FOLDED into the In Progress phase (Wait is Flow-Efficiency-only, never a CFD band).
// The view upgrades to per-stage automatically once the user merges renamed statuses.
/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow|null} window @returns {CfdStageBandsResult|null} */
function cfdStageBands(rows, window) {
  if (state.inputFormat !== 'transitions') return null;
  if (!rows || rows.length === 0) return null;
  const closureUnavailable = 'Cumulative flow unavailable: some GitHub cards have an unknown closure outcome or unusable dates. Check their state, close reason and dates in GitHub, then reload the Project.';
  /** @type {Map<NormalizedIssue, {at: number, category: 'done'|'abandoned'}>} */
  const closureByRow = new Map();
  for (const r of rows) {
    if (!isGithubRow(r)) continue;
    const github = /** @type {{state?: unknown}} */ (r.github);
    if (github.state === 'OPEN') continue;
    if (github.state !== 'CLOSED') return { unavailable: closureUnavailable };
    const category = isCompleted(r) ? 'done' : isCancelled(r) ? 'abandoned' : null;
    const departure = category === 'done' ? getCompletionDate(r) : getCompletionDateOrUpdated(r);
    if (category == null || r.created == null || !Number.isFinite(+r.created) ||
        departure == null || !Number.isFinite(+departure) || +departure < +r.created) {
      return { unavailable: closureUnavailable };
    }
    closureByRow.set(r, { at: +departure, category });
  }
  const githubClosureAccounting = closureByRow.size > 0;
  const historyUnavailable = 'Cumulative flow unavailable: some items have unusable status-history dates. Check Created and transition dates, then reload the data.';
  for (const r of rows) {
    if (closureByRow.has(r) || !isCompleted(r) || !r.flow || r.flow.completedMs == null) continue;
    const departure = getCompletionDate(r);
    if (r.created == null || !Number.isFinite(+r.created) || departure == null ||
        !Number.isFinite(+departure) || +departure < +r.created) return { unavailable: historyUnavailable };
    closureByRow.set(r, { at: +departure, category: 'done' });
  }
  const chartNow = Date.now();
  /** @type {NormalizedIssue[]} */
  const chartRows = [];
  for (const r of rows) {
    if (!isCompleted(r) && !isCancelled(r) && r.flow && r.flow.completedMs != null) {
      const createdMs = r.created == null ? NaN : +r.created;
      if (!Number.isFinite(createdMs) || !Number.isFinite(r.flow.completedMs) ||
          !Array.isArray(r.transitions) || r.transitions.length === 0 || (r.invalidTransitionRows ?? 0) > 0 ||
          r.transitions.some(t => !t || !Number.isFinite(t.at) || t.at < createdMs || t.at > chartNow ||
            typeof t.from !== 'string' || typeof t.to !== 'string')) return { unavailable: historyUnavailable };
      // Normalization may cap reopened work at stale Resolution. Recover only this chart's dates.
      const intervals = statusIntervalsFromTransitions(r.transitions, r.created, chartNow, r.status);
      chartRows.push({ ...r, flow: { ...r.flow, intervals } });
    } else {
      chartRows.push(r);
    }
  }
  const def = state.workflowDefinition;
  const stages = (def && def.stages) || [];
  if (stages.length === 0) return null;
  const stageIndexOf = state.stageIndexOf || (() => null);

  if (chartRows.some(r => r.flow?.intervals != null &&
      (!Array.isArray(r.flow.intervals) || r.flow.intervals.length > 0))) {
    for (const r of chartRows) {
      const createdMs = r.created == null ? NaN : +r.created;
      const intervals = r.flow && r.flow.intervals;
      if (!Number.isFinite(createdMs) || (intervals != null && !Array.isArray(intervals))) {
        return { unavailable: historyUnavailable };
      }
      let previousStart = createdMs;
      for (const iv of intervals || []) {
        if (!iv || !Number.isFinite(iv.start) || !Number.isFinite(iv.end) || iv.end < iv.start ||
            iv.start < createdMs || iv.start < previousStart) return { unavailable: historyUnavailable };
        previousStart = iv.start;
      }
    }
  }

  const requiredCategories = new Set(Array.from(closureByRow.values(), c => c.category));
  /** @type {boolean[]} */ const occupied = new Array(stages.length).fill(false);
  let anyTimeline = false;
  for (const r of chartRows) {
    const ivs = (r.flow && r.flow.intervals) || [];
    if (ivs.length) anyTimeline = true;
    for (const iv of ivs) {
      if (iv.status == null) continue;
      const si = stageIndexOf(iv.status);
      if (si != null && si >= 0 && si < stages.length) occupied[si] = true;
    }
  }
  if (!anyTimeline) return null;                         // no intervals → not a real timeline
  if (!stages.some((st, i) => occupied[i] && st.category !== 'done' && st.category !== 'abandoned')) return null;
  /** @type {Set<number>} */ const retained = new Set();
  for (const category of requiredCategories) {
    const si = stages.findIndex(st => st.category === category);
    if (si >= 0) retained.add(si);
  }
  const occStageIdx = stages.map((_, i) => i).filter(i => occupied[i] || retained.has(i));
  if (!closureByRow.size && occStageIdx.length < 2) return null;               // 0/1 band == the 2-band view; degrade

  /** @type {CfdBand[]} */ let bandsMeta;
  /** @type {(status: string) => number|null} */ let bandIndexOf;
  /** @type {CfdStageBands['mode']} */ let mode;
  // Resolve a status name → its band via a stageIndex→band Map (shared by the column +
  // stage modes below; the category mode maps differently). null = the status maps to no
  // stage, or the stage to no band.
  const bandIndexFromMap = (/** @type {ReadonlyMap<number, number>} */ stageToBand) => (/** @type {string} */ name) => {
    const si = stageIndexOf(name);
    if (si == null) return null;
    const b = stageToBand.get(si);
    return b === undefined ? null : b;
  };
  // LIVE path: the board's columns are known, so band by them (folding renamed/retired statuses into
  // their column) rather than one-band-per-status — this is what lets a 28-status board draw its ~11
  // real columns. Falls through (to stage / phase-fold) when there's no board config, when column
  // banding would yield <2 bands, or when even the columns exceed the readability cap.
  const colBands = state.liveBoardConfig ? cfdColumnBands(stages, occStageIdx, /** @type {CfdBoardShape} */ (state.liveBoardConfig)) : null;
  if (colBands && colBands.bandsMeta.length >= 2 && colBands.bandsMeta.length <= CFD_MAX_COLUMN_BANDS) {
    mode = 'column';
    bandsMeta = colBands.bandsMeta;
    bandIndexOf = bandIndexFromMap(colBands.stageToBand);
  } else if (occStageIdx.length <= CFD_MAX_STAGE_BANDS) {
    mode = 'stage';
    /** @type {Map<number, number>} */ const stageToBand = new Map();
    occStageIdx.forEach((si, b) => stageToBand.set(si, b));
    bandsMeta = occStageIdx.map(si => ({ name: stages[si].name, category: stages[si].category }));
    bandIndexOf = bandIndexFromMap(stageToBand);
  } else {
    mode = 'category';
    // "Wait"/"Queue" is a Flow-Efficiency concept, NEVER a CFD band (AA/Nave/Vacanti/Jira-native
    // canon). When too many statuses force the collapsed view, fold
    // wait INTO the active "In Progress" phase so it reads To Do / In Progress / Done / (Cancelled),
    // never a "Waiting" band that's OUR taxonomy rather than the team's board. The active/wait split
    // stays Flow-Efficiency-only (getActiveTime / Flow Efficiency), off the CFD. Folding is band-only:
    // cfdBandRoleTotals still classifies active|wait → wip, so the headline/aria/footer totals are
    // byte-identical; only the drawn band structure loses the separate wait lane.
    const cfdPhase = (/** @type {unknown} */ c) => (c === 'wait' ? 'active' : c);
    /** @type {readonly (keyof typeof CFD_CATEGORY_LABEL)[]} */
    const PHASE_ORDER = ['todo', 'active', 'done', 'abandoned'];   // canon order, wait ⊂ active
    const presentPhases = PHASE_ORDER.filter(p => occStageIdx.some(si => cfdPhase(stages[si].category) === p));
    /** @type {Map<unknown, number>} */
    const catToBand = new Map(presentPhases.map((p, b) => [p, b]));
    bandsMeta = presentPhases.map(p => ({ name: CFD_CATEGORY_LABEL[p] || p, category: p }));
    bandIndexOf = (name) => {
      const si = stageIndexOf(name);
      if (si == null || si < 0 || si >= stages.length) return null;
      const b = catToBand.get(cfdPhase(stages[si].category));
      return b === undefined ? null : b;
    };
  }

  let virtualTerminalBands = false;
  for (const category of requiredCategories) {
    if (bandsMeta.some(b => b.category === category)) continue;
    const abandonedIdx = bandsMeta.findIndex(b => b.category === 'abandoned');
    const at = category === 'done' && abandonedIdx >= 0 ? abandonedIdx : bandsMeta.length;
    bandsMeta.splice(at, 0, { name: CFD_CATEGORY_LABEL[category], category });
    const previousIndexOf = bandIndexOf;
    bandIndexOf = name => {
      const b = previousIndexOf(name);
      return b == null ? null : b >= at ? b + 1 : b;
    };
    virtualTerminalBands = true;
  }

  // A single band is just the created envelope (no Done floor, no WIP split) — strictly
  // less informative than the 2-band view. This happens in category mode when every
  // occupied stage shares ONE category (e.g. a team-managed board where nothing matched
  // To Do/Done so all statuses defaulted to 'active'). Degrade rather than draw it.
  if (bandsMeta.length < 2) return null;

  // The completion floor is the FIRST done/abandoned band (canon order: done, then
  // abandoned), so the x-extent's "still-WIP?" test counts the real terminal pool — not
  // the last band, which is the abandoned floor. -1 (no terminal band) → all in flight.
  const terminalFromIdx = bandsMeta.findIndex(b => b.category === 'done' || b.category === 'abandoned');
  if (closureByRow.size && bandsMeta.some((b, i) => i > terminalFromIdx && b.category !== 'done' && b.category !== 'abandoned')) {
    return { unavailable: 'Cumulative flow unavailable: terminal bands precede active work. Put Done and Cancelled after active stages in the workflow editor.' };
  }
  /** @type {Map<NormalizedIssue, CfdClosure>} */
  const closureBands = new Map();
  for (const [row, closure] of closureByRow) {
    closureBands.set(row, { at: closure.at, band: bandsMeta.findIndex(b => b.category === closure.category) });
  }
  const buckets = cfdBandReconstruct(chartRows, window, bandIndexOf, bandsMeta.length, terminalFromIdx, closureBands);
  if (!buckets || buckets.length === 0) return null;
  assignBandColors(bandsMeta);
  // Surface the left-truncation disclosure so renderCFDChart's multi-band footnote
  // can say so out loud.
  return { bands: bandsMeta, buckets, mode, statusCount: occStageIdx.length, dropped: buckets.dropped || 0, closureAccounting: githubClosureAccounting, virtualTerminalBands };
}

// Latest-day role totals use reconstructed band widths, never band position.
// Backlog includes returned work. Cancelled can lie below Done; subtracting the next
// level prevents its skipped Done threshold from counting as delivery.
/** @param {readonly CfdBand[]} bands @param {readonly number[]} levels */
function cfdBandRoleTotals(bands, levels) {
  const thick = (/** @type {number} */ k) => levels[k] - (levels[k + 1] ?? 0);
  let completed = 0, wip = 0, abandoned = 0, backlog = 0;
  for (let k = 0; k < bands.length; k++) {
    const c = bands[k].category;
    if (c === 'done') completed += thick(k);
    else if (c === 'active' || c === 'wait') wip += thick(k);
    else if (c === 'abandoned') abandoned += thick(k);
    else if (c === 'todo') backlog += thick(k);
  }
  return { completed, wip, abandoned, backlog };
}

// The CFD tooltip's per-bucket headline decomposition, derived from CATEGORY (via
// cfdBandRoleTotals), NOT from levels[m-1]. The bottom band is the abandoned
// floor, so a `Done = levels[m-1]` read would announce the cancelled count as Done (and
// a >1-done-stage workflow would undercount Done to its LAST done band). `inFlight` is the
// active+wait WIP (cfdBandRoleTotals.wip), matching `isWIP` and the chart's aria-label so
// "in flight (work in progress)" reads the SAME on both surfaces. (Lumping
// the todo backlog in here — created − done − cancelled — would disagree with the aria by
// the backlog count.) `backlog` (the todo bands) is surfaced as its OWN footer
// term so the decomposition still closes: created = backlog + inFlight + done + cancelled.
/** @param {readonly CfdBand[]} bands @param {readonly number[]} levels */
function cfdBandSummary(bands, levels) {
  const { completed, wip, abandoned, backlog } = cfdBandRoleTotals(bands, levels);
  const created = levels[0] || 0;
  return { created, done: completed, inFlight: wip, backlog, cancelled: abandoned };
}

// Render the N-band CFD from cfdStageBands(). Datasets are drawn bottom (last/done
// band) → top (first/backlog band) so Chart.js stacks the WIP bands above Done, the
// same fill:'-1' chain the 2-band view uses. Each band's plotted value is its
// reconstructed count (L_k − L_{k+1}); stacked, the top edge = cumulative created.
/** @param {HTMLCanvasElement} ctx @param {CfdStageBands} multi @returns {void} */
function renderMultiBandCFD(ctx, multi) {
  const { bands, buckets } = multi;
  const m = bands.length;
  const cfdFmt = fmtShortDate;
  const last = buckets[buckets.length - 1];
  const { completed, wip, abandoned, backlog } = cfdBandRoleTotals(bands, last.levels);
  // "in flight" = active+wait WIP (matches the footer + isWIP); backlog + cancelled are
  // their own clauses so the spoken summary mirrors the tooltip footer's decomposition.
  const backlogClause = backlog > 0 ? `, ${backlog} in backlog` : '';
  const abandonedClause = abandoned > 0 ? `, ${abandoned} cancelled` : '';
  // Name the unit by mode so the spoken label matches what's drawn: board columns (live), workflow
  // stages (per-status), or phases (the collapsed fold).
  const unit = multi.virtualTerminalBands ? 'bands' : multi.mode === 'column' ? 'board columns' : multi.mode === 'category' ? 'phases' : 'workflow stages';
  ctx.setAttribute('aria-label',
    `Cumulative flow diagram from ${cfdFmt(buckets[0].date)} to ${cfdFmt(last.date)}, ${m} ${unit} (${bands.map(b => b.name).join(', ')}). As of the latest day: ${completed} completed, ${wip} in flight (work in progress)${backlogClause}${abandonedClause}.`);

  const datasets = [];
  for (let k = m - 1; k >= 0; k--) {
    const band = bands[k];
    datasets.push({
      label: band.name,
      // ?? 0 (not || 0): for the top band k+1 === m is out of bounds (undefined → 0); a
      // real interior level of 0 must NOT be coerced (it already subtracts to 0, but ?? is
      // the precise intent and stays correct if the level structure ever changes).
      data: buckets.map(b => ({ x: b.date, y: b.levels[k] - (b.levels[k + 1] ?? 0) })),
      fill: k === m - 1 ? 'origin' : '-1',
      backgroundColor: band.fill,
      borderColor: band.border,
      borderWidth: 1.2,
      pointRadius: 0,
      tension: 0,
    });
  }

  upsertChart('cfd', ctx, {
    type: 'line',
    data: { datasets },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        // reverse:true so the legend reads top→bottom (Backlog … Done), matching the
        // visual stack, even though datasets are emitted bottom-first for the fill chain.
        legend: { position: 'top', align: 'end', reverse: true, labels: { boxWidth: 12, padding: 8 } },
        tooltip: {
          mode: 'index', intersect: false,
          callbacks: {
            title: (/** @type {readonly CfdTooltipItem[]} */ items) => items.length ? fmtFullDate(new Date(items[0].parsed.x)) : '',
            label: (/** @type {CfdTooltipItem} */ item) => `${item.dataset.label}: ${(item.parsed.y || 0).toLocaleString()}`,
            footer: (/** @type {readonly CfdTooltipItem[]} */ items) => {
              // Guard the bucket index defensively, mirroring the 2-band label callback
              // (`const b = buckets[idx]; if (!b) return ''`).
              const b = items.length ? buckets[items[0].dataIndex] : null;
              if (!b) return '';
              // Category-derived (NOT levels[m-1], which is the abandoned floor).
              // "In flight" = active+wait WIP (matches the aria + isWIP); backlog is its own
              // term so the line closes: created = backlog + in flight + done + cancelled.
              const s = cfdBandSummary(bands, b.levels);
              const parts = [`Created ${s.created.toLocaleString()}`];
              if (s.backlog > 0) parts.push(`Backlog ${s.backlog.toLocaleString()}`);
              parts.push(`In flight ${s.inFlight.toLocaleString()}`);
              parts.push(`Done ${s.done.toLocaleString()}`);
              if (s.cancelled > 0) parts.push(`${s.cancelled.toLocaleString()} cancelled`);
              return parts.join(' · ');
            }
          }
        }
      },
      scales: {
        x: { type: 'time', time: { unit: 'week' }, ticks: { autoSkip: true, maxTicksLimit: 10 }, grid: { color: chartDefaults.grid }, title: { display: true, text: 'Date', color: chartDefaults.color, font: { size: 11 } } },
        y: { stacked: true, beginAtZero: true, grid: { color: chartDefaults.grid }, ticks: { precision: 0 }, title: { display: true, text: 'Cumulative items', color: chartDefaults.color, font: { size: 11 } } }
      }
    }
  });
}

const CFD_DEFAULT_TIP = 'Bands show how work is distributed through the workflow. Read the legend for backlog, active work and outcomes; the footnote explains the available history.';
const CFD_TWO_BAND_CSV_NOTE = "Two bands only, created and resolved: per-stage bands need each item's status history, which the standard one-row-per-issue Jira CSV doesn't include. Export Status Transitions or connect the API. Cancelled items are withdrawn from the board and shown as neither Done nor in flight.";
function renderCFDChart() {
  // The info button carries the method note on the multi-band path only; every other path restores the default.
  const tipButton = document.querySelector('#cfdCard .info-btn[aria-label="How to read the Cumulative Flow Diagram"]');
  if (tipButton) tipButton.setAttribute('data-tip', state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : CFD_DEFAULT_TIP);
  if (state.githubRepository) {
    const foot = document.getElementById('cfdFootnote');
    if (foot) { foot.hidden = true; foot.textContent = ''; }
    renderEmpty('cfd', /** @type {HTMLCanvasElement|null} */ (document.getElementById('cfdChart')), { rest: GITHUB_REPOSITORY_NO_STAGES });
    return;
  }
  if (deferChartBuild('cfd')) return;
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById('cfdChart'));
  if (!ctx) return;
  const fn = document.getElementById('cfdFootnote');
  if (fn) fn.hidden = false;
  // Both the multi-band and 2-band paths read these rows; a card with no record of its
  // current Status has no dated place in any band, so it is left out, never backfilled.
  const rows = beginChartRender('cfd').filter(r => !isStatusUnrecorded(r));
  const cfdWindow = chartWindow('cfd') || state.dateRange;
  // One place for the left-truncation disclosure — used by both the multi-band and
  // 2-band footnotes and the 2-band aria. `kept` is the ACTUAL drawn bucket count (= the
  // builders' MAX_BUCKETS when truncated), read from the array so the copy can't drift from
  // the cap the way a hardcoded "730" would — mirrors the axis.length pattern in the bug subtitle.
  /** @param {number} kept @param {number} [dropped] */
  const droppedNote = (kept, dropped = 0) => (dropped > 0 ? ` Showing the most recent ${kept.toLocaleString()} days (${dropped.toLocaleString()} earlier omitted).` : '');

  // Transition imports carry the changelog → an N-band per-stage CFD. Everything else
  // (snapshot / [CHART] totals, no timeline) degrades to the 2-band view below.
  const multi = cfdStageBands(rows, cfdWindow);
  if (multi && multi.unavailable) {
    // A hidden footnote holds no text: page-text guards read hidden nodes too.
    if (fn) { fn.hidden = true; fn.textContent = ''; }
    renderEmpty('cfd', ctx, { rest: multi.unavailable });
    return;
  }
  if (multi) {
    // Echo the user's OWN stage name(s) for the non-completion floor — the coloured band's
    // legend uses band.name, so the footnote must match it, not a hardcoded "Cancelled".
    // (The aria's COUNT clause stays the umbrella "cancelled" because it SUMS these bands;
    // here we describe the bands themselves, so we can name each. Stage mode only — the
    // category-collapse footnote below never appends this tail.)
    const abandonedNames = multi.bands.filter(b => b.category === 'abandoned').map(b => b.name);
    const hasDone = multi.bands.some(b => b.category === 'done');
    // Definite "the" (not "a") — we point at the SPECIFIC band(s) drawn here, and it
    // sidesteps a/an for vowel-initial stage names ("the Invalid band", not "a Invalid band").
    let abandonedTail = '';
    if (abandonedNames.length === 1) {
      abandonedTail = `, with the ${abandonedNames[0]} band below it`;
    } else if (abandonedNames.length > 1) {
      const last = abandonedNames[abandonedNames.length - 1];
      abandonedTail = `, with the ${abandonedNames.slice(0, -1).join(', ')} and ${last} bands below it`;
    }
    // Name the floor by ROLE, not position OR colour — like the aria, the footnote must
    // hold for any workflow (a board where nothing reached a Done stage has no Done band
    // to point at, so don't claim one), and a colour word would be a poor cue under the
    // appearance palette anyway, so refer to its category rather than its hue.
    const doneClause = hasDone
      ? `the Done band is cumulative completions${abandonedTail}.`
      : `no items have reached a Done stage yet${abandonedTail}.`;
    // Left-truncation disclosure — a wide-span board that tripped the 730-day
    // cap must say so in the footnote (renderMultiBandCFD can't reach multi.dropped, so append here).
    const droppedClause = droppedNote(multi.buckets.length, multi.dropped);
    const bandsNote = ' The info button explains how they are built.';
    if (fn) {
      /** @type {string} */
      let method;
      if (multi.closureAccounting) {
        fn.textContent = 'Bands come from Status history and issue closure.' + bandsNote + droppedClause;
        method = 'Cumulative flow from Status history and issue closure. Completed issues leave active work at their delivery date; not-delivered issues leave at closure, or at their last update when GitHub gives no close date. Added Done or Cancelled bands describe outcomes, not recorded Status moves.';
      } else if (multi.virtualTerminalBands) {
        fn.textContent = 'Bands come from Status history and recorded outcomes.' + bandsNote + droppedClause;
        method = "Cumulative flow from Status history and recorded outcomes. Added Done or Cancelled bands describe outcomes, not recorded Status moves. Delivery dates keep the dashboard's completion rule.";
      } else if (multi.mode === 'stage') {
        fn.textContent = `One band per workflow stage (${multi.bands.length}), rebuilt from status history.${bandsNote}${droppedClause}`;
        method = `Per-stage cumulative flow, reconstructed from the changelog (${multi.bands.length} stages). Each band's vertical thickness is the reconstructed count in that stage; ${doneClause}`;
      } else if (multi.mode === 'column') {
        fn.textContent = `One band per board column (${multi.bands.length}), rebuilt from status history.${bandsNote}${droppedClause}`;
        method = `Per-column cumulative flow from your board (${multi.bands.length} columns), reconstructed from the changelog; each band is a board column, with renamed or retired statuses folded in, and ${doneClause}`;
      } else {
        const names = multi.bands.map(b => b.name).join(', ');
        fn.textContent = `One band per phase (${names}), rebuilt from status history.${bandsNote}${droppedClause}`;
        method = `Cumulative flow by phase (${names}). ${multi.statusCount} workflow statuses is a lot to band individually, so they group by phase, with wait folded into In Progress (wait is a Flow Efficiency measure, not a board column). Merge renamed statuses in the workflow editor for per-stage bands.`;
      }
      if (tipButton) tipButton.setAttribute('data-tip', method);
    }
    renderMultiBandCFD(ctx, multi);
    return;
  }
  if (fn) {
    fn.textContent = state.githubProject
      ? 'Two bands only, created and resolved: per-stage bands could not be drawn from the Status history of the items in view. Widen the filters or the date window; if the items have no Status, give them one in GitHub and load the Project again. Cancelled items are withdrawn from the board and shown as neither Done nor in flight.'
      : state.liveActive
        ? 'Two bands only, created and resolved: per-stage bands could not be drawn from the status history of the items in view. Widen the filters or the date window. Cancelled items are withdrawn from the board and shown as neither Done nor in flight.'
        : CFD_TWO_BAND_CSV_NOTE;
  }

  const buckets = cfdDailyBuckets(rows, cfdWindow);
  if (!buckets || buckets.length === 0) {
    if (fn) { fn.hidden = true; fn.textContent = ''; }
    renderEmpty('cfd', ctx, { lead: 'No items in this view.', rest: 'Nothing matches the current filters and date window. Widen the date window or the filters.' });
    return;
  }
  // Left-truncation disclosure, appended to the 2-band footnote set above.
  if (fn) fn.textContent += droppedNote(buckets.length, buckets.dropped);

  // Live text alternative — the CFD has no KPI-tile equivalent. Summarise the span
  // and the latest day's cumulative completions + in-flight envelope for screen readers.
  // "incl. backlog": the 2-band envelope is created − done − withdrawn, so its "in
  // flight" includes backlog in its recorded balance. Stale resolutions can exclude
  // reopened work, and other closed outcomes can depart too. This path has
  // no timeline to separate them (unlike the multi-band CFD, whose "in flight" =
  // active+wait only). The caveat keeps the wording from claiming the precise isWIP
  // number it can't compute. `done` is TRUE completions (isCompleted), NOT the pooled
  // departure count — cancelled items are withdrawn, neither Done nor WIP.
  const cfdFirst = buckets[0], cfdLast = buckets[buckets.length - 1];
  const cfdFmt = fmtShortDate;
  ctx.setAttribute('aria-label', `Cumulative flow diagram from ${cfdFmt(cfdFirst.date)} to ${cfdFmt(cfdLast.date)}. As of the latest day: ${cfdLast.done} items completed, ${cfdLast.wip} in flight (work in progress, incl. backlog).${droppedNote(buckets.length, buckets.dropped)}`);

  // Done + WIP use categorical ink and follow the colour-blind toggle
  // through the --cat-*-rgb tokens, read at render time. Same shared colour-string
  // builders as the multi-band ramp, off the category palette.
  const cb2 = { active: catRgb('active'), done: catRgb('done') };

  upsertChart('cfd', ctx, {
    type: 'line',
    data: {
      datasets: [
        // Order matters: the bottom band (Done) renders first so the WIP
        // band can fill against it via fill: '-1'. Done-vs-WIP is a categorical pair —
        // legend-labelled, stack-separated, and (since cvdPalette) colour-blind-swappable.
        {
          label: 'Done (cumulative)',
          data: buckets.map(b => ({ x: b.date, y: b.done })),
          fill: 'origin',
          backgroundColor: cfdCatFill(cb2.done, 0.32),
          borderColor: cfdCatEdge(cb2.done),
          borderWidth: 1.5,
          pointRadius: 0,
          tension: 0,
        },
        {
          // With scales.y.stacked = true the WIP dataset's values are
          // displayed on top of Done, so its top edge = total Created.
          label: 'In flight (WIP envelope)',
          data: buckets.map(b => ({ x: b.date, y: b.wip })),
          fill: '-1',
          backgroundColor: cfdCatFill(cb2.active, 0.45),
          borderColor: cfdCatEdge(cb2.active),
          borderWidth: 1.5,
          pointRadius: 0,
          tension: 0,
        }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', align: 'end' },
        tooltip: {
          mode: 'index',
          intersect: false,
          callbacks: {
            title: (/** @type {readonly CfdTooltipItem[]} */ items) => {
              if (!items.length) return '';
              return fmtFullDate(new Date(items[0].parsed.x));
            },
            label: (/** @type {CfdTooltipItem} */ item) => {
              const b = buckets[item.dataIndex];
              if (!b) return '';
              if (item.datasetIndex === 0) return `Done: ${b.done.toLocaleString()}`;
              // "incl. backlog": created − done − withdrawn, so this lumps the backlog in
              // with WIP (no timeline to split it — unlike the multi-band footer's
              // active+wait number). The withdrawn clause reconciles the top edge: cancelled
              // items are neither Done nor in flight.
              const withdrawnClause = b.withdrawn > 0 ? `   ·   Cancelled (withdrawn): ${b.withdrawn.toLocaleString()}` : '';
              return `In flight: ${b.wip.toLocaleString()} (incl. backlog)   ·   Created total: ${b.created.toLocaleString()}${withdrawnClause}`;
            }
          }
        }
      },
      scales: {
        x: { type: 'time', time: { unit: 'week' }, ticks: { autoSkip: true, maxTicksLimit: 10 }, grid: { color: chartDefaults.grid }, title: { display: true, text: 'Date', color: chartDefaults.color, font: { size: 11 } } },
        y: { stacked: true, beginAtZero: true, grid: { color: chartDefaults.grid }, ticks: { precision: 0 }, title: { display: true, text: 'Cumulative items', color: chartDefaults.color, font: { size: 11 } } }
      }
    }
  });
}
