/** @param {File} file @returns {void} */
function parseCSV(file) {
  // Read the file as text in parallel so we can stash it to localStorage on
  // success. PapaParse can take a string or a File; we use the text directly
  // so the same path covers fresh uploads and cached rehydration.
  const reader = new FileReader();
  reader.onload = () => {
    state.uploadEventPending = true;   // consumed synchronously by the parse callback below
    // A genuinely fresh upload starts from detection, not a stale override left by the
    // previous dataset's M/d⇄d/M toggle (the new file has its own ambiguity). `fresh` also
    // clears the global date window — a stale From/To anchored to the PREVIOUS dataset's
    // calendar can silently exclude the new file's rows.
    // readAsText supplies text to this load callback.
    parseCSVFromText(/** @type {string} */ (reader.result), file.name, /* persist */ true, { fresh: true, view: { slashDateOverride: null } });
  };
  reader.onerror = () => showError('Could not read file ' + file.name);
  reader.readAsText(file);
}

// Keep the state-aware date entry point for browser callers.
/** @param {unknown} s @returns {Date|null} */
function parseJiraDate(s) {
  return parseJiraDateWithOrder(s, state.slashDateOrder);
}

// A bare numeric status label is an unnameable custom status id surfaced from a
// [CHART] Time-in-Status export (Jira's CSV carries no id→name legend). The ONE
// detector for "this label is a raw id" — shared by the stage-editor's
// unnamed-id count and the aging chart's column grouping + numeric-ID hint, so
// the two surfaces can't drift on which statuses count as unnameable.
/** @param {unknown} x @returns {boolean} */
function isNumericStatusLabel(x) { return /^\d+$/.test(String(x)); }

// Resolve a status id to its best display name: a user/seeded name in
// statusIdNames first (the canonical source — honours stage-editor renames),
// then the reserved-id table, else the id itself (the footnote hints why a raw
// id can still show). Used where only an id is in hand and a name is wanted.
/** @param {unknown} id @returns {unknown} */
function resolveStatusDisplayName(id) {
  const s = String(id);
  return (state.statusIdNames && state.statusIdNames[s])
    || (JIRA_SYSTEM_DEFAULT_STATUSES[s] && JIRA_SYSTEM_DEFAULT_STATUSES[s].name)
    || s;
}

