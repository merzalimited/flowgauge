// ============================================================================
// SUSPICIOUS-CATEGORY NUDGE  (workflow-category integrity)
// ============================================================================
// Jira's coarse To Do / In Progress / Done category is the only flow signal a
// CSV export carries, and boards routinely file in-flight steps in the wrong
// bucket (a test queue under Done; a started step under To Do). We trust the
// data by default but WARN when a status's CURRENT category plainly disagrees
// with its name, in either direction:
//   - a Done-bucket status named like in-flight work  → over-counts done, hides WIP
//   - a To-Do-bucket status named like committed work → under-counts WIP, late clock
// Detection reads state.statusCategoriesById LIVE (override-aware, both input
// formats — see effectiveStatusCategory), so re-categorising a flagged status in
// the override panel drops it from the notice on the next refresh(): the human
// owning the semantics IS the dismissal — no separate "ignore" state to persist.
// Unlike the missing-data banner this has NO minimum-cohort gate: a status is
// mis-categorised regardless of how many items have completed.
//
// Substring (not \b-anchored) matching is deliberate — it has to stem across
// "test"→"testing", "review"→"reviewed" etc., the exact rename-pair vocabulary
// real boards use ("ready 4 testing", "Done Dev"). The cost is the odd false
// positive (a legitimate Done substate that happens to contain "test"), which is
// acceptable for a REVIEW prompt that changes nothing on its own.
const SUSPICIOUS_INFLIGHT_NAME = /(ready|review|test|qa|verif|dev|waiting|blocked|progress)/i;
// "Ready for «downstream stage»" (review/qa/test/stage/release/deploy/prod) means dev
// work is DONE and the item is queued — post-commitment, so it doesn't belong in To Do.
// The downstream-stage list is deliberate: it EXCLUDES the genuinely-pre-commitment
// "Ready for Dev / Development" (the last To-Do state before work starts), which is
// correctly categorised as To Do. "stag" covers stage/staging; "deploy" covers
// deployment; "prod" covers production.
const SUSPICIOUS_COMMITTED_NAME = /ready for (release|stag|deploy|qa|test|review|prod)|in (dev|review|test|progress)/i;

function computeSuspiciousStatusCategories() {
  /** @type {SuspiciousStatusCategory[]} */
  const out = [];
  const detected = state.detectedStatusIds;
  const names = state.statusIdNames || {};
  for (const s of detected) {
    // Skip a live-board column with no current tickets — flagging an empty column is
    // noise (isEmptyLiveBoardColumn is gated on fromBoardColumn, so CSV is unchanged).
    if (isEmptyLiveBoardColumn(s)) continue;
    const name = /** @type {string} */ (names[s.id] || s.name || '').trim();
    if (!name) continue;
    const cat = state.statusCategoriesById[s.id];
    if (cat === 'done' && SUSPICIOUS_INFLIGHT_NAME.test(name)) {
      out.push({ id: s.id, name, category: 'done', kind: 'done-but-inflight' });
    } else if (cat === 'todo' && SUSPICIOUS_COMMITTED_NAME.test(name)) {
      out.push({ id: s.id, name, category: 'todo', kind: 'todo-but-committed' });
    }
  }
  return out;
}


// ============================================================================
// OFF-BOARD STATUSES ADVISORY  (ActionableAgile "unmapped statuses")
// ============================================================================
// LIVE board path only. When we connect to a real Jira board, the board's
// COLUMNS define the workflow. But issues can sit in a status that isn't a
// column on that board — one that was renamed or removed, which Jira files under
// its hidden "Unmapped statuses" bucket while the changelog keeps the historical
// name. Such a status carries no board-column position, so the seed
// (deriveBoardWorkflowDefinition's orphan placement) drops it into a stage by
// GUESSING from issue history. The guess is usually right, but it is SILENT, so
// a wrong one quietly mis-places those items in WIP, cycle time and the CFD bands.
// This surfaces the guess for review.
//
// Detection is a pure read over the existing fromBoardColumn flag (set in
// normalizeRows ONLY when state.liveBoardConfig is present and a status is one of
// the board's columns), so it needs no new state and never touches the
// workflow-definition seeding seam:
//   off-board = liveBoardConfig set  AND  !fromBoardColumn  AND  count > 0
// The liveBoardConfig gate is load-bearing: on a CSV / snapshot import NOTHING is
// fromBoardColumn (there is no board to be off of), so without it every CSV status
// would false-fire. count > 0 keeps it to statuses that hold work NOW (the
// actionable "items in unmapped statuses" case), not long-retired ones. Like the
// suspicious-category nudge it reads detectedStatusIds + statusIdNames live, but it
// does NOT self-clear on a re-categorise (re-categorising doesn't make a status a
// board column — the condition is structural), so it clears only via tray
// dismissal, like the CFD / missing-data banners.
function detectOffBoardStatuses() {
  if (!state.liveBoardConfig) return [];
  const names = state.statusIdNames || {};
  return state.detectedStatusIds
    .filter(s => !s.fromBoardColumn && (s.count || 0) > 0)
    .map(s => ({ id: s.id, name: /** @type {string} */ (names[s.id] || s.name || String(s.id)).trim(), count: s.count || 0 }))
    .filter(s => s.name);
}

