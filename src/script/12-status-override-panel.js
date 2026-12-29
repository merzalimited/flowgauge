// ============================================================================
// STATUS CATEGORY OVERRIDE PANEL
// ============================================================================
// Lists every detected status ID alongside its name and a category dropdown plus
// an editable name input. Changes persist to localStorage under
// state.statusOverridesStorageKey in the v9_5+ shape { [id]: { category, name } }
// and trigger a full refresh so metrics recompute immediately.
// Renders the ordered stage editor (cards-in-columns) into #overrideGrid. Each
// column is a stage; status cards live in their stage; a card's stage determines
// its category (one category per stage). Drag a card (or use its Move-to menu) to
// re-categorise/merge; the arrow buttons reorder stages. Edits go through commitWorkflowEdit.
function renderStatusOverridePanel() {
  const grid = document.getElementById('overrideGrid');
  const hint = document.getElementById('overrideHint');
  const resetBtn = document.getElementById('overrideReset');
  if (!grid) return;
  /** @type {HTMLElement} */ (document.getElementById('overrideIntroSource')).textContent = state.githubRepository ? 'this repository read' : state.githubProject ? 'your Project' : state.liveActive ? 'your Jira board' : 'your CSV';

  /** @type {HTMLElement} */ (document.querySelector('.override-intro')).hidden = !!state.githubRepository;
  if (state.githubRepository) {
    grid.style.display = 'block';
    setHtml(grid, html`<p class="card-empty">${GITHUB_REPOSITORY_NO_STAGES}</p>`);
    if (hint) hint.textContent = '';
    if (resetBtn) resetBtn.style.display = 'none';
    return;
  }

  const detected = state.detectedStatusIds;
  if (detected.length === 0) {
    grid.style.display = 'block';
    setHtml(grid, html`<div style="font-size:var(--fs-base);color:var(--text-faint);">${state.githubProject
      ? 'No statuses were read from this Project, so there are no workflow stages to configure. Give its items a Status in GitHub, then load the Project again.'
      : 'No statuses detected in this CSV. Upload a Jira export with the [CHART] Time in Status field (or a Status Transition export) to configure workflow stages.'}</div>`);
    if (hint) hint.textContent = '';
    if (resetBtn) resetBtn.style.display = 'none';
    return;
  }

  const def = state.workflowDefinition || { stages: [] };
  const stages = def.stages || [];

  // Per-status ticket count + display name, keyed the same way as stage.statuses
  // (numeric TiS id on snapshot, status name on transitions). count 0 = a retired
  // status the changelog still remembers (renamed/removed) — collapsed by default.
  /** @type {Record<string, number>} */
  const countByKey = {};
  /** @type {Record<string, unknown>} */
  const nameByKey = {};
  /** @type {Record<string, boolean>} */
  const fromColByKey = {};
  /** @type {Record<string, boolean>} */
  const fromBoardColByKey = {};
  /** @type {Record<string, boolean>} */
  const fromProjOptByKey = {};
  detected.forEach(s => {
    const k = String(s.id);
    countByKey[k] = s.count || 0;
    nameByKey[k] = state.statusIdNames[s.id] || s.name || k;
    fromColByKey[k] = !!s.fromStatusColumn;
    fromBoardColByKey[k] = !!s.fromBoardColumn;   // a TRUE board column (live path) — empty ≠ retired
    fromProjOptByKey[k] = !!s.fromProjectOption;  // a Status option the Project defines now — empty ≠ retired
  });
  // Either flag means the source board really has this column today, so an empty one is a
  // live column rather than a status the changelog merely remembers.
  const liveEmptyCol = (/** @type {string} */ key) => (countByKey[key] || 0) === 0 && (fromBoardColByKey[key] || fromProjOptByKey[key]);

  const CATS = [
    { value: 'todo',      label: 'To Do' },
    { value: 'active',    label: 'Active' },
    { value: 'wait',      label: 'Wait' },
    { value: 'done',      label: 'Done' },
    { value: 'abandoned', label: 'Abandoned' },
  ];
  const catLabel = (/** @type {unknown} */ c) => (CATS.find(x => x.value === c) || {}).label || c;

  const showRetired = !!state.showRetiredStatuses;
  // A 0-ticket status is "retired" (renamed/another board) UNLESS it's a live BOARD
  // column or a Status option the Project still defines — those are real, currently-empty
  // columns, always shown (never hidden behind the toggle), since showing the TRUE board
  // incl. empty columns is the live path's point.
  const retiredCount = detected.filter(s => !liveEmptyCol(String(s.id)) && (s.count || 0) === 0).length;
  // Some TiS-snapshot status ids never resolve to a name (custom statuses have no
  // name anywhere in a [CHART] export — see the note rendered below).
  const unnamedIdCount = detected.filter(s => !s.fromStatusColumn && !(state.statusIdNames[s.id]) && isNumericStatusLabel(s.id)).length;
  // On a TiS snapshot the category map is keyed by numeric TiS id, but the current
  // status (row.status) is a NAME with no id linkage, so a re-categorisation reaches the
  // flow engine (Cycle/Active/Flow-Efficiency) but NOT WIP/CFD/Done — those keep reading
  // Jira's Status Category column (effectiveStatusCategory). Disclose that honestly here.
  // A no-TiS snapshot is name-keyed, so the editor IS authoritative there (no note); a
  // transition/live import is fully authoritative too.
  const tisSnapshotCatLimited = isTisSnapshotCatLimited();

  // A stage is visible if it has at least one shown card (a live status, or any
  // status when "show retired" is on). Reorder + the arrow-button end-caps operate on this
  // VISIBLE sequence so a hidden retired stage between two visible ones can't make a
  // reorder "skip" or wrongly disable an arrow.
  const cardKeysOf = (/** @type {LiveWorkflow['stages'][number]} */ st) => showRetired ? st.statuses : st.statuses.filter(k => (countByKey[String(k)] || 0) > 0 || liveEmptyCol(String(k)));
  const visibleStages = stages.filter(st => cardKeysOf(st).length > 0);
  const colsHtml = visibleStages.map((st, vidx) => {
    const shownKeys = cardKeysOf(st);
    const stageTickets = st.statuses.reduce((/** @type {number} */ a, k) => a + (countByKey[String(k)] || 0), 0);
    const moveOpts = html`${stages.filter(o => o.id !== st.id)
      .map(o => html`<option value="${o.id}">&rarr; ${o.name}</option>`)}<option value="__NEW__">&rarr; New stage</option>`;
    const cards = shownKeys.map(k => {
      const key = String(k);
      const c = countByKey[key] || 0;
      // An empty live column states what it is — a column on the board holding nothing right
      // now — and is shown plainly, never greyed as retired or hidden behind the toggle.
      const emptyColMeta = !liveEmptyCol(key) ? ''
        : fromBoardColByKey[key] ? html`no items &middot; board column`
        : html`no cards &middot; Project column`;
      const retired = c === 0 && !emptyColMeta;
      const dispName = nameByKey[key] || key;
      const meta = emptyColMeta
        || (fromColByKey[key] ? `${plural(c, 'item')}` : html`ID ${key} &middot; ${plural(c, 'item')}`);
      return html`
        <div class="status-card${retired ? ' is-retired' : ''}${emptyColMeta ? ' is-empty-column' : ''}" data-status-key="${key}" draggable="true" title="Drag to another stage to re-categorise">
          <div class="status-card-top">
            <span class="status-card-name">${dispName}</span>
            <span class="status-card-grip" aria-hidden="true">${icon('grip', 'sm')}</span>
          </div>
          <div class="status-card-meta">${meta}</div>
          <select class="status-move" data-status-key="${key}" aria-label="Move ${dispName} to another stage">
            <option value="">Move to stage&hellip;</option>${moveOpts}
          </select>
        </div>`;
    });
    const catOpts = CATS.map(c => html`<option value="${c.value}"${c.value === st.category ? ' selected' : ''}>${c.label}</option>`);
    return html`
      <div class="stage-col" data-stage-id="${st.id}" data-cat="${st.category}" role="listitem" aria-roledescription="reorderable stage">
        <div class="stage-col-head">
          <div class="stage-col-order">
            <button class="btn btn-ghost btn-icon stage-move" data-stage="${st.id}" data-dir="-1" type="button" aria-label="Move this stage earlier"${vidx === 0 ? ' disabled' : ''}>${icon('arrow-left')}</button>
            <button class="btn btn-ghost btn-icon stage-move" data-stage="${st.id}" data-dir="1" type="button" aria-label="Move this stage later"${vidx === visibleStages.length - 1 ? ' disabled' : ''}>${icon('arrow-right')}</button>
            <span class="stage-drag-handle" data-stage="${st.id}" draggable="true" aria-hidden="true" title="Drag to reorder this stage">${icon('grip', 'sm')}</span>
          </div>
          <input class="stage-name" data-stage="${st.id}" value="${st.name}" aria-label="Name for this stage" />
          <select class="stage-cat" data-stage="${st.id}" aria-label="Category for this stage">${catOpts}</select>
          <div class="stage-col-meta">${plural(stageTickets, 'item')} &middot; ${catLabel(st.category)}</div>
        </div>
        <div class="stage-col-body" data-stage-id="${st.id}">${cards.length ? cards : html`<div class="stage-col-empty">drop a status here</div>`}</div>
      </div>`;
  });

  grid.style.display = 'block';
  setHtml(grid, html`
    ${unnamedIdCount > 0 ? html`<div class="stage-editor-note">${unnamedIdCount} status${unnamedIdCount === 1 ? '' : 'es'} show as a numeric ID. A <strong>[CHART] Time in Status</strong> export stores status IDs, not names (Jira's CSV has no ID&rarr;name legend, and custom statuses can't be named from it). A <strong>Status Transition</strong> export shows real names, or names resolve via the Jira API later.</div>` : ''}
    ${tisSnapshotCatLimited ? html`<div class="stage-editor-note" id="tisCatLimitNote">Re-categorising here updates <strong>Cycle Time</strong>, <strong>Active Time</strong> and <strong>Flow Efficiency</strong>, but <strong>Work in Progress</strong>, the <strong>CFD</strong> and the <strong>Done</strong> count keep following Jira's own Status Category column, because a <strong>[CHART] Time in Status</strong> export doesn't link a current status to its time-in-status ID. To re-categorise those too, use a <strong>Status Transition</strong> export or connect to Jira live.</div>` : ''}
    <div class="stage-editor-toolbar">
      ${retiredCount > 0 ? html`<label class="stage-retired-toggle"><input type="checkbox" id="stageShowRetired"${showRetired ? ' checked' : ''}> Show ${retiredCount} retired status${retiredCount === 1 ? '' : 'es'} (no current items &mdash; renamed or from another board)</label>` : ''}
    </div>
    <div class="stage-scroll-wrap">
      <div class="stage-editor" role="list">${colsHtml}</div>
    </div>
  `);
  // Live scroll affordance: keep the edge fades in sync with the row's scroll position.
  // The grid's innerHTML was just replaced, so the .stage-editor is a fresh node — (re)bind
  // its scroll listener and compute the initial state. (On the modal-open path scrollWidth is
  // 0 here because the modal is still display:none; openStageEditorModal recomputes post-show.)
  const _se = grid.querySelector('.stage-editor');
  if (_se) _se.addEventListener('scroll', () => updateStageOverflowAffordance(grid), { passive: true });
  updateStageOverflowAffordance(grid);

  if (hint) {
    // Count the stages actually RENDERED (visibleStages), not every stage — a
    // retired/empty stage is filtered out of the grid, so `stages.length` would
    // overstate what the user sees.
    hint.textContent = `· ${visibleStages.length} stage${visibleStages.length === 1 ? '' : 's'}, ${detected.length} status${detected.length === 1 ? '' : 'es'}`;
  }

  // Reset is available whenever the user has a persisted definition or legacy
  // overrides for this workflow (both are cleared on reset → back to auto-detect).
  let hasPersisted = false;
  try {
    hasPersisted = !!localStorage.getItem(state.workflowDefStorageKey) || !!localStorage.getItem(state.statusOverridesStorageKey);
  } catch (e) { /* storage blocked — leave reset hidden */ }
  if (resetBtn) {
    resetBtn.style.display = hasPersisted ? '' : 'none';
    resetBtn.onclick = () => {
      try { localStorage.removeItem(state.workflowDefStorageKey); } catch (e) { /* ignore */ }
      try { localStorage.removeItem(state.statusOverridesStorageKey); } catch (e) { /* ignore */ }
      try { localStorage.removeItem(state.workflowConfirmedStorageKey); } catch (e) { /* ignore */ }
      normalizeRows();          // re-seed the default definition from inferred categories
      renderStatusOverridePanel();
      refresh();
    };
  }

  wireStageEditorHandlers(grid);
}