// ─── STAGE-EDITOR MODEL OPS (pure; each returns a NEW definition) ────────────
// The editor mutates state.workflowDefinition through these. They're pure so the
// transform is unit-testable in isolation; the editor wraps them in commit logic
// (persist → re-derive statusCategoriesById/stageIndexOf → re-render). A stage has
// exactly ONE category (it's a sub-division of a category, like a Jira board column),
// so moving a status into a stage adopts that stage's category — that IS how a
// re-categorisation happens. commitment/done indices are recomputed from category
// after every edit (first non-todo / first done) and remain engine-inert:
// the flow engine still derives the boundaries from each item's category timeline.
/** @param {LiveWorkflow} def @param {string} base @returns {string} */
function uniqueStageId(def, base) {
  const used = new Set(def.stages.map(s => s.id));
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

// Move a status to another stage. targetStageId '__NEW__' splits it into a fresh
// single-status stage inserted after its source (keeping its current category —
// splitting is un-grouping, not re-categorising). Moving into an existing stage
// makes the status adopt that stage's category. A source stage emptied by the move
// is removed. No-op if the status isn't found or is already in the target.
/** @param {LiveWorkflow} def @param {unknown} statusKey @param {unknown} targetStageId @returns {LiveWorkflow} */
function defMoveStatusToStage(def, statusKey, targetStageId) {
  const next = cloneWorkflowDefinition(def);
  const key = String(statusKey);
  const srcIdx = next.stages.findIndex(s => s.statuses.map(String).includes(key));
  if (srcIdx < 0) return next;
  const src = next.stages[srcIdx];
  if (src.id === targetStageId) return next;
  src.statuses = src.statuses.filter(k => String(k) !== key);
  if (targetStageId === '__NEW__') {
    const newStage = { id: uniqueStageId(next, `stage_${key}`), name: String(statusKey), category: src.category, statuses: [statusKey] };
    next.stages.splice(srcIdx + 1, 0, newStage);
  } else {
    const target = next.stages.find(s => s.id === targetStageId);
    if (!target) return cloneWorkflowDefinition(def);   // unknown target → no change
    target.statuses.push(statusKey);
  }
  if (src.statuses.length === 0) next.stages = next.stages.filter(s => s.id !== src.id);
  return recomputeStageBoundaries(next);
}

// Move a stage one position left (-1) or right (+1) in the VISIBLE sequence
// (defaults to all stages). Passing the visible-stage ids makes the arrow buttons move
// the stage past its adjacent VISIBLE neighbour, so hidden retired stages interspersed in the
// definition don't make the move "skip" or stall. Clamped at the visible ends.
/** @param {LiveWorkflow} def @param {unknown} stageId @param {number} direction @param {readonly unknown[]} [visibleIds] @returns {LiveWorkflow} */
function defReorderStage(def, stageId, direction, visibleIds) {
  const next = cloneWorkflowDefinition(def);
  const vis = (visibleIds && visibleIds.length) ? visibleIds : next.stages.map(s => s.id);
  const vpos = vis.indexOf(stageId);
  const npos = vpos + direction;
  if (vpos < 0 || npos < 0 || npos >= vis.length) return next;
  const neighborId = vis[npos];
  const from = next.stages.findIndex(s => s.id === stageId);
  const [moved] = next.stages.splice(from, 1);
  const nIdx = next.stages.findIndex(s => s.id === neighborId);
  next.stages.splice(direction > 0 ? nIdx + 1 : nIdx, 0, moved);
  return recomputeStageBoundaries(next);
}

// Drag-to-reorder: move a stage to an ABSOLUTE position among the VISIBLE stages.
// targetVisibleIndex is the dragged stage's final 0-based slot in the visible
// sequence (same-length as visibleIds — the dragged stage included). Implemented as N
// single-step defReorderStage applications, tracking the visible order as it swaps, so
// the result is BYTE-IDENTICAL to clicking the arrow buttons the same number of times (the drag and
// the buttons can never diverge — guarded by the equivalence spec) and interleaved
// hidden/retired stages are preserved in place exactly as the buttons preserve them.
// No-op if the stage isn't visible or is already at the target slot; target is clamped
// into the visible range.
/** @param {LiveWorkflow} def @param {unknown} stageId @param {number} targetVisibleIndex @param {readonly unknown[]} [visibleIds] @returns {LiveWorkflow} */
function defMoveStageToIndex(def, stageId, targetVisibleIndex, visibleIds) {
  /** @type {LiveWorkflow} */
  let next = cloneWorkflowDefinition(def);
  const vis = (visibleIds && visibleIds.length) ? visibleIds.slice() : next.stages.map(s => s.id);
  let vpos = vis.indexOf(stageId);
  if (vpos < 0) return next;
  const target = Math.max(0, Math.min(targetVisibleIndex, vis.length - 1));
  while (vpos !== target) {
    const dir = target > vpos ? 1 : -1;
    next = defReorderStage(next, stageId, dir, vis);
    const npos = vpos + dir;
    [vis[vpos], vis[npos]] = [vis[npos], vis[vpos]];   // keep our visible order in lockstep with next
    vpos = npos;
  }
  return next;
}

// Re-categorise a whole stage (all its statuses adopt the new category). The
// metric-affecting edit — equivalent to the old per-status category override.
/** @param {LiveWorkflow} def @param {unknown} stageId @param {unknown} category @returns {LiveWorkflow} */
function defSetStageCategory(def, stageId, category) {
  /** @type {readonly unknown[]} */
  const categories = WORKFLOW_CANON_CATEGORIES;
  if (!categories.includes(category)) return cloneWorkflowDefinition(def);
  const next = cloneWorkflowDefinition(def);
  const stage = next.stages.find(s => s.id === stageId);
  if (stage) stage.category = category;
  return recomputeStageBoundaries(next);
}

// Rename a stage (display only — affects the CFD/TiS label, no metric). Empty
// names are ignored so a stage always has a label.
/** @param {LiveWorkflow} def @param {unknown} stageId @param {string|null|undefined} name @returns {LiveWorkflow} */
function defRenameStage(def, stageId, name) {
  const next = cloneWorkflowDefinition(def);
  const stage = next.stages.find(s => s.id === stageId);
  const trimmed = (name || '').trim();
  if (stage && trimmed) stage.name = trimmed;
  return next;
}

// GITHUB PROJECT path ONLY. The Project's option index overrides the changelog rank
// for every current option name (trimmed, as detection keys it); other names keep theirs.
/** @param {readonly {name: string}[]} statusOptions @param {WorkflowRank} changelogRank @returns {WorkflowRank} */
function githubOptionRank(statusOptions, changelogRank) {
  const rank = { ...changelogRank };
  statusOptions.forEach((o, i) => { rank[o.name.trim()] = i; });
  return rank;
}

/** @param {WorkflowCategories<unknown>} inferred @param {WorkflowCategories<unknown>} overrideCategories @param {boolean} usedNameKeyedDetection @param {LiveWorkflow|null} [preferredDef] @returns {void} */
function seedWorkflowDefinition(inferred, overrideCategories, usedNameKeyedDetection, preferredDef) {
  // The ordered workflow definition is the source of truth; the flat
  // statusCategoriesById map every consumer reads is DERIVED from it. Seeding
  // buckets every key of {...inferred,...overrides} by category, so the projection
  // is value-identical to the old direct assignment (guarded by
  // tests/workflow-definition-projection.spec.ts) — no consumer sees a different
  // category. state.stageIndexOf exposes left→right order for the "Time in status"
  // list. The editor + multi-band CFD use this definition.
  // Order statuses WITHIN a category from the changelog (transition imports): the coarse
  // bucket can't say In Progress precedes In Review, but the history can. Empty for
  // snapshot imports (no timeline) → those keep detection order. state.rows + r.transitions
  // are already built here; row.flow isn't computed until below, so we read transitions.
  // A GitHub Project's Status options are listed in the user's board order, so each current
  // option's index supersedes its changelog rank (and feeds the promotion below); a retired
  // name only the history remembers keeps its changelog rank.
  const inferredStatusOrder = state.githubProject
    ? githubOptionRank(state.githubProject.statusOptions, inferStatusOrderFromTransitions(state.rows))
    : inferStatusOrderFromTransitions(state.rows);
  // Commitment-from-order: a 'todo' status the changelog visits AFTER the first committed
  // (active|wait) status is really a post-commitment queue — promote it to 'wait' so it
  // counts as in-flight (WIP / CFD / aging). Applied to the INFERRED map before the override
  // merge, so an explicit user override (and the persisted def below) still wins; a no-op for
  // snapshot imports (empty order map → nothing to anchor commitment on). The def is built
  // from this same map, so the projection invariant still holds.
  const promotedInferred = promoteCommittedTodos(inferred, inferredStatusOrder).categories;
  const mergedCategoryMap = { ...promotedInferred, ...overrideCategories };
  // Snapshot inference baseline. effectiveStatusCategory honours a workflow-def
  // category on a NAME-KEYED snapshot only when it DIFFERS from this seed — so pre-edit
  // it returns Jira's raw Status Category column byte-for-byte (incl. the blank → null
  // case), and a stage-editor re-categorisation (which re-derives statusCategoriesById
  // WITHOUT re-normalizing, leaving this map intact) becomes authoritative on the next
  // refresh. Baseline MUST be promotedInferred (pure inference, pre-override) — NOT
  // mergedCategoryMap: baking overrides into the baseline makes cur === baseline on a
  // RE-PARSE for any overridden status, so the `cur !== baseline` guard swallows a
  // PERSISTED override and silently reverts WIP/CFD/completion to the raw column. That
  // bites every path where the override blob is non-empty at parse time — a legacy blob
  // (migrateLegacyStatusOverridesOnce) or a restored snapshot (pendingStatusOverrides).
  // The blank → null invariant is preserved: a never-overridden status still has
  // cur === baseline === inferred value, and a null cur falls through the `cur &&` guard.
  // statusCategoriesKeyedByName is false for TiS snapshots (numeric-id keys), so the editor
  // can't reach their current-status category — the limitation the panel discloses
  // (renderStatusOverridePanel). See effectiveStatusCategory.
  state.inferredCategoryBaseline = promotedInferred;
  state.statusCategoriesKeyedByName = usedNameKeyedDetection;
  const detectedKeys = state.detectedStatusIds.map(s => String(s.id));
  // Seed the default definition. On the LIVE board path the TRUE board (ordered
  // columns incl. empty, Jira categories) supersedes inference — but only if it
  // partitions the detected set exactly; a name-mismatch/dup edge that wouldn't
  // partition falls THROUGH to inference rather than seeding a non-partition (which
  // would leave a status with no category → a blanked metric). A persisted user edit
  // still wins over either default via loadPersistedWorkflowDefinition below.
  let defaultDef;
  if (state.liveBoardConfig) {
    /** @type {{columns?: unknown, statusMeta?: unknown}} */
    const board = Object(state.liveBoardConfig);
    const boardDef = deriveBoardWorkflowDefinition(board.columns, board.statusMeta, detectedKeys, inferredStatusOrder);
    defaultDef = validateWorkflowDefinition(boardDef, detectedKeys)
      ? boardDef
      : deriveDefaultWorkflowDefinition(mergedCategoryMap, state.detectedStatusIds, inferredStatusOrder);
  } else {
    defaultDef = deriveDefaultWorkflowDefinition(mergedCategoryMap, state.detectedStatusIds, inferredStatusOrder);
  }
  // For other sources, a workflow edited in the stage editor has a persisted
  // definition (order/names/merges/categories) that SUPERSEDES the inferred+override
  // (or board) seed. It's validated to still partition this exact status set (the
  // signature guarantees the set matches), else we fall back to the default.
  // statusCategoriesById is then derived from whichever definition won — so every
  // consumer reads a category for every status, edited or not.
  // For those sources, a caller-supplied in-memory def wins over storage when it still
  // partitions this exact status set — so a stage edit survives a silently-failed persist.
  applyRestoredWorkflow(defaultDef, detectedKeys, preferredDef);

  // Refresh detectedStatusIds names from statusIdNames so any user-supplied custom
  // names flow through to the override panel display.
  state.detectedStatusIds.forEach(s => {
    s.name = state.statusIdNames[s.id] || '';
  });
}

// Apply an edited definition: persist it, re-derive the flat category map + stage
// index, re-render and refresh. Mirrors the old override handler's input-format
// split — a TRANSITION import bakes categories into row.flow at normalize time, so
// a category change there must re-run normalizeRows (it reloads the def we just
// persisted); a pure reorder/rename (category map unchanged) and every snapshot
// edit only need a live re-derive + refresh.
/** @param {LiveWorkflow} newDef @returns {void} */
function commitWorkflowEdit(newDef) {
  // Compare the DERIVED category map order-INDEPENDENTLY. deriveStatusCategoriesFromStages
  // returns a plain object whose key order follows stage order, and JSON.stringify is
  // key-order-sensitive for non-integer (status-NAME) keys — so on a transition import a
  // pure stage REORDER (no category change) would otherwise flip catsChanged and fire a
  // full, metric-inert normalizeRows() re-parse on every arrow-button click. Sort entries first.
  /** @param {LiveWorkflow} def */
  const stableCats = def => JSON.stringify(
    Object.entries(deriveStatusCategoriesFromStages(def)).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  );
  const prevCats = stableCats(state.workflowDefinition);
  state.workflowDefinition = newDef;
  persistWorkflowDefinition(newDef, state.workflowDefStorageKey);
  const catsChanged = stableCats(newDef) !== prevCats;
  if (state.inputFormat === 'transitions' && catsChanged) {
    // Pass newDef so the re-bake adopts the edit directly rather than reading it back from
    // storage — a silently-failed persistWorkflowDefinition (private mode / quota) would
    // otherwise reload the stale def at the def-load and clobber the edit, leaving row.flow
    // baked from the old categories (WIP/CFD would update but Cycle/Wait wouldn't).
    normalizeRows(newDef);
  } else {
    state.statusCategoriesById = deriveStatusCategoriesFromStages(newDef);
    state.stageIndexOf = buildStageIndexOf(newDef);
  }
  renderStatusOverridePanel();
  refresh();
}