// ============================================================================
// BOARD-SETUP DISCLOSURE
// ============================================================================
// ONE consolidated, dismissible FIRST-LOAD summary of how Flowgauge mapped the
// user's board — the "disclose assumptions once, not via 1,001 pop-ups" contract.
// NOT a blocking confirm gate: data shows immediately, the mapping is editable.
//
// Active until the user CONFIRMS their workflow (opens + saves the stage editor) —
// auto-clearing on confirm via hasUserConfirmedStatusCategories(), the same "the human
// owning the semantics IS the dismissal" pattern as the suspicious nudge; also dismissible
// to the bell. Correctly ABSENT on reload of an already-configured board / a restored
// snapshot that carried a definition (the predicate reads the persisted def via localStorage).
//
// While active it SUBSUMES the per-path first-load signals so they don't triple-shout:
//   • the off-board-statuses advisory (live) is folded into the body here AND the bell
//     label (getActiveAdvisories), and its standalone banner is suppressed;
//   • the unconfirmed "N statuses inferred" pill is suppressed (renderInferredBadge).
// The missing-data banner is NOT subsumed — it's a distinct "this data is thin" message.
//
// Copy is honest per path: on LIVE the columns + categories are the board's TRUE Jira
// ground truth (never say "inferred"); on CSV the categories ARE inferred from history; on a
// GITHUB PROJECT the columns are the Project's Status field options plus any name its Status
// history still carries, and only their categories were inferred, from those names.
function boardDisclosureActive() {
  return state.rows.length > 0 && !hasUserConfirmedStatusCategories();
}

// "Looks right" — accept the inferred workflow without editing. Persisting the CURRENT
// definition under the workflow key is exactly the signal the stage editor sets
// (hasUserConfirmedStatusCategories), minus an edit — so the disclosure clears and the
// inferred badge flips to confirmed, without changing a single category. refresh()
// re-renders (clearing the card). Idempotent + storage-safe (persist swallows quota errors).
function confirmInferredCategories() {
  if (state.workflowDefinition) persistWorkflowDefinition(state.workflowDefinition, state.workflowDefStorageKey);
  refresh();
}