/** @param {HTMLElement} grid */
function wireStageEditorHandlers(grid) {
  // Stage reorder (keyboard-friendly arrow buttons — the path tests drive). Reorder is relative
  // to the VISIBLE columns so hidden retired stages don't make a move skip a slot.
  const visibleStageIds = [.../** @type {NodeListOf<HTMLElement>} */ (grid.querySelectorAll('.stage-col'))].map(c => c.dataset.stageId);
  /** @type {NodeListOf<HTMLElement>} */ (grid.querySelectorAll('.stage-move')).forEach(btn => {
    btn.addEventListener('click', () => {
      commitWorkflowEdit(defReorderStage(state.workflowDefinition, btn.dataset.stage, Number(btn.dataset.dir), visibleStageIds));
    });
  });
  // Re-categorise a whole stage (the metric-affecting edit).
  grid.querySelectorAll('.stage-cat').forEach(sel => {
    sel.addEventListener('change', e => {
      commitWorkflowEdit(defSetStageCategory(state.workflowDefinition, /** @type {HTMLSelectElement} */ (e.target).dataset.stage, /** @type {HTMLSelectElement} */ (e.target).value));
    });
  });
  // Rename a stage — display only; commit on change/blur, but only if it changed
  // (so a focus-out with no edit doesn't churn a refresh).
  grid.querySelectorAll('.stage-name').forEach(inp => {
    const commit = (/** @type {Event} */ e) => {
      const stageId = /** @type {HTMLInputElement} */ (e.target).dataset.stage;
      const cur = (state.workflowDefinition.stages.find(s => s.id === stageId) || {}).name;
      const next = defRenameStage(state.workflowDefinition, stageId, /** @type {HTMLInputElement} */ (e.target).value);
      const got = (next.stages.find(s => s.id === stageId) || {}).name;
      if (got !== cur) commitWorkflowEdit(next);
    };
    inp.addEventListener('change', commit);
    inp.addEventListener('blur', commit);
  });
  // Move a status to another stage (keyboard select — the path tests drive).
  grid.querySelectorAll('.status-move').forEach(sel => {
    sel.addEventListener('change', e => {
      const target = /** @type {HTMLSelectElement} */ (e.target).value;
      if (!target) return;
      commitWorkflowEdit(defMoveStatusToStage(state.workflowDefinition, /** @type {HTMLSelectElement} */ (e.target).dataset.statusKey, target));
    });
  });
  // Retired-status visibility toggle (display only — re-render the panel).
  const retiredToggle = grid.querySelector('#stageShowRetired');
  if (retiredToggle) {
    retiredToggle.addEventListener('change', e => {
      state.showRetiredStatuses = /** @type {HTMLInputElement} */ (e.target).checked;
      renderStatusOverridePanel();
    });
  }
  // ── Two independent native-DnD gestures share this grid, so they MUST NOT cross-
  // fire (DND-1): a status CARD carries a `text/plain` payload and drops on a stage
  // BODY; a stage COLUMN carries a dedicated `application/x-stage-id` payload (set only
  // from the drag handle) and drops on a stage COL. Every drop target gates on the
  // payload TYPE, so a card dropped in a column's padding can never trigger a phantom
  // column reorder, and a column dragged over a body can never be mis-read as a card.
  const STAGE_DND_TYPE = 'application/x-stage-id';

  // (a) Status card → stage body: drag a status onto another stage to re-categorise.
  // Tests drive the Move-to menu path; this is the mouse enhancement over it.
  /** @type {string|null} */
  let dragSourceStageId = null;
  /** @type {NodeListOf<HTMLElement>} */ (grid.querySelectorAll('.status-card')).forEach(card => {
    card.addEventListener('dragstart', e => {
      const transfer = /** @type {DataTransfer} */ (e.dataTransfer);
      transfer.setData('text/plain', /** @type {string} */ (card.dataset.statusKey));
      transfer.effectAllowed = 'move';
      // Remember which stage the card came from so a drop back onto it can no-op.
      dragSourceStageId = /** @type {HTMLElement|null} */ (card.closest('[data-stage-id]'))?.dataset.stageId || null;
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      grid.querySelectorAll('.stage-col-body.drag-over').forEach(el => el.classList.remove('drag-over'));
    });
  });
  /** @type {NodeListOf<HTMLElement>} */ (grid.querySelectorAll('.stage-col-body')).forEach(body => {
    body.addEventListener('dragover', e => {
      if (/** @type {DataTransfer} */ (e.dataTransfer).types.includes(STAGE_DND_TYPE)) return;   // a column drag — let it bubble to the col
      e.preventDefault();
      body.classList.add('drag-over');
    });
    body.addEventListener('dragleave', () => body.classList.remove('drag-over'));
    body.addEventListener('drop', e => {
      const transfer = /** @type {DataTransfer} */ (e.dataTransfer);
      if (transfer.types.includes(STAGE_DND_TYPE)) return;   // not a card drop — leave it to the col
      e.preventDefault();
      body.classList.remove('drag-over');
      const key = transfer.getData('text/plain');
      const stageId = body.dataset.stageId;
      // Dropping a status back onto its own stage is a no-op move — skip the
      // commit + full re-render entirely rather than churning through it.
      if (key && stageId && stageId !== dragSourceStageId) {
        commitWorkflowEdit(defMoveStatusToStage(state.workflowDefinition, key, stageId));
      }
    });
  });

  // (b) Stage column → reorder (drag a column instead of clicking the arrow buttons). A
  // PROGRESSIVE ENHANCEMENT only — the arrow buttons above stay the keyboard/AT path the
  // specs drive, so drag-only never strands a keyboard user (WCAG 2.1.1 Keyboard /
  // 2.5.7 Dragging Movements). Drag is initiated from the handle only, so the stage
  // name input / category select inside the column stay normally interactive.
  // The dragged stage id, tracked in a closure: dragover runs in the HTML "protected
  // mode" where dataTransfer.getData() returns '' in every browser, so the self-column
  // check must read this, NOT getData() (which would never match → a spurious drop
  // stripe on hover-over-self). drop is NOT protected, so it still reads getData().
  /** @type {string|null|undefined} */
  let dragSourceColId = null;
  /** @type {NodeListOf<HTMLElement>} */ (grid.querySelectorAll('.stage-drag-handle')).forEach(handle => {
    handle.addEventListener('dragstart', e => {
      const col = /** @type {HTMLElement|null} */ (handle.closest('.stage-col'));
      if (!col) { e.preventDefault(); return; }
      const transfer = /** @type {DataTransfer} */ (e.dataTransfer);
      dragSourceColId = col.dataset.stageId;
      transfer.setData(STAGE_DND_TYPE, /** @type {string} */ (col.dataset.stageId));
      transfer.effectAllowed = 'move';
      // Drag the whole column as the ghost image, not just the tiny handle glyph.
      try { transfer.setDragImage(col, 18, 12); } catch (_) { /* setDragImage unsupported — default ghost is fine */ }
      col.classList.add('stage-dragging');
    });
    handle.addEventListener('dragend', () => {
      dragSourceColId = null;
      grid.querySelectorAll('.stage-col').forEach(c =>
        c.classList.remove('stage-dragging', 'stage-drop-before', 'stage-drop-after'));
    });
  });
  /** @type {NodeListOf<HTMLElement>} */ (grid.querySelectorAll('.stage-col')).forEach(col => {
    col.addEventListener('dragover', e => {
      if (!/** @type {DataTransfer} */ (e.dataTransfer).types.includes(STAGE_DND_TYPE)) return;   // a card drag — not ours
      e.preventDefault();
      if (col.dataset.stageId === dragSourceColId) return;  // hovering its own column (getData is '' here)
      const r = col.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      col.classList.toggle('stage-drop-after', after);
      col.classList.toggle('stage-drop-before', !after);
    });
    col.addEventListener('dragleave', () => col.classList.remove('stage-drop-before', 'stage-drop-after'));
    col.addEventListener('drop', e => {
      const transfer = /** @type {DataTransfer} */ (e.dataTransfer);
      if (!transfer.types.includes(STAGE_DND_TYPE)) return;   // a card drop — handled on the body
      e.preventDefault();
      e.stopPropagation();
      const after = col.classList.contains('stage-drop-after');
      col.classList.remove('stage-drop-before', 'stage-drop-after');
      const draggedId = transfer.getData(STAGE_DND_TYPE);
      const dropColId = col.dataset.stageId;
      if (!draggedId || !dropColId || draggedId === dropColId) return;
      // Final visible slot = the reference column's index among the OTHER visible
      // stages, +1 when dropping on its right half. defMoveStageToIndex clamps + no-ops.
      const visWithout = visibleStageIds.filter(id => id !== draggedId);
      const refIdx = visWithout.indexOf(dropColId);
      if (refIdx < 0) return;
      commitWorkflowEdit(defMoveStageToIndex(state.workflowDefinition, draggedId, refIdx + (after ? 1 : 0), visibleStageIds));
    });
  });
}

function resetFilters() {
  state.filterableCols.forEach(fcol => {
    state.filters[fcol.key] = new Set(fcol.values);
  });
  resetGlobalDateRange();
  state.chartDateRanges = {};                 // "Reset filters" clears per-chart windows too
  clearMCSamplingWindow();              // ...and the MC sampling-window brush
  // ...and the what-if pace multiplier (the last sibling MC session override).
  // Unlike beginNewDataset, resetFilters does NOT rebuild the MC card
  // markup, so the live #mcWhatifScale input keeps its old value — sync the
  // displayed value and its scenario ring directly, or the box would read ×N
  // while state reads 1. The refresh() below re-renders the forecast (and clears
  // the basis-subtitle "What-if active" disclosure) on the forecast tab.
  resetMCScale();
  const whatifInput = /** @type {HTMLInputElement|null} */ (document.getElementById('mcWhatifScale'));
  if (whatifInput) {
    whatifInput.value = '1';
    whatifInput.classList.remove('whatif-active');
  }
  // ...and the split-rate range (same live-input caveat as the what-if pace box).
  resetMCSplit();
  const splitInput = /** @type {HTMLInputElement|null} */ (document.getElementById('mcSplitRate'));
  if (splitInput) {
    splitInput.value = '1';
    splitInput.classList.remove('whatif-active');
  }
  /** @type {HTMLInputElement} */ (document.getElementById('dateFrom')).value = '';
  /** @type {HTMLInputElement} */ (document.getElementById('dateTo')).value = '';
  buildFilters();
  refresh();
}

// Render the active-filter pill bar that sits above the collapsed Filters & Settings.
// Only shows pills for filters that DIFFER from "all selected" (which is the default
// state after beginNewDataset). The point is to make the user's current scope
// visible without forcing them to open the filter panel — and to give them a one-click
// way to remove a single constraint.
//
// Date range, the completion rule, and the "Exclude sub-tasks" toggle each get
// their own pill when active. Multi-value filters show the count of selected values
// when not all are selected.
function renderActiveFilters() {
  const bar = document.getElementById('activeFiltersBar');
  if (!bar) return;
  /** @type {{key: string, val: string|SafeHtml, kind?: string, clearLabel?: string, focusChartId?: string, action: () => void}[]} */
  const pills = [];

  state.filterableCols.forEach(fcol => {
    const sel = state.filters[fcol.key];
    if (!sel) return;
    const total = fcol.values.length;
    if (sel.size === total) return; // unchanged from default
    let valLabel;
    if (sel.size === 0) {
      valLabel = html`<em>(none selected)</em>`;
    } else if (sel.size <= 2) {
      valLabel = [...sel].join(', ');
    } else if (sel.size <= total - 1 && total - sel.size <= 2) {
      // "all except X, Y" reads more naturally when only 1-2 are excluded
      const excluded = fcol.values.filter(v => !sel.has(v));
      valLabel = `all except ${excluded.join(', ')}`;
    } else {
      valLabel = `${sel.size} of ${total}`;
    }
    pills.push({
      key: fcol.label,
      val: valLabel,
      action: () => {
        // Reset just this filter to all-selected
        state.filters[fcol.key] = new Set(fcol.values);
        buildFilters();
        refresh();
      },
    });
  });

  // Date range pill
  if (state.dateRange.from || state.dateRange.to) {
    pills.push({
      key: 'Date',
      val: `${formatScopeDate(state.dateRange.from)} → ${formatScopeDate(state.dateRange.to)}`,
      kind: 'date',
      action: () => {
        resetGlobalDateRange();
        const fromEl = /** @type {HTMLInputElement|null} */ (document.getElementById('dateFrom'));
        const toEl = /** @type {HTMLInputElement|null} */ (document.getElementById('dateTo'));
        if (fromEl) fromEl.value = '';
        if (toEl) toEl.value = '';
        refresh();
      },
    });
  }

  // Per-chart date overrides: each active window gets its own
  // removable chip, so chart-local scope is visible from the persistent bar
  // without hunting the chart headers. Removing the chip = "Reset to global"
  // (delete the entry — same semantics as the popover's reset), which also
  // covers the bound-less 'All time' override.
  PER_CHART_DATE_IDS.forEach(chartId => {
    if (!chartWindow(chartId)) return;
    const chartName = PER_CHART_DATE_NAMES[chartId];
    pills.push({
      key: `${chartName}:`,
      val: chartDateLabel(chartId),
      kind: 'chart-date',
      clearLabel: `Clear ${chartName} date override`,
      focusChartId: chartId,
      // Same path as the popover's Clear button: deletes the override and
      // refresh()es (closeChartDatePopover is a no-op when it's closed).
      action: () => applyChartWindow(chartId, null, null),
    });
  });

  // Sub-tasks pill — only when the default exclusion is off.
  if (state.childSplitExclusion === 'none') {
    pills.push({
      key: 'Type filter',
      val: 'including sub-tasks',
      action: () => {
        state.childSplitExclusion = 'by-level';
        const cb = /** @type {HTMLInputElement|null} */ (document.getElementById('excludeSubtasksToggle'));
        if (cb) cb.checked = true;
        refresh();
      },
    });
  }

  // Old-rule pill: a Snapshot saved while the setting was an on/off switch left tasks out too.
  if (state.childSplitExclusion === 'tasks-by-name') {
    pills.push({
      key: 'Type filter',
      val: 'tasks left out, as this Snapshot was saved',
      clearLabel: 'Count tasks again',
      action: () => {
        state.childSplitExclusion = 'by-level';
        const cb = /** @type {HTMLInputElement|null} */ (document.getElementById('excludeSubtasksToggle'));
        if (cb) cb.checked = true;
        refresh();
        // refresh() redraws the bar and removes the pressed button, so focus goes to the
        // button that opens the drawer holding the switch.
        document.getElementById('filtersToggle')?.focus();
      },
    });
  }

  // Parent-items pill — only when the default exclusion is off.
  if (state.excludeContainers !== true) {
    pills.push({
      key: 'Containers',
      val: 'including parent items',
      action: () => {
        state.excludeContainers = true;
        const cb = /** @type {HTMLInputElement|null} */ (document.getElementById('excludeContainersToggle'));
        if (cb) cb.checked = true;
        refresh();
      },
    });
  }

  if (pills.length === 0) {
    setHtml(bar, html`
      <span class="active-filters-label">Scope</span>
      <span class="active-filters-empty">All ${state.rows.length} items · no filters active</span>
      <span style="flex:1"></span>
    `);
  } else {
    setHtml(bar, html`
      <span class="active-filters-label">Filtered to</span>
      ${pills.map((p, i) => html`
        <span class="filter-pill ${p.kind || ''}">
          <span class="pill-key">${p.key}</span>
          <span class="pill-val">${p.val}</span>
          <button class="pill-x" data-pill-idx="${i}" type="button" aria-label="${p.clearLabel || `Remove ${p.key} filter`}">${icon('close', 'sm')}</button>
        </span>
      `)}
      <span style="flex:1"></span>
      <span class="active-filters-label" style="color:var(--text-dim);">${state.filtered.length} of ${state.rows.length} items</span>
    `);
    /** @type {NodeListOf<HTMLElement>} */ (bar.querySelectorAll('.pill-x')).forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(/** @type {string} */ (btn.dataset.pillIdx));
        if (isNaN(idx) || !pills[idx]) return;
        const pill = pills[idx];
        pill.action();
        if (pill.focusChartId) focusChartDateOpener(pill.focusChartId);
      });
    });
  }

  // Update the active-filter count badge on the drawer toggle button (in the
  // persistent strip, so it stays correct across refreshes).
  const fc = document.getElementById('filterCount');
  if (fc) {
    fc.textContent = pills.length === 0 ? '' : String(pills.length);
    fc.style.display = pills.length === 0 ? 'none' : '';
  }
}