// ---------------------------------------------------------------------------
// Degenerate "all-active" import
// ---------------------------------------------------------------------------
// Status CATEGORIES (Done / In Progress / To Do) are Jira system i18n constants, so a
// snapshot with a real Status Category column categorises fine in any language. But on
// the INFERENCE path (transitions, or a no-category export) categories are derived from
// status NAMES, and a non-English / custom-named board matches none of the done/todo
// vocabulary → everything defaults to 'active'. The flow lens then has NO delivery
// boundary, yet we render it as a normal board. PRECISE, low-false-positive signal:
// no row resolves to a 'done' category, there are >=2 occupied statuses, AND >=1 item
// looks resolved (so a Done SHOULD have been recognisable — distinguishing this from a
// legitimately early board with nothing finished). We do NOT add a banner: this escalates
// the EXISTING board-disclosure banner.
const DEGENERATE_ACTIVE = { MIN_STATUSES: 2 };
function detectDegenerateActiveBoard() {
  // The advice is "Open Review setup to map your statuses", so this only fires where a
  // category override actually reaches effectiveStatusCategory: the transitions/inference
  // path (statusCategoriesById), OR a NAME-keyed snapshot (a stage-editor edit
  // reaches effectiveStatusCategory via the statusCategoriesKeyedByName branch too). A
  // numeric-id/TiS snapshot (statusCategoriesKeyedByName false) still reads the raw Status
  // Category column and ignores the editor, so it stays out of scope. Live boards carry
  // true categories, so they won't reach here.
  if (state.inputFormat !== 'transitions' && !state.statusCategoriesKeyedByName) return null;
  const rows = state.rows;
  if (rows.length === 0) return null;
  const occupied = state.detectedStatusIds
    .filter(s => !isEmptyLiveBoardColumn(s) && (s.count || 0) > 0).length;
  if (occupied < DEGENERATE_ACTIVE.MIN_STATUSES) return null;
  let completedish = 0;
  for (const r of rows) {
    if (effectiveStatusCategory(r) === 'done') return null;   // a Done boundary exists → not degenerate
    if ((r.resolution && String(r.resolution).trim()) || r.resolved) completedish++;
  }
  if (completedish < 1) return null;   // no evidence items are finishing → don't claim a missing Done
  return { occupied, completedish };
}
// Memo keyed on statusCategoriesById identity, NOT state.rows: mapping the missing Done
// in the stage editor re-derives that map through commitWorkflowEdit (04a-csv-workflow.js)
// without replacing rows, and the answer must update. (The escalation only renders while board-disclosure
// is active anyway — confirming closes it — but the registry label reads this too.)
// Suppressed when headers are unrecognised ⇒ nothing read ⇒ the header-recognition banner owns the whole story.
// memoAdvisory (16z-advisory-registry.js, a hoisted function declaration — callable here
// despite load order) does the memoising.
const computeDegenerateActiveAdvisory = memoAdvisory(
  () => computeAdvisory('header-recognition') ? null : detectDegenerateActiveBoard(),
  () => [state.statusCategoriesById],
);