// The bug and abandonment charts share bar geometry and axes. Each series supplies its own ink.
/** @template T @param {string} label @param {T[]} data @param {string[]} fill @param {string} border @returns {MountDataset<T>} */
function flowBarDataset(label, data, fill, border) {
  return { label, data, backgroundColor: fill, borderColor: border, borderWidth: 1, borderRadius: 2 };
}
// A flow bar's fill: the series' own opaque ink, or that same ink at reduced alpha for a partial week, whose border
// stays opaque (the one exception to the opaque-fill rule in docs/DESIGN-SYSTEM.md).
/** @param {string} ink an opaque '#rrggbb' series colour @param {boolean} partial */
function flowBarFill(ink, partial) {
  return partial ? `rgba(${[1, 3, 5].map(i => parseInt(ink.slice(i, i + 2), 16)).join(', ')}, 0.30)` : ink;
}
// Per axis bucket, what a flow bar chart counts: the Throughput chart's coverage rule, applied to a weekly axis only.
/** @param {string} chartId @param {readonly Date[]} axis @param {unknown} period @param {number} earliestSampleMs */
function flowBarCoverage(chartId, axis, period, earliestSampleMs) {
  const bounds = chartCoverageBounds(chartId, earliestSampleMs);
  return periodCoverage(axis.map(date => ({ date })), period, bounds.firstMs, bounds.cutoffMs).map(c => ({ ...c, partial: period === 'week' && c.partial }));
}
// The tooltip callback shared by the weekly flow bar charts: a partial week names its counted days.
/** @param {{partial: boolean, countedFrom: number, countedTo: number}[]} coverage */
function flowBarPartialWeekLine(coverage) {
  return (/** @type {{dataIndex: number}[]} */ items) => coverage[items[0].dataIndex].partial ? [partialWeekLine(coverage[items[0].dataIndex])] : [];
}
/** @param {unknown} period @param {string} xTitle @param {string} yTitle @param {boolean} [partialWeeks] */
function flowBarTimeAxis(period, xTitle, yTitle, partialWeeks = false) {
  const titleOf = (/** @type {string|string[]} */ text) => ({ display: true, text, color: chartDefaults.color, font: { size: 11 } });
  return {
    x: { type: 'time', time: { unit: period === 'day' ? 'day' : 'week', isoWeekday: true }, ticks: { autoSkip: true }, grid: { color: chartDefaults.grid }, title: titleOf(partialWeeks && period === 'week' ? [xTitle, PARTIAL_WEEKS_NOTE] : xTitle) },
    y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: chartDefaults.grid }, title: titleOf(yTitle) },
  };
}

/** @param {string} name @param {HTMLCanvasElement} ctx @param {readonly Date[]} axis @param {unknown} period @returns {boolean} */
function prepareFlowBarViewport(name, ctx, axis, period) {
  const plot = /** @type {HTMLElement} */ (ctx.parentElement);
  plot.style.minWidth = `${16 * axis.length + 128}px`;
  const previous = state.charts[name];
  const points = /** @type {{x: Date}[]} */ (previous && previous.data.datasets[0].data);
  return !previous || previous.canvas !== ctx
    || /** @type {{x: {time: {unit: string}}}} */ (previous.options.scales).x.time.unit !== period
    || points.length !== axis.length
    || +points[0].x !== +axis[0]
    || +points[points.length - 1].x !== +axis[axis.length - 1];
}

function flowBarDevicePixelRatio() {
  return Math.min(window.devicePixelRatio, 2);
}

/** @param {MountedChart} chart */
function syncFlowBarLegend(chart) {
  /** @type {NodeListOf<HTMLElement>} */ (/** @type {HTMLElement} */ (chart.canvas.closest('.flow-bar-frame')).querySelectorAll('[data-flow-series]')).forEach(button => {
    const index = Number(button.dataset.flowSeries);
    button.setAttribute('aria-pressed', String(chart.isDatasetVisible(index)));
    button.onclick = () => {
      chart.setDatasetVisibility(index, !chart.isDatasetVisible(index));
      chart.update();
      syncFlowBarLegend(chart);
    };
  });
}

/** @param {Event} event */
function resizeChartsForPrint(event) {
  const printing = event.type === 'beforeprint' || (event.type !== 'afterprint' && chartPrintMedia.matches);
  if (printing) buildVisibleDeferredCharts();
  const surface = printing ? themeSurfaceColor() : null;
  for (const chart of Object.values(state.charts)) {
    if (!chart || !chart.canvas.isConnected || !chart.canvas.getClientRects().length) continue;
    // A running Chart.js morph defers resize until its next frame; print needs the final draw now.
    chart.stop();
    chart.resize();
    chart.update('none');
    if (surface !== null) {
      // Chromium can print a transparent redrawn canvas on white, washing out light labels.
      const ctx = chart.ctx;
      ctx.save();
      ctx.resetTransform();
      ctx.globalCompositeOperation = 'destination-over';
      const panel = chart.canvas.closest('.mc-sampling-strip, .mc-input-distribution');
      ctx.fillStyle = panel ? getComputedStyle(panel).backgroundColor : surface;
      ctx.fillRect(0, 0, chart.canvas.width, chart.canvas.height);
      ctx.restore();
    }
    const viewport = chart.canvas.closest('.flow-bar-viewport');
    if (viewport) viewport.scrollLeft = 0;
  }
}
window.addEventListener('beforeprint', resizeChartsForPrint);
window.addEventListener('afterprint', resizeChartsForPrint);
const chartPrintMedia = window.matchMedia('print');
chartPrintMedia.addEventListener('change', resizeChartsForPrint);

/** @typedef {QualityFigures['flow']['weeks'][number]} QualityWeek */
/** @param {QualityWeek} week */
function qualityWeekDates(week) {
  return `${formatScopeDate(new Date(week.countedFrom))} to ${formatScopeDate(new Date(week.countedTo))}`;
}

/** @param {QualityFigures['flow']} flow */
function bugKeyGap(flow) {
  // Only a status-history file has keyless rows, and it counts only uniquely keyed items, so the two causes never mix.
  if (flow.keylessBugs.length) return `Backlog unavailable: ${plural(flow.keylessBugs.length, 'bug row')} in the file with no issue key, so the backlog could miss a bug. Load unique item identities and reload.`;
  return flow.unidentified.size
    ? `Backlog unavailable: ${plural(flow.unidentified.size, 'bug row')} with repeated or missing issue keys, so one bug can count more than once. Load unique item identities and reload.`
    : '';
}