function renderBoardDisclosure() {
  const slot = document.getElementById('pageBoardDisclosure');
  if (!slot) return;
  if (!boardDisclosureActive()) { setHtml(slot, html``); return; }

  const def = state.workflowDefinition || { stages: [], commitmentStageIndex: 0, doneStageIndex: 0 };
  const stages = def.stages || [];
  // stages[index] is undefined when the index === stages.length sentinel (no active / no
  // done stage) — degrade the clause rather than render "'undefined'".
  const commitIndex = /** @type {number} */ (def.commitmentStageIndex);
  const doneIndex = /** @type {number} */ (def.doneStageIndex);
  const commitName = stages[commitIndex] ? stages[commitIndex].name : null;
  const doneName = stages[doneIndex] ? stages[doneIndex].name : null;
  // "Work starts at X, delivered at Y" — the most useful sentence on the strip, and true on
  // every source that resolved a boundary. Degrades clause by clause rather than naming an
  // undefined stage. (The live arm folds the same two names into its column-count line.)
  const flowClause = () => {
    if (commitName && doneName) return html`Work starts at <strong>${commitName}</strong>, delivered at <strong>${doneName}</strong>.`;
    if (commitName) return html`Work starts at <strong>${commitName}</strong>.`;
    if (doneName) return html`Delivered at <strong>${doneName}</strong>.`;
    return null;
  };
  const isLive = !!state.liveBoardConfig;
  // GITHUB PROJECT — the third source, and neither of the other two: there is no file.
  // Its columns are the Project's Status field options (seeded in detectAndInferStatusCategories)
  // plus any retired name its Status history carries, and only their CATEGORIES were inferred —
  // from the column NAMES, never from how cards moved. A two-way isLive branch sent it down the
  // CSV arm, which claimed a CSV export and categories inferred from movement.
  const isProject = !!state.githubProject;
  // The unit each source maps into a stage. A Project has columns, not Jira statuses.
  const unitWord = isLive || isProject ? 'column' : 'status';
  // Escalate this banner when inference found no Done category but items are
  // finishing (almost always a non-English / custom-named board) — amber tone +
  // a lead line that says the flow lens has no delivery boundary yet.
  const degenerate = !isLive && computeDegenerateActiveAdvisory();

  // Inferred COMPOSITION + how many guesses are "worth a glance" (auto-infer-then-review).
  // Composition uses the seeded category (statusCategoriesById, what the dashboard
  // actually uses); the flag count comes from the inference provenance (statusInferenceMeta,
  // pre-override) — an ambiguous/no-signal guess the user should confirm. Empty live board
  // columns are excluded, matching nStatuses below.
  const CAT_ORDER = [['todo', 'To Do'], ['active', 'Active'], ['wait', 'Wait'], ['done', 'Done'], ['abandoned', 'Abandoned']];
  /** @type {Record<string, number>} */
  const composition = { todo: 0, active: 0, wait: 0, done: 0, abandoned: 0 };
  let flaggedCount = 0;
  /** @type {unknown[]} */
  const flaggedNames = [];
  const inferenceMeta = /** @type {Record<string, {flag?: unknown}>|undefined} */ (state.statusInferenceMeta);
  state.detectedStatusIds.forEach(s => {
    if (isEmptyLiveBoardColumn(s)) return;
    const cat = /** @type {FlowCategory|undefined} */ (state.statusCategoriesById[s.id]);
    if (cat && composition[cat] != null) composition[cat]++;
    const meta = inferenceMeta && inferenceMeta[s.id];
    if (meta && meta.flag) {
      flaggedCount++;
      if (flaggedNames.length < 3) flaggedNames.push(resolveStatusDisplayName(s.id));
    }
  });
  const compositionSummary = CAT_ORDER
    .filter(([k]) => composition[k] > 0)
    .map(([k, label]) => `${composition[k]} ${label}`)
    .join(' · ');

  /** @type {SafeHtml[]} */
  const bodyLines = [];
  let headline;
  // Never append "board" to the name: Jira board names usually already end in "board", which
  // would read as "...board board".
  const sourceName = loadedSourceName();
  if (isLive) {
    const nCols = (/** @type {{columns?: readonly unknown[]}} */ (state.liveBoardConfig).columns || []).length;
    headline = sourceName ? `Set up from your ${sourceName}` : 'Set up from your board';
    bodyLines.push(html`<strong>${plural(nCols, 'column')}</strong>${commitName ? html`, work starts at <strong>${commitName}</strong>` : ''}${doneName ? html`, delivered at <strong>${doneName}</strong>` : ''}.`);
    const offBoard = detectOffBoardStatuses();
    if (offBoard.length > 0) {
      const nm = offBoard.map((o, i) => html`${i ? ', ' : ''}<strong>${o.name}</strong>`);
      bodyLines.push(html`${offBoard.length} status${offBoard.length === 1 ? '' : 'es'} on your issues ${offBoard.length === 1 ? html`isn't a board column, so it was` : html`aren't board columns, so each was`} auto-placed for you (worth a check): ${nm}.`);
    }
  } else if (isProject && !degenerate) {
    // The Project's own name. renderPageBanner escapes the headline at its sink (as it does
    // the live board name above), so it is NOT escaped here — escaping twice would render an
    // "R&D" Project as "R&amp;D".
    const title = (/** @type {GithubProjectSource} */ (state.githubProject).title || '').trim();
    const nCols = state.detectedStatusIds.filter(s => !isEmptyLiveBoardColumn(s)).length;
    headline = title ? `Set up from your ${title}` : 'Set up from your Project';
    bodyLines.push(html`<strong>${plural(nCols, 'column')}</strong> from your Project’s Status field and its Status history, categories matched from the column names.`);
    const flow = flowClause();
    if (flow) bodyLines.push(flow);
  } else {
    const nStatuses = state.detectedStatusIds.filter(s => !isEmptyLiveBoardColumn(s)).length;
    if (degenerate) {
      headline = 'We couldn’t recognise a Done category';
      bodyLines.push(html`None of your <strong>${nStatuses} status${nStatuses === 1 ? '' : 'es'}</strong> matched a Done or In Progress category, so the whole board reads as in progress. This usually means a non-English or custom-named board.`);
      bodyLines.push(html`Without a delivery boundary, cycle time, work in progress and the cumulative flow diagram can’t be measured. Open <strong>Review setup</strong> to map your statuses.`);
    } else {
      // A Jira pull with no board config (live, or a restored snapshot of one) is not a CSV.
      if (state.currentCsvText == null) headline = sourceName ? `Set up from your ${sourceName}` : 'Set up from your Jira project';
      else headline = 'Set up from your CSV export';
      bodyLines.push(html`<strong>${nStatuses} status${nStatuses === 1 ? '' : 'es'}</strong> detected, categories inferred from your issue history.`);
      if (compositionSummary) bodyLines.push(html`We read them as <strong>${compositionSummary}</strong>.`);
    }
    // In the degenerate case there's no recognised commit/done boundary worth naming, and the
    // escalation copy already owns the message — skip the "Work starts at X" flow line.
    const flow = degenerate ? null : flowClause();
    if (flow) bodyLines.push(flow);
    // Two-tier honesty: name the guesses we're least sure about (ambiguous or no-signal
    // statuses) so "Looks right" is never a blind rubber-stamp. Suppressed in the
    // degenerate case (that copy already says "map your statuses").
    if (!degenerate && flaggedCount > 0) {
      const names = flaggedNames.map((n, i) => html`${i ? ', ' : ''}<strong>${n}</strong>`);
      const more = flaggedCount > flaggedNames.length ? ', …' : '';
      bodyLines.push(html`${flaggedCount === 1 ? 'One status was a guess' : `${flaggedCount} statuses were guesses`} worth a glance: ${names}${more}.`);
    }
  }
  // The degenerate copy already names the Review-setup action in its body, so skip
  // the generic trailer to avoid repeating it.
  if (!degenerate) bodyLines.push(html`Open <strong>Review setup</strong> to check or change how each ${unitWord} is mapped.`);

  // Info tone (blue), like the missing-data banner — friendly "here's what we did", not a
  // warning. A clipboard/readout icon distinguishes it from the off-board board icon. The
  // degenerate case escalates to the default amber warning tone + a warning-triangle icon.
  renderPageBanner(slot, {
    bannerId: 'boardDisclosureBanner',
    variantClass: degenerate ? '' : 'info',
    notifId: 'board-disclosure',
    stateKey: 'boardDisclosureExpanded',
    iconSvg: degenerate
      ? WARNING_TRIANGLE_ICON
      : icon('clipboard-list'),
    headline,
    bodyLines,
    detailHtml: html`<h5>How we read your board</h5>
          <p>Each ${isLive ? 'board column' : unitWord} becomes a stage in your flow, in order. <strong>Work starts</strong> at the first stage past To Do (when an item is committed), and an item counts as <strong>delivered</strong> when it reaches your first Done stage. Cycle Time uses those two boundaries. The cumulative flow diagram also shows backlog and cancelled work separately.</p>
          <h5>Change it</h5>
          <p>${isLive ? 'Your columns and their categories come straight from your Jira board.'
      : isProject ? 'Your columns come straight from your Project’s Status field and its Status history; their categories were matched from those column names.'
      : 'Categories were inferred from how your issues have moved through their statuses.'} If anything looks off, open <strong>Review setup</strong> to reorder stages or move a status to a different category. The dashboard updates as you edit.</p>`,
    expandLabel: 'Why?',
    // Auto-infer-then-review actions. "Looks right" accepts the inference as-is (one
    // click → confirmed, card clears). It is PRIMARY only when nothing is flagged; when a
    // guess is worth a glance, "Review setup" leads instead (so a flagged board isn't
    // rubber-stamped) but "Looks right" stays available. The degenerate case offers
    // only "Review setup" — there's no Done boundary to confirm.
    primaryActions: degenerate
      ? html`<button class="btn btn-primary pb-action" id="boardDisclosureReview" type="button">Review setup</button>`
      : html`<button class="btn ${flaggedCount === 0 ? 'btn-primary' : 'btn-ghost'} pb-action" id="boardDisclosureConfirm" type="button">Looks right</button><button class="btn ${flaggedCount === 0 ? 'btn-ghost' : 'btn-primary'} pb-action" id="boardDisclosureReview" type="button">Review setup</button>`,
  });
  document.getElementById('boardDisclosureReview')?.addEventListener('click', openStageEditorModal);
  document.getElementById('boardDisclosureConfirm')?.addEventListener('click', confirmInferredCategories);

}