// everyOpenBug: the reading is the whole open-bug count, which is short by each open row with no key.
/** @param {QualityFigures['flow']} flow @param {readonly NormalizedIssue[]} rows @param {boolean} [everyOpenBug] */
function bugRowNote(flow, rows, everyOpenBug = false) {
  const count = rows.filter(row => flow.unidentified.has(row)).length;
  const omitted = everyOpenBug ? flow.keylessBugs.filter(isOpenBug).length : 0;
  return [
    count ? `Counts rows: ${count} with repeated or missing issue keys` : '',
    omitted ? `Not counted: ${plural(omitted, 'open bug row')} in the file with no issue key` : '',
  ].filter(Boolean).join('. ');
}

// What an empty open-bug view says in place of "no open bugs" while an open row is left out of it; else ''.
/** @param {QualityFigures['flow']} flow */
function noOpenBugsNote(flow) {
  return flow.keylessBugs.some(isOpenBug) ? 'No open bugs among counted rows' : '';
}

/** @param {QualityFigures['flow']} flow */
function bugBacklogGap(flow) {
  const dates = flow.undated || flow.ambiguous ? `Backlog unavailable. ${[
    flow.undated ? `${plural(flow.undated, 'bug')} with missing opening or exit dates` : '',
    flow.ambiguous ? `${plural(flow.ambiguous, 'bug')} with reversed dates or a reopen` : '',
  ].filter(Boolean).join(' and ')}. Check dates and status history, then reload.` : '';
  return [bugKeyGap(flow), dates].filter(Boolean).join(' ');
}

/** @param {QualityFigures['flow']} flow */
function qualityFlowScope(flow) {
  const untyped = flow.untyped ? `Known bugs only. ${plural(flow.untyped, 'item')} across all dates without an issue type.` : '';
  return [untyped, bugBacklogGap(flow)].filter(Boolean).join(' ');
}

/** @param {QualityFigures['flow']} [evidence] */
function renderBugChart(evidence) {
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById('bugChart'));
  if (!ctx || deferChartBuild('bugs')) return;
  const flow = evidence || selectedBugFlow();
  const { weeks, opened, closed } = flow;
  const list = /** @type {HTMLButtonElement} */ (document.getElementById('bugWeeks'));
  const subtitle = /** @type {HTMLElement} */ (document.getElementById('bugChartSubtitle'));
  const scope = /** @type {HTMLElement} */ (document.getElementById('bugChartScope'));
  // Keep undatable rows in the diagnostic, and include openings delivered after the window.
  // Bugs carried in count too, even in a window with no openings or closures, when the balance is known or
  // only status-history rows with no key, which are not counted rows, leave it unknown.
  // A repeated or missing key on a counted row means carried rows cannot size the chart.
  const bugsInView = getFilteredRowsExcept('type').filter(isBug);
  const noDates = bugsInView.length > 3 && !opened.length && !closed.length && !flow.otherExits.length
    && bugsInView.every(row => !row.created && !(isCompleted(row) && getCompletionDate(row)));
  const carried = flow.undated || flow.ambiguous || flow.unidentified.size > flow.keylessBugs.length ? 0 : flow.openingRows;
  const low = noDates || !weeks.length || Math.max(new Set([...bugsInView, ...opened, ...closed, ...flow.otherExits]).size,
    carried + opened.length) <= 3;
  if (flow.closingStock == null || low) state.qualityMode = 'weekly';
  const balance = state.qualityMode === 'backlog';
  const title = balance ? 'Open bug backlog' : 'Bugs opened vs closed';
  const heading = /** @type {HTMLElement} */ (document.getElementById('bugChartTitle'));
  heading.textContent = title;
  ctx.setAttribute('aria-label', title);
  const viewport = /** @type {HTMLElement} */ (ctx.closest('.flow-bar-viewport'));
  viewport.setAttribute('aria-label', balance ? 'Open bug backlog chart' : 'Bugs opened versus closed chart');
  for (const button of document.querySelectorAll('button[data-quality-mode]')) {
    const active = button.getAttribute('data-quality-mode') === state.qualityMode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.toggleAttribute('disabled', low || (!active && flow.closingStock == null));
  }
  list.hidden = low;
  list.setAttribute('aria-label', `List weeks in ${title}`);
  subtitle.textContent = '';
  scope.textContent = qualityFlowScope(flow);
  if (low) {
    const dateCauses = [flow.undated && 'missing opening or exit dates', flow.ambiguous && 'reversed dates or a reopen']
      .filter(Boolean).join(', ');
    // With no From date and no dated bug the window has no first day, so the dates leave no weeks.
    renderEmpty('bugs', ctx, noDates
      ? { lead: 'No bug activity to chart in this view.', rest: 'None of these bugs has a usable Created or completion date. Check those dates in the source, then reload the data.' }
      : flow.unidentified.size > flow.keylessBugs.length && weeks.length && flow.openingRows + opened.length > 3
        ? { lead: 'Repeated or missing issue keys keep this chart closed.', rest: 'Without distinct keys, bugs already open before these dates cannot be counted. Load unique item identities and reload.' }
        : dateCauses && (weeks.length || !state.dateRange.from) && flow.openingRows + flow.unsafeOpeningRows + opened.length > 3
          ? { lead: `Bugs with ${dateCauses} keep this chart closed.`, rest: 'Bugs already open before these dates cannot be counted. Check dates and status history, then reload.' }
          : { lead: 'Too few bugs in this view to chart a trend.', rest: 'A trend needs more than 3 bugs. This chart ignores the Issue Type filter, so widen the date window or the other filters to see more history.' });
    return;
  }
  list.onclick = () => { list.focus(); openBugWeeksPanel(flow); };
  const axis = weeks.map(week => week.date);
  const resetScroll = prepareFlowBarViewport('bugs', ctx, axis, 'week');
  subtitle.textContent = flow.dropped
    ? `Showing the most recent ${axis.length.toLocaleString()} weeks (${flow.dropped.toLocaleString()} earlier omitted). Totals cover the full window.`
    : '';
  const net = opened.length - closed.length;
  scope.textContent = [balance ? `Start ${flow.openingStock} · Peak ${flow.peak} · End ${flow.closingStock}`
    : `${opened.length} opened · ${closed.length} closed · Net ${net > 0 ? '+' : ''}${net}`,
    flow.otherExits.length ? plural(flow.otherExits.length, 'other exit') : '', qualityFlowScope(flow)].filter(Boolean).join(' · ');
  const legend = /** @type {HTMLElement} */ (document.querySelector('#bugCardBody .flow-bar-legend'));
  legend.hidden = balance;
  /** @param {'opened'|'closed'} field @param {string} label @param {string} colour */
  const bars = (field, label, colour) => flowBarDataset(label, weeks.map(w => ({ x: w.date, y: w[field].length })),
    weeks.map(w => flowBarFill(colour, w.partial)), colour);
  const datasets = balance ? [{
    label: 'Open at end', data: weeks.map(w => ({ x: w.date, y: /** @type {number} */ (w.closingStock) })),
    borderColor: chartAccentHex(), backgroundColor: chartAccentHex(), pointRadius: 4, pointHitRadius: 8,
  }] : [bars('opened', 'Opened', chartTheme.opened), bars('closed', 'Closed', chartTheme.closed)];
  const chart = upsertChart('bugs', ctx, {
    type: balance ? 'line' : 'bar',
    data: { datasets },
    options: {
      responsive: true, maintainAspectRatio: false, devicePixelRatio: flowBarDevicePixelRatio,
      interaction: { mode: 'index', intersect: false },
      onClick: (/** @type {unknown} */ _event, /** @type {{index: number}[]} */ elements) => {
        if (!elements.length) return;
        viewport.focus({ preventScroll: true });
        openBugWeekPanel(weeks[elements[0].index], flow);
      },
      plugins: { legend: { display: false }, tooltip: { callbacks: {
        label: (/** @type {{dataset: {label: string}, parsed: {y: number}, dataIndex: number}} */ item) =>
          `${item.dataset.label}: ${item.parsed.y} · ${qualityWeekDates(weeks[item.dataIndex])}`,
        afterBody: flowBarPartialWeekLine(weeks),
      } } },
      scales: flowBarTimeAxis('week', 'Week', 'Bugs', !balance)
    }
  });
  if (resetScroll) viewport.scrollLeft = 0;
  if (!balance) syncFlowBarLegend(chart);
}

// Present-moment snapshot of the open bug backlog, grouped by current status and
// coloured by category (To Do vs In Progress). The companion to renderBugChart's
// historical opened-vs-closed flow view. Two deliberate scope choices:
//   • IGNORES the global date window (getFilteredRowsIgnoringDate) — "what's open
//     right now" is a stock, and a historical date range must not hide an old-but-
//     still-open bug. A recent window would drop older open bugs because open
//     items are matched on their Created date.
//   • IGNORES the Issue Type filter (skipKey 'type'), like the rest of the Quality
//     cluster, so filtering the board to Type = Story doesn't blank the bug view.
// Click-through: each bar drills into the open bugs in that status via the bar
// onClick below (openBugListPanel), mirroring the aging chart's dot drill-in.
function renderBugStatusChart() {
  if (state.githubRepository) { destroyChart('bugStatus'); return; }
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById('bugStatusChart'));
  if (!ctx?.closest('#detailPanel')) return;

  const openBugs = getOpenBugs();
  // The Waiting legend entry shows only when a wait-category bar is drawn.
  const waitLegend = /** @type {HTMLElement} */ (document.querySelector('.quality-legend-item[data-cat="wait"]'));
  // List statuses: the bars are canvas-only, so this button is the keyboard and touch route to
  // the same open-bug lists. Shown only while bars are drawn.
  const listBtn = /** @type {HTMLElement} */ (document.getElementById('bugStatusListBtn'));

  // No open bugs is a real, healthy state — name it rather than leaving the
  // chart blank (no silent empty charts).
  if (openBugs.length === 0) {
    waitLegend.hidden = true;
    listBtn.hidden = true;
    const emptyNote = noOpenBugsNote(selectedBugFlow());
    renderEmpty('bugStatus', ctx, emptyNote
      ? { lead: `${emptyNote}.`, rest: 'A bug row with no issue key is not counted. Load unique item identities and reload.' }
      : { lead: 'No open bugs in this view.', rest: 'No unresolved bug matches the current filters. This snapshot ignores the date window and the Issue Type filter, so widen the other filters if you expected some.' });
    return;
  }

  // Tally by current status name; remember each status's category so the bar can be
  // coloured To Do vs In Progress. Resolve through effectiveStatusCategory — the ONE
  // override-aware resolver for both input formats. (Previously this keyed
  // state.statusCategoriesById on b.statusId, a field never set on a row, so the
  // lookup was always undefined and every bar fell back to 'active' — the same dead-
  // statusId defect fixed in the CFD departure pool.) A 'wait'-category bug takes the
  // Wait colour; wait only arises from a user override.
  const byStatus = new Map(); // name -> { count, category }
  openBugs.forEach(b => {
    const name = openBugStatusName(b);
    const cat = effectiveStatusCategory(b) || 'active';
    const e = byStatus.get(name) || { count: 0, category: cat };
    e.count++;
    byStatus.set(name, e);
  });

  // Order by WORKFLOW STAGE (left→right), so the backlog reads in flow sequence
  // like the CFD and Time-in-status — not by raw count. The bars key by status
  // NAME, but state.stageIndexOf keys by status KEY (numeric TiS id on snapshot,
  // name on transitions), so map NAME→stage via the detected status set first
  // (buildStatusNameToStage — shared with the aging chart's column resolver).
  // Statuses with no stage (shouldn't happen) sort last; within a stage,
  // the bigger pile leads, then alphabetical for stability.
  const nameToStage = buildStatusNameToStage();
  const stageOf = (/** @type {string} */ name) => {
    const si = nameToStage.has(name) ? nameToStage.get(name) : null;
    return si == null || si < 0 ? Infinity : si;   // -1 = ambiguous name → sorts last too
  };
  const ordered = [...byStatus.entries()]
    .map(([name, v]) => ({ name, count: v.count, category: v.category }))
    .sort((a, b) => stageOf(a.name) - stageOf(b.name) || b.count - a.count || a.name.localeCompare(b.name));

  /** @type {Record<string, {fill: string, border: string}>} */
  const CAT_STYLE = {
    todo:   { fill: catRgba('todo', 0.8),               border: catHex('todo') },          // backlog
    active: { fill: catRgba('active', 0.8),             border: catHex('active') },        // in progress
    wait:   { fill: catRgba('wait', 0.8),               border: catHex('wait') },          // waiting
    done:   { fill: chartTheme.neutralExceptionRgba(0.75), border: chartTheme.neutralException }, // edge: open-but-Done-category
  };
  const styleFor = (/** @type {string} */ cat) => CAT_STYLE[cat] || CAT_STYLE.active;

  upsertChart('bugStatus', ctx, {
    type: 'bar',
    data: {
      labels: ordered.map(r => r.name),
      datasets: [{
        label: 'Open bugs',
        data: ordered.map(r => r.count),
        backgroundColor: ordered.map(r => styleFor(r.category).fill),
        borderColor: ordered.map(r => styleFor(r.category).border),
        borderWidth: 1,
        borderRadius: 2,
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true, maintainAspectRatio: false,
      // Click a bar to drill into the open bugs in that status (mirrors the aging
      // chart's dot drill-in). The bar's index maps back to `ordered`, whose name is
      // the same openBugStatusName the panel filters on, so the list matches the bar.
      onClick: (/** @type {AgingChartEvent} */ event, /** @type {AgingChartElement[]} */ elements) => {
        if (!elements || elements.length === 0) return;
        const item = ordered[elements[0].index];
        if (item) openBugListPanel({ status: item.name });
      },
      onHover: (/** @type {AgingChartEvent} */ event, /** @type {AgingChartElement[]} */ elements) => {
        const canvas = event.native && event.native.target;
        if (canvas) canvas.style.cursor = elements && elements.length ? 'pointer' : 'default';
      },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (/** @type {{parsed: {x: number}}} */ item) => ` ${item.parsed.x} open · click to list` } },
      },
      scales: {
        x: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: chartDefaults.grid }, title: { display: true, text: 'Open bugs', color: chartDefaults.color, font: { size: 11 } } },
        y: { grid: { display: false }, ticks: { color: chartDefaults.color, font: { size: 11 } } },
      }
    }
  });
  waitLegend.hidden = !ordered.some(r => r.category === 'wait');
  listBtn.hidden = false;
  listBtn.onclick = () => openBugStatusesPanel(ordered);
}

function renderAbandonedChart() {
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById('abandonedChart'));
  if (!ctx) return;
  // List periods: the keyboard and touch route to the period lists, shown only while bars are drawn.
  const listBtn = /** @type {HTMLElement} */ (document.getElementById('abandonedListBtn'));
  if (state.githubRepository) {
    /** @type {HTMLElement} */ (document.getElementById('abandonedChartSubtitle')).textContent = '';
    listBtn.hidden = true;
    renderEmpty('abandoned', ctx, { rest: GITHUB_REPOSITORY_NO_STAGES });
    return;
  }
  // Truncation disclosure: reset to the base description here so an
  // empty render drops any stale "N earlier omitted" clause; the data path appends
  // it from axis.dropped, mirroring the throughput subtitle.
  const abSubBase = 'Items cancelled after the commitment point · flow leak';
  const abSub = document.getElementById('abandonedChartSubtitle');
  if (abSub) abSub.textContent = abSubBase;
  const abandoned = /** @type {{row: NormalizedIssue, date: Date}[]} */ (state.filtered
    .filter(r => isAbandoned(r))
    .map(r => ({ row: r, date: getCompletionDateOrUpdated(r) }))
    .filter(x => x.date));
  if (abandoned.length === 0) {
    listBtn.hidden = true;
    renderEmpty('abandoned', ctx, { lead: 'No abandoned items in this view.', rest: 'An item counts as abandoned when work on it started and it was then dropped. If you expected some, widen the date window or the filters.' });
    return;
  }
  if (deferChartBuild('abandoned')) return;
  const period = state.throughputPeriod;
  const buckets = new Map();
  abandoned.forEach(a => {
    const b = bucketDate(a.date, period);
    buckets.set(b.getTime(), (buckets.get(b.getTime()) || 0) + 1);
  });
  const keys = Array.from(buckets.keys()).sort((a, b) => a - b);
  // Calendar-based, DST-safe gap fill via the shared keep-recent axis helper.
  // Capture the axis BEFORE mapping — .map() drops the .dropped left-truncation
  // flag the helper sets, which the subtitle below discloses.
  const axis = gapFilledPeriodAxis(keys, period);
  const data = axis.map(d => ({ x: d, y: buckets.get(d.getTime()) || 0 }));
  if (abSub) abSub.textContent = abSubBase + (axis.dropped
    ? ` · showing the most recent ${axis.length.toLocaleString()} ${period === 'day' ? 'days' : 'weeks'} (${axis.dropped.toLocaleString()} earlier omitted)`
    : '');

  const coverage = flowBarCoverage('abandoned', axis, period,
    earliestDateMs(state.filteredNoDate.filter(r => isAbandoned(r)), getCompletionDateOrUpdated));
  const resetScroll = prepareFlowBarViewport('abandoned', ctx, axis, period);
  const chart = upsertChart('abandoned', ctx, {
    type: 'bar',
    data: {
      datasets: [flowBarDataset('Abandoned', data, coverage.map(c => flowBarFill(pctText(95), c.partial)), pctText(95))]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      devicePixelRatio: flowBarDevicePixelRatio,
      // Click a bar to list the items abandoned in that period.
      // openPeriodListPanel rebuilds the cohort through the same getCompletionDateOrUpdated,
      // so the list matches the bar.
      onClick: (/** @type {AgingChartEvent} */ event, /** @type {AgingChartElement[]} */ elements) => {
        if (!elements || elements.length === 0) return;
        const pt = data[elements[0].index];
        if (pt) openPeriodListPanel('abandoned', pt.x.getTime());
      },
      onHover: (/** @type {AgingChartEvent} */ event, /** @type {AgingChartElement[]} */ elements) => {
        const canvas = event.native && event.native.target;
        if (canvas) canvas.style.cursor = elements && elements.length ? 'pointer' : 'default';
      },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (/** @type {{parsed: {y: number}}} */ item) => ` ${item.parsed.y} abandoned · click to list`, afterBody: flowBarPartialWeekLine(coverage) } },
      },
      scales: flowBarTimeAxis(period, 'Period (resolved/cancelled date)', 'Items abandoned', true)
    }
  });
  if (resetScroll) /** @type {HTMLElement} */ (chart.canvas.closest('.flow-bar-viewport')).scrollLeft = 0;
  listBtn.hidden = false;
  listBtn.onclick = () => openChartPeriodsPanel('abandoned', data.map(p => ({ key: p.x.getTime(), count: p.y })));
}

// ── AGING WIP — stage-column layout (ActionableAgile-style) ────────────────
// The aging chart plots each in-flight item as a dot at (current workflow stage,
// total age since commitment), against the delivered-work percentile bands. The
// stage axis is what makes aging a bottleneck-LOCATING tool ("three items past
// P85, all stuck in Review") rather than just an age ranking.
// The dot's y is the item's TOTAL commitment→now age — NOT its time in the
// current stage — because the full-width bands come from total delivered cycle
// time; per-stage time in status against those bands would be a category error.

const AGING_EMPTY_COLUMN_CAP = 8;   // ≤8 in-progress stages: draw ALL columns (an empty,
                                    // drained stage is real signal). >8 = the uncurated
                                    // one-stage-per-status seed: draw only stages with
                                    // current dots and disclose the hidden count.
const AGING_BAND_AXIS_K      = 3;   // a band joins the y-axis only while ≤ K × oldest dot
                                    // age; further out it's clamped to the top with ' ↑'
                                    // (report, never drop — but don't squash the
                                    // dots to a third of the plot chasing a long tail)
const AGING_BAND_ZONES       = true;  // AA-style whisper-alpha zone fills behind the dots.
                                      // Default-on;
                                      // the flag stays as the one-line kill switch.
const AGING_FAN_MAX_HALF     = 0.38;  // swarm never exceeds ±0.38 column-units (separators ±0.5;
                                      // < 0.5 keeps Math.round(p.x) → column-index recovery valid)
const AGING_DENSE_COLUMN     = 25;    // dots per column above which pointRadius drops 4 → 3

// Status display-NAME → stage index, built off the detected status set. The one
// bridge that works for every input format: transitions + no-TiS snapshots key
// stages by name (identity mapping), while TiS snapshots key stages by numeric id
// — there the row's current-status NAME resolves only via statusIdNames (reserved
// ids, the inferred backlog id, and user renames in the stage editor). EXACT match
// only: the aging footnote quotes the unmatched string verbatim so a user rename
// lands. Shared with renderBugStatusChart's flow-sequence bar ordering.
function buildStatusNameToStage() {
  const stageIndexOf = state.stageIndexOf || (() => null);
  const m = new Map();
  state.detectedStatusIds.forEach(s => {
    const nm = state.statusIdNames[s.id] || s.name || String(s.id);
    const si = stageIndexOf(s.id);
    if (!m.has(nm)) { m.set(nm, si); return; }
    // Two detected ids sharing one display name (a user rename colliding with a
    // reserved-id seed name, or two renames) that resolve to DIFFERENT stages: a
    // first-wins pick would place every same-named row in a possibly-wrong column
    // with no signal — the one branch that could be silently wrong rather than
    // visibly degraded. Mark the name ambiguous (-1): the aging chart routes it
    // to Unplaced with its own reason, the bug-status bars sort it last.
    if (m.get(nm) !== si) m.set(nm, -1);
  });
  return m;
}

// A row's current stage index, or null when unknowable. Direct key lookup first
// (name-keyed workflows: transitions + no-TiS snapshots), then the name→id bridge
// (TiS snapshots; -1 = ambiguous name → unknowable). Null routes the item to the
// visible "Unplaced" column — a silent drop would violate the no-silent-empty-
// charts contract.
/** @param {NormalizedIssue} row @param {Map<unknown, number|null>} nameToStage @returns {number|null} */
function resolveAgingStage(row, nameToStage) {
  const stageIndexOf = state.stageIndexOf || (() => null);
  const direct = stageIndexOf(row.status);
  if (direct != null) return direct;
  const bridged = nameToStage.get(row.status);
  return bridged == null || bridged < 0 ? null : bridged;
}

// Partition started and unfinished work into ordered stage columns. Keep active/wait
// stages and populated To Do stages with eligible parked work in DEFINITION order,
// never a commitmentStageIndex/doneStageIndex slice: a todo stage can follow an active
// one. Items that can't be placed (status in no stage, or snapshot recategorisation
// desync: isWIP by the raw Jira column
// while the resolved stage is categorised To Do/Done) collect in one trailing
// 'unplaced' column with a per-item reason for the tooltip. Invariant: at least
// one column whenever the cohort is non-empty.
/** @param {AgingItem[]} aged @returns {AgingColumns} */
function buildAgingColumns(aged) {
  const stages = (state.workflowDefinition && state.workflowDefinition.stages) || [];
  const nameToStage = buildStatusNameToStage();
  const parkedStages = new Set(aged.filter(it => isParkedAgingItem(it.row))
    .map(it => resolveAgingStage(it.row, nameToStage)));
  const inProg = stages.map((st, i) => ({ st, i }))
    .filter(x => x.st.category === 'active' || x.st.category === 'wait'
      || (x.st.category === 'todo' && parkedStages.has(x.i)));
  if (inProg.length === 0) {
    // No active/wait or populated parked stage exists (snapshot-only in practice).
    // Pool everything into one column: the age-vs-band read still works, the footnote
    // says why there are no stage columns.
    aged.forEach(it => { it.reason = 'no workflow stage is categorised In Progress or Wait'; it.unplacedKind = 'unmapped'; });
    return {
      cols: [{ kind: 'unplaced', name: 'All WIP', items: aged.slice() }],
      unplacedCount: aged.length, desyncCount: 0, hiddenEmptyCount: 0,
      groupedEmptyCount: 0, hasNumericIdCols: false,
      zeroStageMode: true, unmappedNames: [], unmappedMore: false,
    };
  }
  const byStage = new Map();
  /** @type {AgingItem[]} */
  const unplaced = [];
  /** @type {Record<string, string>} */
  const CAT_LABEL = { todo: 'To Do', done: 'Done', abandoned: 'Abandoned' };
  aged.forEach(it => {
    const si = resolveAgingStage(it.row, nameToStage);
    if (si == null || si < 0 || si >= stages.length) {
      it.reason = nameToStage.get(it.row.status) === -1
        ? `status '${it.status}' matches more than one workflow stage — resolve it in the stage editor`
        : `status '${it.status}' isn't linked to a workflow stage`;
      it.unplacedKind = 'unmapped';
      unplaced.push(it);
    } else if (stages[si].category !== 'active' && stages[si].category !== 'wait'
      && !(stages[si].category === 'todo' && isParkedAgingItem(it.row))) {
      it.reason = `counts as work-in-progress, but its stage '${stages[si].name}' is categorised ${CAT_LABEL[/** @type {string} */ (stages[si].category)] || stages[si].category}`;
      it.unplacedKind = 'desync';
      unplaced.push(it);
    } else {
      if (!byStage.has(si)) byStage.set(si, []);
      byStage.get(si).push(it);
    }
  });
  // Column display name: a [CHART] Time-in-Status snapshot stores status
  // IDs, not names, so a custom status is unnameable from the CSV and renders as
  // a raw numeric id (e.g. "10002"). A stage name is only still numeric when no
  // upstream name exists (statusIdNames empty); resolveStatusDisplayName then
  // gives it one last canonical pass (statusIdNames → reserved-id table) so the
  // few resolvable ids read as names — the rest stay numeric and the footnote
  // hints why.
  const displayName = (/** @type {{name: unknown}} */ st) => {
    const s = String(st.name);
    return isNumericStatusLabel(s) ? resolveStatusDisplayName(s) : s;
  };
  const isEmptyStage = (/** @type {{i: number}} */ x) => (byStage.get(x.i) || []).length === 0;
  // a zero-WIP stage whose name is STILL a bare numeric id carries no
  // readable signal and squeezes the populated lane (on the sample board, four
  // such columns eat ~60% of the width and overplot the one populated lane).
  // Collapse those into a single "other stages" marker — still SHOWN, not deleted
  // (honours the §3 "see the whole workflow" intent), but the populated column
  // gets its width back. A NAMED drained stage (e.g. an empty "Review") keeps its
  // own column — a drained, named stage is real bottleneck signal. The uncurated
  // >8-stage seed path is unchanged: prune every empty and disclose the count.
  // One pass: partition into kept vs cryptic-empty so displayName runs once each.
  let stageCols, groupedEmptyCount = 0, hiddenEmptyCount = 0;
  if (inProg.length <= AGING_EMPTY_COLUMN_CAP) {
    /** @type {typeof inProg} */
    const kept = [];
    /** @type {typeof inProg} */
    const cryptic = [];
    inProg.forEach(x => (isEmptyStage(x) && isNumericStatusLabel(displayName(x.st)) ? cryptic : kept).push(x));
    groupedEmptyCount = cryptic.length;
    stageCols = kept;
  } else {
    stageCols = inProg.filter(x => !isEmptyStage(x));
    hiddenEmptyCount = inProg.length - stageCols.length;
  }
  /** @type {AgingColumn[]} */
  const cols = stageCols.map(x => ({ kind: 'stage', name: /** @type {string} */ (displayName(x.st)), items: byStage.get(x.i) || [] }));
  // No lane is spent on a zero-count "other stages" marker: the cryptic empties
  // are disclosed in the footnote (groupedEmptyCount) instead of drawn, so the
  // width goes to the columns that hold dots.
  if (unplaced.length) cols.push({ kind: 'unplaced', name: 'Unplaced', items: unplaced });
  const unmappedDistinct = [...new Set(unplaced.filter(it => it.unplacedKind === 'unmapped').map(it => String(it.status)))].sort();
  // Hint trigger: a VISIBLE column is labelled by a numeric id. The
  // grouped cryptic empties occupy no lane, so they do not
  // trigger the on-axis numeric-id explanation — their own footnote segment
  // discloses them.
  const hasNumericIdCols = cols.some(c => c.kind === 'stage' && isNumericStatusLabel(c.name));
  return {
    cols,
    unplacedCount: unplaced.length,
    desyncCount: unplaced.filter(it => it.unplacedKind === 'desync').length,
    hiddenEmptyCount,
    groupedEmptyCount,
    hasNumericIdCols,
    zeroStageMode: false,
    unmappedNames: unmappedDistinct.slice(0, 3),
    unmappedMore: unmappedDistinct.length > 3,
  };
}

// Deterministic bee-swarm for one column's dots.
// Items sorted by (age, key) — a total order, no RNG, so identical inputs always
// produce identical points — then greedily placed centre-out at candidate offsets
// 0, +1, −1, +2, −2, … × one dot-diameter of pitch, taking the first slot whose
// PIXEL distance to every already-placed dot clears the dot diameter. Bumping in
// day-space and shrinking the pitch to fit the band would let a dense pile
// (34 in one column on the anonymised board) re-overlap exactly where it
// matters, out of reach of click-to-drill-down. Collisions are
// pixel-true here at a NOMINAL plot geometry (the 860×300 defaults below — the
// renderer passes only {nCols, radius}; measuring the canvas instead is a trap,
// see the call site). When a pile is wider than the band (> 2·kMax+1 slots),
// the spill cycles the slots evenly: bounded,
// deterministic overlap (multiplicity ≤ ceil(pile/slots)), never a crossed
// separator. Offsets stay ≤ AGING_FAN_MAX_HALF so Math.round(p.x) still recovers
// the column index (the radii lookup + tooltip contract).
/**
 * @param {AgingColumn} col @param {number} colIndex @param {number} yTop
 * @param {{nCols?: number, radius?: number, plotW?: number, plotH?: number}} [geom]
 * @returns {AgingSwarmPoint[]}
 */
function swarmColumnPoints(col, colIndex, yTop, geom) {
  const g = /** @type {Record<string, number>} */ (geom || {});
  const plotW = g.plotW > 0 ? g.plotW : 860;
  const plotH = g.plotH > 0 ? g.plotH : 300;
  const nCols = Math.max(1, g.nCols || 1);
  const r = g.radius > 0 ? g.radius : 4;
  const pxPerCol = plotW / nCols;                    // px per 1.0 column-unit
  const pxPerDay = plotH / Math.max(yTop, 1e-9);
  const D = 2 * r + 1;                               // min centre distance (1px gap)
  const D2 = D * D;
  // Pitch clamp: past ~37 visible columns, one dot-diameter exceeds the whole
  // ±0.38 band — without the clamp kMax's floor-to-1 would emit ±step offsets
  // OUTSIDE the band, breaking the Math.round(p.x) column-recovery contract.
  const step = Math.min(D / pxPerCol, AGING_FAN_MAX_HALF);
  const kMax = Math.max(1, Math.floor(AGING_FAN_MAX_HALF / step));
  const slotOf = (/** @type {number} */ j) => (j === 0 ? 0 : (j % 2 ? (j + 1) / 2 : -j / 2)) * step;
  const sorted = [...col.items].sort((a, b) =>
    a.age - b.age || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  /** @type {{off: number, y: number}[]} */
  const placed = [];                                 // age-ascending
  let spill = 0;
  return sorted.map(it => {
    /** @type {number|null} */
    let off = null;
    for (let j = 0; j <= 2 * kMax && off == null; j++) {
      const cand = slotOf(j);
      let free = true;
      // Walk placed dots newest-first; they're age-sorted, so once one is more
      // than D px below this dot, every earlier one is too — stop scanning.
      for (let q = placed.length - 1; q >= 0; q--) {
        const dyPx = (it.age - placed[q].y) * pxPerDay;
        if (dyPx > D) break;
        const dxPx = (cand - placed[q].off) * pxPerCol;
        // − 1e-6: adjacent slots sit at EXACTLY D px for same-age dots (step is
        // derived from D), and FP round-trip through k·(D/pxPerCol)·pxPerCol can
        // land a hair under D² — without the tolerance that false-collides and
        // skips every other slot.
        if (dxPx * dxPx + dyPx * dyPx < D2 - 1e-6) { free = false; break; }
      }
      if (free) off = cand;
    }
    if (off == null) off = slotOf(spill++ % (2 * kMax + 1));
    placed.push({ off, y: it.age });
    return {
      x: colIndex + off, y: it.age,
      key: it.key, row: it.row, estimated: it.estimated, includesLive: it.includesLive,
      status: it.status, reason: it.reason || null, colName: col.name,
    };
  });
}

// Truncate a stage name to a per-column-count character budget so the tick row
// never slants (maxRotation:0 house rule) or overlaps its neighbours. Fixed
// budgets keyed off the column count — deterministic across layout passes,
// unlike a chartArea-derived width which isn't known at tick-build time.
/** @param {string} name @param {number} nCols @returns {string} */
function truncStageName(name, nCols) {
  const s = String(name);
  const budget = nCols <= 3 ? 24 : nCols <= 5 ? 20 : nCols <= 8 ? 12 : 9;
  return s.length > budget ? s.slice(0, budget - 1).trimEnd() + '…' : s;
}

// Greedy label-row assignment for spine-style label layouts. Walking markers in
// ascending-x order, a marker whose x is within `minSep` of an earlier marker already in
// row R is bumped to R+1 — so crowded labels stack vertically instead of smearing. The
// distribution tile uses it to de-overlap its wide value labels. Returns one row index per
// input x (input order preserved). Assumes `xs` is sorted ascending (callers sort by
// value first).
/** @param {number[]} xs @param {number} minSep @returns {number[]} */
function assignLabelRows(xs, minSep) {
  /** @type {number[]} */
  const rows = [];
  xs.forEach((x, i) => {
    let row = 0;
    for (let j = 0; j < i; j++) {
      if (Math.abs(xs[j] - x) < minSep && rows[j] === row) row++;
    }
    rows.push(row);
  });
  return rows;
}

// Row assignment that never leaves two clashing labels in one row: walking `labels` in
// ascending-x order, each takes the lowest row in which `clash(placed, label)` is false for
// every label already there. assignLabelRows compares each earlier label once against the row
// reached so far, so a label can settle beside one it clashes with (x [0, 50, 95, 130] at 90).
// Returns one row index per label, input order preserved.
/** @template T @param {T[]} labels @param {(placed: T, label: T) => boolean} clash @returns {number[]} */
function assignClearRows(labels, clash) {
  /** @type {T[][]} */
  const rows = [];
  return labels.map(label => {
    let row = 0;
    while (rows[row] && rows[row].some(placed => clash(placed, label))) row++;
    if (!rows[row]) rows[row] = [];
    rows[row].push(label);
    return row;
  });
}

const HIST_LABEL_MIN_SEP = 90;
const HIST_LABEL_ROW_PITCH = 28;
const HIST_LABEL_TOP_PADDING = 116;
const HIST_LABEL_DAY_OFFSET = 102;
const HIST_LABEL_PERCENT_OFFSET = 88;
const HIST_LABEL_LINE_GAP = 7;
// Clear space kept between the measured text of two labels sharing a row.
const HIST_LABEL_INK_GAP = 6;

